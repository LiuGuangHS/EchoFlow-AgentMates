import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServerTestSandbox, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { handleSessionsApi } from '../api/sessions.js'
import {
  __markActiveTurnForTests,
  __resetWebSocketHandlerStateForTests,
  clearLegacySessionChatState,
  getSessionChatActivityState,
  getSessionTurnState,
  hasSessionPowerActivity,
  handleWebSocket,
  stopSessionTurn,
  withSessionRewind,
} from '../ws/handler.js'
import { activeNonAgentTasks, authoritativeStoppedTaskIds, clearAgentRuntimeState } from '../ws/agentTaskState.js'
import { conversationService } from '../services/conversationService.js'
import { computerUseApprovalService } from '../services/computerUseApprovalService.js'
import { sessionService } from '../services/sessionService.js'
import { SettingsService } from '../services/settingsService.js'
import * as titleService from '../services/titleService.js'
import { executeSessionRewind } from '../services/sessionRewindService.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import * as plans from '../../utils/swarm/teamPlanStore.js'
import { observeSessionTurns } from '../services/sessionTurnEvents.js'
import * as teamPlanRuntime from '../services/teamPlanRuntime.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { powerActivityClock } from '../services/powerActivityClock.js'

const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
let configDir: string

beforeAll(async () => {
  configDir = await createServerTestSandbox()
  process.env.CLAUDE_CONFIG_DIR = configDir
  mkdirSync(join(configDir, 'projects', 'fixture'), { recursive: true })
})

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (configDir) removeTestSandbox(configDir, 'background task cleanup')
})

async function flushMicrotasks() {
  for (let index = 0; index < 30; index++) await Promise.resolve()
}

function setup() {
  const sessionId = crypto.randomUUID()
  const clients: any[] = []
  function client() {
    const sent: any[] = []
    const ws: any = {
      data: { sessionId, channel: 'client', clientKind: 'full', connectedAt: Date.now(), sdkToken: null, serverPort: 0, serverHost: '127.0.0.1' },
      send: mock((payload: string) => sent.push(JSON.parse(payload))),
      close: mock(() => {}),
      sent,
    }
    clients.push(ws)
    return ws
  }
  const ws = client()
  const callbacks = new Set<(message: any) => void>()
  const timers: Array<{ id: number; callback: () => void; delay: number }> = []
  const cancelled = new Set<number>()
  let runtimeAlive = true
  spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
    const id = timers.length + 1
    timers.push({ id, callback: () => callback(...args), delay })
    return id as any
  }) as any)
  spyOn(globalThis, 'clearTimeout').mockImplementation((id: any) => { cancelled.add(id) })
  spyOn(conversationService, 'hasSession').mockImplementation(() => runtimeAlive)
  const stop = spyOn(conversationService, 'stopSession').mockImplementation(() => { runtimeAlive = false })
  const permissions = spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
  const computerPermissions = spyOn(computerUseApprovalService, 'getPendingRequests').mockReturnValue([])
  spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
  spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
  spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
  spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
  const control = spyOn(conversationService, 'requestControl').mockResolvedValue({})
  const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
  spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
  const teamWork = spyOn(teamPlanRuntime, 'hasActiveTeamWorkForParent').mockReturnValue(false)
  function dispatch(message: any) { for (const callback of [...callbacks]) callback(message) }
  function startTask(id = 'bash-1', type = 'local_bash') {
    dispatch({ type: 'system', subtype: 'task_started', task_id: id, tool_use_id: `tool-${id}`, task_type: type })
  }
  function close() { handleWebSocket.close(ws, 1000, 'test disconnect') }
  function ceiling() { return timers.findLast(timer => timer.delay === 31 * 60_000) }
  function terminals(socket = ws) {
    return socket.sent.filter((message: any) => message.type === 'system_notification' &&
      message.subtype === 'task_notification' && ['stopped', 'failed'].includes(message.data?.status))
  }
  handleWebSocket.open(ws)
  return { sessionId, ws, client, timers, cancelled, stop, permissions, computerPermissions, control, append, teamWork, dispatch, startTask, close, ceiling, terminals }
}

afterEach(() => {
  __resetWebSocketHandlerStateForTests()
  migrationMaintenance.resetForTests()
  mock.restore()
})

describe('background task cleanup boundaries', () => {
  it.each(['local_bash', 'local_agent', 'remote_agent'])('power counts %s lifecycle success once after the root has ended', async type => {
    const s = setup()
    const initial = powerActivityClock.read(false)
    s.startTask('background-power', type)
    expect(hasSessionPowerActivity()).toBe(true)
    const terminal = { type: 'system', subtype: 'task_notification', task_id: 'background-power', status: 'completed' }
    s.dispatch(terminal)
    await flushMicrotasks()
    expect(hasSessionPowerActivity()).toBe(false)
    expect(powerActivityClock.read(false).completionSequence).toBe(initial.completionSequence + 1)
    s.dispatch(terminal)
    await flushMicrotasks()
    expect(powerActivityClock.read(false).completionSequence).toBe(initial.completionSequence + 1)
  })

  it('bounds a silent task from disconnect and converges both activity and runtime state', async () => {
    const s = setup()
    s.startTask()
    s.close()
    expect(s.ceiling()).toBeDefined()
    s.ceiling()!.callback()
    await flushMicrotasks()
    expect(s.stop).toHaveBeenCalledWith(s.sessionId)
    expect(s.append).toHaveBeenCalledWith(s.sessionId, expect.objectContaining({ taskId: 'bash-1', status: 'failed' }))
    expect(getSessionChatActivityState(s.sessionId)).toBe('idle')
    expect(getSessionTurnState(s.sessionId)).toBe('idle')
    expect(activeNonAgentTasks.has(s.sessionId)).toBe(false)
    const idleGrace = s.timers.findLast(timer => timer.delay === 30_000)
    expect(idleGrace).toBeDefined()
    idleGrace!.callback()
    expect(authoritativeStoppedTaskIds.has(s.sessionId)).toBe(false)
  })

  // Real CLI frame order (print.ts): a shell task does not hold back the turn's
  // result, and run() stays in its waiting_for_agents loop until the shell
  // ends, so session_state_changed:idle never arrives while it still runs.
  it('starts the shell ceiling from the root result while the CLI run keeps waiting on the shell', async () => {
    const s = setup()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'work' }))
    await flushMicrotasks()
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    s.startTask()
    s.close()
    expect(s.ceiling()).toBeUndefined()
    s.dispatch({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
    const ceiling = s.ceiling()
    expect(ceiling).toBeDefined()
    expect(getSessionTurnState(s.sessionId)).toBe('running')
    expect(s.stop).not.toHaveBeenCalled()
    ceiling!.callback()
    await flushMicrotasks()
    expect(s.stop).toHaveBeenCalledWith(s.sessionId)
    expect(s.append).toHaveBeenCalledWith(s.sessionId, expect.objectContaining({ taskId: 'bash-1', status: 'failed' }))
  })

  it('arms the shell ceiling when the renderer leaves after the turn while the shell keeps the CLI running', async () => {
    const s = setup()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'start the dev server' }))
    await flushMicrotasks()
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    s.startTask()
    s.dispatch({ type: 'result', subtype: 'success', is_error: false, result: 'started' })
    expect(s.ceiling()).toBeUndefined()
    s.close()
    expect(s.ceiling()).toBeDefined()
    expect(s.timers.some(timer => timer.delay === 30_000)).toBe(false)
  })

  it('lets a task-notification follow-up finish, then re-arms a full ceiling from its own root result', async () => {
    const s = setup()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'work' }))
    await flushMicrotasks()
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    s.startTask()
    s.startTask('bash-2')
    s.dispatch({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
    s.close()
    const first = s.ceiling()!
    expect(first).toBeDefined()
    // bash-2 ends while bash-1 keeps running: the same run drains its
    // notification into a root model follow-up (system/init, stream, reply).
    s.dispatch({ type: 'system', subtype: 'task_notification', task_id: 'bash-2', status: 'completed' })
    expect(s.ceiling()!.id).toBe(first.id)
    s.dispatch({ type: 'system', subtype: 'init', session_id: 'cli-session', model: 'fixture-model' })
    expect(s.cancelled.has(first.id)).toBe(true)
    s.dispatch({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } })
    s.dispatch({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'bash-2 finished' }] } })
    first.callback()
    expect(s.stop).not.toHaveBeenCalled()
    expect(s.timers.filter(timer => timer.delay === 31 * 60_000)).toHaveLength(1)
    s.dispatch({ type: 'result', subtype: 'success', is_error: false, result: 'reported' })
    const second = s.ceiling()!
    expect(second.id).not.toBe(first.id)
    expect(second.delay).toBe(31 * 60_000)
    second.callback()
    await flushMicrotasks()
    expect(s.stop).toHaveBeenCalledTimes(1)
  })

  describe('keeps the ceiling off work it must not shorten, in the real frame order', () => {
    async function settledShellTurn(prepare: (s: ReturnType<typeof setup>) => void) {
      const s = setup()
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'work' }))
      await flushMicrotasks()
      s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
      s.startTask()
      prepare(s)
      s.dispatch({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
      s.close()
      return s
    }
    const liveCeilings = (s: ReturnType<typeof setup>) =>
      s.timers.filter(timer => timer.delay === 31 * 60_000 && !s.cancelled.has(timer.id))

    it('an Agent task', async () => {
      const s = await settledShellTurn(s => s.startTask('agent-1', 'local_agent'))
      expect(liveCeilings(s)).toHaveLength(0)
    })

    it('approved team work', async () => {
      const s = await settledShellTurn(s => s.teamWork.mockReturnValue(true))
      expect(liveCeilings(s)).toHaveLength(0)
    })

    it('a pending tool permission (only its own 31-min bound)', async () => {
      const s = await settledShellTurn(s => s.permissions.mockReturnValue([{ requestId: 'tool-permission', request: { subtype: 'can_use_tool' } }] as any))
      expect(liveCeilings(s)).toHaveLength(1)
      expect(s.timers.filter(timer => timer.delay === 31 * 60_000)).toHaveLength(1)
    })

    it('a pending computer-use approval', async () => {
      const s = await settledShellTurn(s => s.computerPermissions.mockReturnValue([{ requestId: 'computer-permission' }] as any))
      expect(liveCeilings(s)).toHaveLength(0)
    })

    it('a user turn admitted before the ceiling expires', async () => {
      const s = await settledShellTurn(() => {})
      const ceiling = s.ceiling()!
      __markActiveTurnForTests(s.sessionId)
      ceiling.callback()
      expect(s.stop).not.toHaveBeenCalled()
    })
  })

  it('does not reap a foreground run that starts after the shell ceiling was queued', async () => {
    const s = setup()
    s.startTask()
    s.close()
    const old = s.ceiling()!
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    old.callback()
    expect(s.stop).not.toHaveBeenCalled()
    expect(getSessionTurnState(s.sessionId)).toBe('running')
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    expect(s.ceiling()!.id).not.toBe(old.id)
  })

  it('keeps Agent tasks and approved working teams alive alongside a shell', () => {
    const s = setup()
    s.startTask()
    s.startTask('agent-1', 'local_agent')
    s.close()
    expect(s.ceiling()).toBeUndefined()
    s.dispatch({ type: 'system', subtype: 'task_notification', task_id: 'agent-1', status: 'completed' })
    const beforeTeam = s.ceiling()!
    expect(beforeTeam).toBeDefined()
    s.teamWork.mockReturnValue(true)
    beforeTeam.callback()
    expect(s.stop).not.toHaveBeenCalled()
  })

  it('starts the shell ceiling after a detached Agent finishes its durable stop', async () => {
    const s = setup()
    s.startTask()
    s.startTask('agent-1', 'local_agent')
    await flushMicrotasks()
    let saveAgent!: () => void
    s.append.mockImplementation((_id, notification) => notification.taskId === 'agent-1' && notification.status === 'stopped'
      ? new Promise<void>(resolve => { saveAgent = resolve }) : Promise.resolve())
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_background_task', taskId: 'agent-1' }))
    await flushMicrotasks()
    s.close()
    expect(s.ceiling()).toBeUndefined()
    saveAgent()
    await flushMicrotasks()
    expect(s.ceiling()).toBeDefined()
    expect(s.stop).not.toHaveBeenCalled()
  })

  it('does not use the shell ceiling to shorten a pending tool or computer-use prompt', () => {
    const s = setup()
    s.startTask()
    s.close()
    const original = s.ceiling()!
    s.permissions.mockReturnValue([{ requestId: 'tool-permission', request: { subtype: 'can_use_tool' } }] as any)
    original.callback()
    expect(s.stop).not.toHaveBeenCalled()
    s.permissions.mockReturnValue([])
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    const next = s.ceiling()!
    s.computerPermissions.mockReturnValue([{ requestId: 'computer-permission' }] as any)
    next.callback()
    expect(s.stop).not.toHaveBeenCalled()
  })

  it('persists shell bookends when an abandoned permission reaches its own cleanup bound', async () => {
    const s = setup()
    s.startTask()
    s.permissions.mockReturnValue([{ requestId: 'abandoned-permission', request: { subtype: 'can_use_tool' } }] as any)
    s.close()
    // This is the existing permission ceiling, not the background-only ceiling.
    const permissionBound = s.timers.find(timer => timer.delay === 31 * 60_000)!
    expect(permissionBound).toBeDefined()
    permissionBound.callback()
    s.permissions.mockReturnValue([])
    await flushMicrotasks()
    expect(s.stop).toHaveBeenCalledTimes(1)
    expect(s.append).toHaveBeenCalledWith(s.sessionId, expect.objectContaining({ taskId: 'bash-1', status: 'failed' }))
    expect(getSessionTurnState(s.sessionId)).toBe('idle')
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(s.timers.findLast(timer => timer.delay === 30_000)).toBeDefined()
  })

  it('does not kill or persist background tasks during migration maintenance', () => {
    const s = setup()
    s.startTask()
    s.close()
    const timer = s.ceiling()!
    s.append.mockClear()
    migrationMaintenance.begin()
    timer.callback()
    expect(s.stop).not.toHaveBeenCalled()
    expect(s.append).not.toHaveBeenCalled()
  })

  it('ignores a queued old ceiling after reconnect and a second disconnect', () => {
    const s = setup()
    s.startTask()
    s.close()
    const old = s.ceiling()!
    const reconnected = s.client()
    handleWebSocket.open(reconnected)
    expect(s.cancelled.has(old.id)).toBe(true)
    handleWebSocket.close(reconnected, 1000, 'second disconnect')
    const current = s.ceiling()!
    old.callback()
    expect(s.stop).not.toHaveBeenCalled()
    current.callback()
    expect(s.stop).toHaveBeenCalledTimes(1)
  })

  it('rejects a still-connected old window before any stop effects on a replacement turn', async () => {
    const s = setup()
    const second = s.client()
    handleWebSocket.open(second)
    const team = { planId: 'addition', incarnationId: 'run-A', parentPlanId: 'parent-A' }
    const plan = { sessionId: s.sessionId, ...team, state: 'review_pending' } as TeamPlanRecord
    const lookup = spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(plan)
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'A' }))
    await flushMicrotasks()
    const turnId = s.ws.sent.findLast((m: any) => m.type === 'status').stopTurnId
    const target = { sessionId: s.sessionId, turnId, team }
    s.dispatch({ type: 'result', subtype: 'success', result: 'done' })
    handleWebSocket.message(second, JSON.stringify({ type: 'user_message', content: 'B' }))
    await flushMicrotasks()
    s.startTask('B-agent', 'local_agent')
    s.startTask('B-shell')
    s.computerPermissions.mockReturnValue([{ requestId: 'B-approval' }] as any)
    const cancel = spyOn(computerUseApprovalService, 'cancelSession').mockImplementation(() => {})
    const stopped = mock(() => {})
    const unsubscribe = observeSessionTurns(event => {
      if (event.type === 'stopped' && event.sessionId === s.sessionId) stopped()
    })
    try {
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
      await flushMicrotasks()
      expect(stopped).not.toHaveBeenCalled()
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(s.control).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
      expect(second.sent.some((m: any) => m.type === 'permission_resolved')).toBe(false)
      expect(s.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
      expect(turnId).toBeString()
      handleWebSocket.message(second, JSON.stringify({ type: 'sync_state' }))
      const turnB = second.sent.findLast((m: any) => m.type === 'session_state').stopTurnId
      expect(turnB).toBeString()
      expect(turnB).not.toBe(turnId)
      handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation', target: { ...target, turnId: turnB } }))
      await flushMicrotasks()
      expect(lookup).toHaveBeenCalledWith(s.sessionId)
      expect(stopped).toHaveBeenCalledTimes(1)
      expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
      expect(s.control.mock.calls.map(call => call[1].task_id).sort()).toEqual(['B-agent', 'B-shell'])
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(second.sent.filter((m: any) => m.type === 'stop_accepted')).toHaveLength(1)
      expect(s.ws.sent.some((m: any) => m.type === 'stop_accepted')).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  it.each(['incarnationId', 'planId', 'parentPlanId', 'sessionId'] as const)(
    'rejects a stale %s with only team members running', async field => {
      const s = setup()
      const team = { incarnationId: 'run', planId: 'addition', parentPlanId: 'parent' }
      spyOn(plans, 'findTeamPlanForSession').mockResolvedValue({
        ...team, sessionId: s.sessionId, state: 'draft',
      } as TeamPlanRecord)
      const target = { sessionId: s.sessionId, turnId: null, team }
      await flushMicrotasks()
      if (field === 'sessionId') target.sessionId = crypto.randomUUID()
      else team[field] = 'old'
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
      await flushMicrotasks()
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(s.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
    },
  )

  function seedRewindHistory(sessionId: string, duringRead?: () => Promise<void>) {
    // Rewind checks the same transcript before and after draining the CLI.
    const entry = {
      type: 'user', uuid: 'A', sessionId, timestamp: '2026-01-01T00:00:00Z',
      cwd: tmpdir(), message: { role: 'user', content: 'Original' },
    }
    writeFileSync(join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`), JSON.stringify(entry) + '\n', { flag: 'wx' })
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const read = sessionService.getSessionMessagesWithEvidence.bind(sessionService)
    spyOn(sessionService, 'getSessionMessagesWithEvidence').mockImplementation(async (...args) => {
      await duringRead?.()
      return read(...args)
    })
  }

  it('refuses a stale rewind without interrupting a replacement turn or cancelling its approval', async () => {
    const s = setup()
    const stop = spyOn(conversationService, 'stopSessionAndWait').mockResolvedValue()
    const cancel = spyOn(computerUseApprovalService, 'cancelSession').mockImplementation(() => {})
    const trim = spyOn(sessionService, 'trimSessionMessagesFrom')
    seedRewindHistory(s.sessionId, async () => {
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'Replacement B' }))
      await flushMicrotasks()
      // New input is refused under the rewind lock. Already accepted work
      // can still surface with a pending approval while history is loading.
      __markActiveTurnForTests(s.sessionId)
      s.computerPermissions.mockReturnValue([{
        requestId: 'approval-B', reason: 'Check', apps: [], requestedFlags: {}, screenshotFiltering: 'none',
      }])
    })
    await expect(executeSessionRewind(s.sessionId, { targetUserMessageId: 'A' }, 'conversation'))
      .rejects.toMatchObject({ statusCode: 409 })
    expect(s.ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'USER_TURN_FAILED', retryable: true }))
    expect(conversationService.sendMessage).not.toHaveBeenCalled()
    expect(getSessionTurnState(s.sessionId)).toBe('blocked')
    expect(stop).not.toHaveBeenCalled()
    expect(trim).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    expect(s.ws.sent.some((message: { type: string }) => message.type === 'permission_resolved')).toBe(false)
  })

  it.each(['permission', 'background task'])('rejects a rewind Stop if a %s arrived during the target lookup', async change => {
    const s = setup()
    const { sessionId, ws } = s
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(null)
    spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValue([])
    const cancel = spyOn(computerUseApprovalService, 'cancelSession').mockImplementation(() => {})
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Original' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((message: { type: string }) => message.type === 'status').stopTurnId
    expect(turnId).toBeString()
    const target = { sessionId, turnId }
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target: { ...target, forRewind: true } }))
    if (change === 'permission') {
      s.computerPermissions.mockReturnValue([{
        requestId: 'approval', reason: 'Check', apps: [], requestedFlags: {}, screenshotFiltering: 'none',
      }])
    } else {
      s.startTask('shell')
    }
    await flushMicrotasks()
    expect(ws.sent.at(-1)).toMatchObject({ code: 'STOP_TARGET_CHANGED' })
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(s.control).not.toHaveBeenCalled()
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target }))
    await flushMicrotasks()
    expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
    expect(ws.sent.filter((m: { type: string }) => m.type === 'stop_accepted')).toHaveLength(1)
  })

  it('only drains the acknowledged turn while its CLI is still finishing Stop', async () => {
    const { sessionId, ws } = setup()
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(null)
    spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValue([])
    seedRewindHistory(sessionId)
    const stop = spyOn(conversationService, 'stopSessionAndWait').mockRejectedValue(new Error('reached drain'))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Original' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((message: { type: string }) => message.type === 'status').stopTurnId
    expect(turnId).toBeString()
    const rewind = (stoppedTurnId: string) =>
      executeSessionRewind(sessionId, { targetUserMessageId: 'A', stoppedTurnId }, 'conversation')
    await expect(rewind(turnId)).rejects.toMatchObject({ statusCode: 409 })
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId, forRewind: true } }))
    await flushMicrotasks()
    expect(ws.sent).toContainEqual({ type: 'stop_accepted' })
    await expect(rewind('another')).rejects.toMatchObject({ statusCode: 409 })
    expect(stop).not.toHaveBeenCalled()
    await expect(rewind(turnId)).rejects.toThrow('reached drain')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.findLast((frame: any) => frame.type === 'session_state').stopTurnId).toBe(turnId)
    expect(hasSessionPowerActivity()).toBe(true)
  })

  it('retires a targeted Stop after a successful rewind when the CLI exits without a result', async () => {
    const s = setup()
    const { sessionId, ws } = s
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(null)
    spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValue([])
    seedRewindHistory(sessionId)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(tmpdir())
    const drain = spyOn(conversationService, 'stopSessionAndWait').mockImplementation(async () => {
      s.stop(sessionId)
    })
    const trim = spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementation(async (_id, target, options) => {
      await options?.beforeCommit?.()
      return { removedCount: 1, removedMessageIds: [target] }
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Original' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((frame: any) => frame.type === 'status').stopTurnId
    expect(turnId).toBeString()
    s.dispatch({ type: 'system', subtype: 'session_state_changed', state: 'running' })
    s.dispatch({ type: 'system', subtype: 'input_turn_start', message_uuids: [turnId] })

    const rewind = (options: object) => {
      const url = new URL(`http://localhost/api/sessions/${sessionId}/rewind`)
      const request = new Request(url, {
        method: 'POST',
        body: JSON.stringify({ targetUserMessageId: 'A', expectedContent: 'Original', mode: 'conversation', ...options }),
      })
      return handleSessionsApi(request, url, ['api', 'sessions', sessionId, 'rewind'])
    }
    const preview = await rewind({ dryRun: true })
    expect(preview.status).toBe(200)
    const { previewToken } = await preview.json() as { previewToken: string }
    expect(previewToken).toBeString()
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId, forRewind: true } }))
    await flushMicrotasks()
    expect(ws.sent).toContainEqual({ type: 'stop_accepted' })
    const response = await rewind({ stoppedTurnId: turnId, previewToken })
    expect(response.status).toBe(200)
    expect(drain).toHaveBeenCalledWith(sessionId, undefined, { requireExit: true, reason: 'rewind' })
    expect(trim).toHaveBeenCalledTimes(1)
    expect(ws.sent).toContainEqual(expect.objectContaining({
      subtype: 'session_state_changed', data: expect.objectContaining({ state: 'idle' }),
    }))
    expect(ws.sent.some((frame: any) => frame.type === 'message_complete')).toBe(false)

    // The legacy idle flag can mask leaked ownership until its own stop endpoint clears it.
    clearLegacySessionChatState(sessionId)
    const url = new URL('http://localhost/api/sessions/live-status')
    const live = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'live-status'])
    const peer = s.client()
    handleWebSocket.open(peer)
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect({
      live: await live.json(),
      turn: getSessionTurnState(sessionId),
      power: hasSessionPowerActivity(),
      reconnect: peer.sent.find((frame: any) => frame.type === 'connected').stopTurnId,
      sync: ws.sent.findLast((frame: any) => frame.type === 'session_state').stopTurnId,
    }).toEqual({ live: { sessions: [] }, turn: 'idle', power: false, reconnect: null, sync: undefined })
  })

  it.each(['conversation', 'both', 'code', 'failed'] as const)('isolates title sources across a %s rewind', async mode => {
    const s = setup()
    const { sessionId, ws } = s
    seedRewindHistory(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(tmpdir())
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    const firstTitle = Promise.withResolvers<string>()
    const generate = spyOn(titleService, 'generateTitle').mockResolvedValue('Updated title')
      .mockImplementationOnce(() => firstTitle.promise)
    const append = spyOn(sessionService, 'appendAiTitle').mockResolvedValue()
    spyOn(conversationService, 'stopSessionAndWait').mockImplementation(async () => {
      s.stop(sessionId)
    })
    spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementation(async (_id, target, options) => {
      await options?.beforeCommit?.()
      if (mode === 'failed') throw new Error('trim rejected')
      return { removedCount: 1, removedMessageIds: [target] }
    })
    async function turn(content: string) {
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content }))
      await flushMicrotasks()
      s.dispatch({ type: 'result', subtype: 'success', result: 'Reply to ' + content })
      await flushMicrotasks()
    }
    await turn('Original')
    expect(generate).toHaveBeenCalledTimes(1)
    const rewind = executeSessionRewind(sessionId, { targetUserMessageId: 'A' }, mode === 'failed' ? 'conversation' : mode)
    if (mode === 'failed') await expect(rewind).rejects.toThrow('trim rejected')
    else await rewind
    const trimmed = mode === 'conversation' || mode === 'both'
    append.mockClear()
    ws.sent.length = 0
    firstTitle.resolve('Late original title')
    await flushMicrotasks()
    expect(append.mock.calls.map(call => call[1])).toEqual(trimmed ? [] : ['Late original title'])
    expect(ws.sent.some((e: any) => e.type === 'session_title_updated')).toBe(!trimmed)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    await turn('Replacement')
    await turn('Continuation')
    expect(generate).toHaveBeenCalledTimes(2)
    const nextTitle = generate.mock.calls[1]![0]
    expect(nextTitle).toContain('Replacement')
    expect(nextTitle.includes('Original')).toBe(!trimmed)
  })

  it('joins a local title save before reading the history for rewind', async () => {
    const s = setup()
    const { sessionId, ws } = s
    seedRewindHistory(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(tmpdir())
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(titleService, 'generateTitle').mockResolvedValue('Delayed summary')
    const pending = Promise.withResolvers<boolean>()
    const save = spyOn(titleService, 'saveAiTitle').mockResolvedValueOnce(true)
      .mockImplementationOnce(() => pending.promise)
    const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementation(async () => {
      s.stop(sessionId)
    })
    spyOn(sessionService, 'trimSessionMessagesFrom').mockResolvedValue({ removedCount: 1, removedMessageIds: ['A'] })
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Original' }))
    await flushMicrotasks()
    s.dispatch({ type: 'result', subtype: 'success', result: 'Reply' })
    await flushMicrotasks()
    expect(save).toHaveBeenCalledTimes(2)
    const rewind = executeSessionRewind(sessionId, { targetUserMessageId: 'A' }, 'conversation')
    await flushMicrotasks()
    expect(sessionService.getSessionMessagesWithEvidence).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    pending.resolve(true)
    await rewind
    expect(stop).toHaveBeenCalledTimes(1)
    expect(ws.sent).not.toContainEqual({ type: 'session_title_updated', sessionId, title: 'Delayed summary' })
  })

  it('keeps a replacement turn when the stopped CLI reports a late result during rewind', async () => {
    const s = setup()
    const { sessionId, ws } = s
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(null)
    spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValue([])
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Original' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((frame: any) => frame.type === 'status').stopTurnId
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId, forRewind: true } }))
    await flushMicrotasks()
    expect(ws.sent).toContainEqual({ type: 'stop_accepted' })
    await withSessionRewind(sessionId, turnId, async assertIdle => {
      s.dispatch({ type: 'result', is_error: true, result: 'interrupted' })
      s.stop(sessionId)
      assertIdle()
      // Another owner can appear after the last writer check, before cleanup.
      __markActiveTurnForTests(sessionId)
    })
    expect(getSessionTurnState(sessionId)).toBe('running')
    expect(hasSessionPowerActivity()).toBe(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.findLast((frame: any) => frame.type === 'session_state').turnState).toBe('running')
  })

  it('refuses a concurrent rewind and returns a retryable refusal for input during drain, releasing on failure', async () => {
    const { sessionId, ws } = setup()
    seedRewindHistory(sessionId)
    const rewind = () => executeSessionRewind(sessionId, { targetUserMessageId: 'A' }, 'conversation')
    const send = () => handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'New input' }))
    const stop = spyOn(conversationService, 'stopSessionAndWait').mockRejectedValue(new Error('duplicate stop'))
    stop.mockImplementationOnce(async () => {
      send()
      await expect(rewind()).rejects.toMatchObject({ statusCode: 409 })
      throw new Error('drain failed')
    })
    await expect(rewind()).rejects.toThrow('drain failed')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'USER_TURN_FAILED', retryable: true }))
    expect(conversationService.sendMessage).not.toHaveBeenCalled()
    send()
    await flushMicrotasks()
    expect(conversationService.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('allows a turn-only Stop only after ruling out team work for that lead', async () => {
    const { sessionId, ws } = setup()
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'work' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((message: any) => message.type === 'status').stopTurnId
    const stop = JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId } })
    spyOn(plans, 'findTeamPlanForSession').mockRejectedValueOnce(new Error('read failed')).mockResolvedValue(null)
    spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValueOnce([sessionId]).mockReturnValue([])
    for (const reason of ['unknown plan', 'live workers']) {
      ws.sent.length = 0
      handleWebSocket.message(ws, stop)
      await flushMicrotasks()
      expect(ws.sent, reason).toEqual([expect.objectContaining({ code: 'STOP_TARGET_CHANGED' })])
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    }
    handleWebSocket.message(ws, stop)
    await flushMicrotasks()
    expect(ws.sent).toContainEqual({ type: 'stop_accepted' })
    expect(conversationService.sendInterrupt).toHaveBeenCalledWith(sessionId)
  })

  it.each(['disconnect', 'timeout'])('ignores a team lookup that completes after %s and admits only a fresh Stop', async reason => {
    const { sessionId, ws, client, close, timers } = setup()
    const identity = { incarnationId: 'run', planId: 'addition', parentPlanId: 'parent' }
    const team = { ...identity, approval: null }
    const current: TeamPlanRecord = {
      ...identity, sessionId, schemaVersion: 1, state: 'review_pending', revision: 1,
      teamName: 'review', workDir: '/workspace',
      leaderRuntime: { providerId: 'test', modelId: 'test' },
      members: [], tasks: [], createdAt: 1, updatedAt: 1,
    }
    const lookup = Promise.withResolvers<TeamPlanRecord>()
    spyOn(plans, 'findTeamPlanForSession').mockReturnValueOnce(lookup.promise).mockResolvedValue(current)
    const message = JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId: null, team } })
    const next = reason === 'disconnect' ? client() : ws
    handleWebSocket.message(ws, message)
    if (reason === 'disconnect') {
      close()
      handleWebSocket.open(next)
    } else {
      const deadline = timers.findLast(timer => timer.delay === 10_000)
      expect(deadline).toBeDefined()
      deadline!.callback()
      await flushMicrotasks()
      expect(ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
    }
    lookup.resolve(current)
    await flushMicrotasks()
    expect(ws.sent).not.toContainEqual({ type: 'stop_accepted' })
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    handleWebSocket.message(next, message)
    await flushMicrotasks()
    expect(next.sent).toContainEqual({ type: 'stop_accepted' })
    expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
  })

  it('rejects unverified or replaced approvals before stopping the lead or its tasks', async () => {
    const session = setup()
    const { sessionId, ws } = session
    const team = { incarnationId: 'run', planId: 'addition', parentPlanId: 'parent' }
    const approval = { requestId: 'approved', revision: 3 }
    const current = {
      sessionId, ...team, teamName: 'review', state: 'running', revision: 6, approvedSnapshot: approval,
    } as TeamPlanRecord
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue(current)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'work' }))
    await flushMicrotasks()
    const turnId = ws.sent.findLast((message: any) => message.type === 'status').stopTurnId
    expect(turnId).toBeString()
    session.startTask('shell')
    for (const observed of [
      undefined,
      team,
      { ...team, approval: null },
      { ...team, approval: { ...approval, requestId: 'previous' } },
      { ...team, approval: { ...approval, revision: 2 } },
      { ...team, approval: { requestId: approval.requestId } },
      { ...team, approval, incarnationId: 'same-name-previous-team' },
    ]) {
      ws.sent.length = 0
      handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target: { sessionId, turnId, team: observed } }))
      await flushMicrotasks()
      expect(ws.sent).toEqual([expect.objectContaining({ type: 'error', code: 'STOP_TARGET_CHANGED' })])
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(session.control).not.toHaveBeenCalled()
    }
    const target = { sessionId, turnId, team: { ...team, approval } }
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target }))
    await flushMicrotasks()
    expect(ws.sent).toContainEqual({ type: 'stop_accepted' })
    expect(conversationService.sendInterrupt).toHaveBeenCalledWith(sessionId, current)
    expect(session.control).toHaveBeenCalledTimes(1)
  })

  it('does not treat an active addition without an approval snapshot as a pending team Stop', async () => {
    const { sessionId, ws } = setup()
    const team = { incarnationId: 'run', planId: 'addition', parentPlanId: 'parent' }
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue({ ...team, sessionId, state: 'running' } as TeamPlanRecord)
    for (const observed of [team, { ...team, approval: null }]) {
      const target = { sessionId, turnId: null, team: observed }
      handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation', target }))
      await flushMicrotasks()
      expect(ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    }
  })

  it('does not treat an unidentified live turn as a background-only team', async () => {
    const s = setup()
    const team = { incarnationId: 'run', planId: 'plan' }
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue({
      ...team, sessionId: s.sessionId, state: 'running',
    } as TeamPlanRecord)
    __markActiveTurnForTests(s.sessionId)
    const target = { sessionId: s.sessionId, turnId: null, team }
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
    await flushMicrotasks()
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    expect(s.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
  })

  it('stops the current incremental team after the lead CLI exits', async () => {
    const s = setup()
    const team = { incarnationId: 'run', planId: 'addition', parentPlanId: 'parent' }
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue({
      ...team, sessionId: s.sessionId, state: 'cancelled',
    } as TeamPlanRecord)
    s.stop(s.sessionId)
    s.teamWork.mockReturnValue(true)
    const target = { sessionId: s.sessionId, turnId: null, team }
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
    await flushMicrotasks()
    expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
    expect(conversationService.sendInterrupt).toHaveBeenCalledWith(s.sessionId, expect.objectContaining({
      ...team, sessionId: s.sessionId, state: 'cancelled',
    }))
    expect(s.ws.sent).toContainEqual({ type: 'stop_accepted' })
  })

  it('rechecks the turn after reading the plan and refuses an unverifiable target', async () => {
    const s = setup()
    const team = { incarnationId: 'run', planId: 'plan' }
    const target = { sessionId: s.sessionId, turnId: null, team }
    const lookup = spyOn(plans, 'findTeamPlanForSession').mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue({ ...team, sessionId: s.sessionId, state: 'running' } as TeamPlanRecord)
    await flushMicrotasks()
    for (const invalid of [null, {}, target]) {
      s.ws.sent.length = 0
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target: invalid }))
      await flushMicrotasks()
      expect(s.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'STOP_TARGET_CHANGED' })
    }
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
    expect(lookup).toHaveBeenCalledTimes(2)
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'new turn' }))
    await flushMicrotasks()
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    expect(s.ws.sent.some((m: any) => m.type === 'stop_accepted')).toBe(false)
  })

  it.each(['current', 'late'])('limits a %s shell force-kill to the lead after accepting a targeted team Stop', async timing => {
    const s = setup()
    s.control.mockImplementation(() => new Promise(() => {}))
    if (timing === 'current') s.startTask()
    const team = { incarnationId: 'run', planId: 'original' }
    spyOn(plans, 'findTeamPlanForSession').mockResolvedValue({
      ...team, sessionId: s.sessionId, state: 'running',
    } as TeamPlanRecord)
    const target = { sessionId: s.sessionId, turnId: null, team }
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation', target }))
    await flushMicrotasks()
    expect(s.ws.sent).toContainEqual({ type: 'stop_accepted' })
    if (timing === 'late') {
      spyOn(teamPlanRuntime, 'listTeamPlanRuntimeParentIds').mockReturnValue([s.sessionId])
      s.startTask('late-shell')
    }
    s.timers.find(timer => timer.delay === 3_000)!.callback()
    expect(s.stop).toHaveBeenCalledWith(s.sessionId, { keepTeamWorkers: true })
  })

  it('protects a real replacement turn from the previous Stop timeout', async () => {
    const s = setup()
    s.control.mockImplementation(() => new Promise(() => {}))
    s.startTask()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
    const previousStop = s.timers.find(timer => timer.delay === 3_000)!
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'user_message', content: 'new work' }))
    await flushMicrotasks()
    previousStop.callback()
    expect(s.stop).not.toHaveBeenCalled()
    expect(getSessionTurnState(s.sessionId)).toBe('running')
    s.startTask('new-shell')
    expect(s.control.mock.calls.filter(call => call[1]?.task_id === 'new-shell')).toHaveLength(0)
  })

  it('stops a late shell once while the original user Stop still owns its scope', async () => {
    const s = setup()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
    s.startTask('late-shell')
    s.dispatch({ type: 'system', subtype: 'task_notification', task_id: 'late-shell', status: 'running' })
    expect(s.control.mock.calls).toEqual([[s.sessionId, { subtype: 'stop_task', task_id: 'late-shell' }]])
    s.timers.find(timer => timer.delay === 3_000)!.callback()
    await flushMicrotasks()
    expect(s.stop).toHaveBeenCalledTimes(1)
    expect(s.terminals()).toHaveLength(1)
  })

  it('keeps programmatic turn Stop narrow for independent shell tasks', () => {
    const s = setup()
    s.startTask()
    stopSessionTurn(s.sessionId)
    s.startTask('later-shell')
    expect(s.control).not.toHaveBeenCalled()
  })

  it('persists not_found before dropping tracking or publishing a terminal notification', async () => {
    const s = setup()
    s.startTask()
    await flushMicrotasks()
    let save!: () => void
    s.append.mockImplementation((_id, notification) => notification.status === 'stopped'
      ? new Promise<void>(resolve => { save = resolve }) : Promise.resolve())
    s.control.mockResolvedValue({ reason: 'not_found' })
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_background_task', taskId: 'bash-1' }))
    await flushMicrotasks()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).toBe(true)
    expect(authoritativeStoppedTaskIds.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(s.terminals()).toHaveLength(0)
    s.dispatch({ type: 'system', subtype: 'task_notification', task_id: 'bash-1', status: 'running' })
    save()
    await flushMicrotasks()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(s.terminals()).toHaveLength(1)
  })

  it('retries failed terminal persistence without reviving or forgetting an exited task', async () => {
    const s = setup()
    s.startTask()
    await flushMicrotasks()
    s.append.mockRejectedValue(new Error('disk unavailable'))
    s.close()
    s.ceiling()!.callback()
    await flushMicrotasks()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).toBe(true)
    expect(authoritativeStoppedTaskIds.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(getSessionChatActivityState(s.sessionId)).toBe('idle')
    // The ordinary cleanup must retain the pending terminal record as well.
    s.timers.findLast(timer => timer.delay === 30_000)!.callback()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).toBe(true)
    s.append.mockResolvedValue()
    const returning = s.client()
    handleWebSocket.open(returning)
    await flushMicrotasks()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(s.terminals(returning)).toHaveLength(1)
  })

  for (const wholeSession of [false, true]) {
    for (const response of [{}, { reason: 'not_found' }]) {
      it(`ignores a stale ${wholeSession ? 'session' : 'task'} Stop response after its task record is replaced (${JSON.stringify(response)})`, async () => {
        const s = setup()
        let resolveControl!: (response: any) => void
        s.control.mockImplementation(() => new Promise(resolve => { resolveControl = resolve }))
        s.startTask()
        handleWebSocket.message(s.ws, JSON.stringify(wholeSession
          ? { type: 'stop_generation' }
          : { type: 'stop_background_task', taskId: 'bash-1' }))
        // A runtime replacement releases the old registry; the replacement CLI
        // is allowed to reuse a handle while an old request callback is queued.
        clearAgentRuntimeState(s.sessionId)
        s.startTask()
        const replacement = activeNonAgentTasks.get(s.sessionId)!.get('bash-1')
        resolveControl(response)
        await flushMicrotasks()
        expect(activeNonAgentTasks.get(s.sessionId)!.get('bash-1')).toBe(replacement)
        expect(s.terminals()).toHaveLength(0)
      })
    }
  }

  it('treats a successful stop control response as confirmation even without a terminal frame', async () => {
    const s = setup()
    s.startTask()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()
    expect(s.terminals().map((message: any) => message.data.status)).toEqual(['stopped'])
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    s.timers.find(timer => timer.delay === 3_000)!.callback()
    expect(s.stop).not.toHaveBeenCalled()
  })

  it('bounds a hung terminal write and can retry it after the timeout', async () => {
    const s = setup()
    s.startTask()
    await flushMicrotasks()
    s.append.mockImplementation(() => new Promise(() => {}))
    s.close()
    s.ceiling()!.callback()
    for (let attempt = 0; attempt < 3; attempt++) {
      const timeout = s.timers.filter(timer => timer.delay === 1_000)[attempt]
      expect(timeout).toBeDefined()
      timeout.callback()
      await flushMicrotasks()
    }
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).toBe(true)
    expect(authoritativeStoppedTaskIds.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    s.append.mockResolvedValue()
    s.timers.find(timer => timer.delay === 250)!.callback()
    await flushMicrotasks()
    expect(activeNonAgentTasks.get(s.sessionId)?.has('bash-1')).not.toBe(true)
    expect(s.append.mock.calls.filter(call => call[1].status === 'failed')).toHaveLength(4)
  })

  it('does not infer task termination from a crash merely because Stop was requested', async () => {
    const s = setup()
    s.control.mockImplementation(() => new Promise(() => {}))
    s.startTask()
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
    s.stop(s.sessionId)
    s.dispatch({ type: 'result', subtype: 'error', is_error: true, result: 'runtime crashed before stop acknowledgement' })
    await flushMicrotasks()
    expect(s.terminals().map((message: any) => message.data.status)).toEqual(['failed'])
  })

  it('preserves an acknowledged stop outcome while persistence and a crash race', async () => {
    const s = setup()
    s.startTask()
    await flushMicrotasks()
    let save!: () => void
    s.append.mockImplementation((_id, notification) => notification.status === 'stopped'
      ? new Promise<void>(resolve => { save = resolve }) : Promise.resolve())
    handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()
    s.stop(s.sessionId)
    s.dispatch({ type: 'result', subtype: 'error', is_error: true, result: 'runtime crashed after confirmed stop' })
    save()
    await flushMicrotasks()
    expect(s.terminals().map((message: any) => message.data.status)).toEqual(['stopped'])
    expect(s.append.mock.calls.filter(call => call[1].status === 'failed')).toHaveLength(0)
  })

  it('records an unacknowledged Windows force-stop as failed rather than claiming the shell died', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    try {
      const s = setup()
      s.control.mockImplementation(() => new Promise(() => {}))
      s.startTask()
      handleWebSocket.message(s.ws, JSON.stringify({ type: 'stop_generation' }))
      s.timers.find(timer => timer.delay === 3_000)!.callback()
      await flushMicrotasks()
      s.startTask('late-shell')
      await flushMicrotasks()
      expect(s.terminals().map((message: any) => message.data.status)).toEqual(['failed', 'failed'])
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('records unrequested runtime loss as failed and closes late task records consistently', async () => {
    const s = setup()
    s.startTask()
    s.stop(s.sessionId)
    s.dispatch({ type: 'result', subtype: 'error', is_error: true, result: 'runtime crashed' })
    await flushMicrotasks()
    s.startTask('late-shell')
    await flushMicrotasks()
    expect(s.terminals().map((message: any) => message.data.status)).toEqual(['failed', 'failed'])
    expect(s.append).toHaveBeenCalledWith(s.sessionId, expect.objectContaining({
      taskId: 'bash-1', status: 'failed', summary: expect.stringContaining('could not be confirmed'),
    }))
    expect(getSessionChatActivityState(s.sessionId)).toBe('idle')
  })
})
