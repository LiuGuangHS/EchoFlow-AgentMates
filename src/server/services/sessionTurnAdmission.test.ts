import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ControlRequestOutcomeUnknownError, conversationService } from './conversationService.js'
import { sessionService } from './sessionService.js'
import { observeSessionTurns } from './sessionTurnEvents.js'
import * as turnEvents from './sessionTurnEvents.js'
import { ApiError } from '../middleware/errorHandler.js'
import { sessionMessageUuid } from '../../utils/sessionMessageInbox.js'
import { __resetWebSocketHandlerStateForTests, getSessionTurnState, getSessionChatActivityState, handleWebSocket, stopSessionTurn, stopScheduledTaskTurn, submitSessionTurn, submitScheduledTaskTurn, translateCliMessage } from '../ws/handler.js'

describe('background session turn admission', () => {
  afterEach(() => { __resetWebSocketHandlerStateForTests(); mock.restore() })

  function fixture() {
    const callbacks = new Set<(message: any) => void>()
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Independent task')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_id, cb) => { callbacks.add(cb) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, cb) => { callbacks.delete(cb) })
    return callbacks
  }

  it('refuses scheduled and peer deliveries to an external binding even with a stale CLI and provider selection', async () => {
    fixture()
    const { getCollaborationRuntime } = await import('../ws/handler.js')
    const cwd = tmpdir()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      workDir: cwd, filePath: join(cwd, 'external.jsonl'), projectDir: 'project', transcriptMessageCount: 2,
      customTitle: null, runtimeModelId: 'old-model', runtimeProviderId: 'old-provider',
      executionBinding: { schemaVersion: 1, driverId: 'antigravity-acp', engineId: 'antigravity', installationId: 'agy', cwd },
    })
    const control = spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const beforeSend = mock(async () => true)
    const options = { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'task', beforeSend }
    const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
    await expect(getCollaborationRuntime('external')).rejects.toThrow(/antigravity/i)
    await expect(submitSessionTurn('external', 'Check', { ...options, sourceSessionId: 'parent' })).rejects.toThrow(/antigravity/i)
    await expect(submitScheduledTaskTurn('external', 'Check', { ...options, scheduledTask })).rejects.toThrow(/antigravity/i)
    expect(beforeSend).not.toHaveBeenCalled()
    expect(control).not.toHaveBeenCalled()
    expect(getSessionTurnState('external')).toBe('idle')
  })

  it('admits scheduled work through the normal guard and sends independent trusted provenance', async () => {
    fixture()
    const release = mock(async () => {})
    const admission = spyOn(turnEvents, 'admitSessionUserTurn').mockResolvedValue({ release })
    const beforeSend = async () => true
    const control = spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
    expect(await submitScheduledTaskTurn('scheduled-target', '/clear', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence', scheduledTask, beforeSend })).toEqual({ status: 'queued' })
    expect(admission).toHaveBeenCalledTimes(1)
    expect(control.mock.calls[0]?.[1]).toEqual({ subtype: 'enqueue_scheduled_task', message_id: 'occurrence', scheduled_task: scheduledTask, text: '/clear', start_if_idle: true })
    expect(control.mock.calls[0]?.[5]).toBe(beforeSend)
    expect(release).not.toHaveBeenCalled()
    await expect(submitScheduledTaskTurn('scheduled-target', 'Again', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'another', scheduledTask })).rejects.toThrow('active turn')
  })

  it.each([false, true])('keeps authoritative scheduled completion provenance across consumed guides and callback order (error=%s)', async (isError) => {
    const callbacks = fixture()
    spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const sessionId = 'scheduled-completion'
    const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
    await submitScheduledTaskTurn(sessionId, 'Check', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence', scheduledTask })
    // A consumed human guide is part of this turn, even if it becomes the
    // renderer's last user message after reconnecting and loading history.
    for (const cb of [...callbacks]) cb({ type: 'user', isReplay: true, uuid: 'guide', message: { role: 'user', content: 'Also check tests' } })
    const result = { type: 'result', result: 'Finished', is_error: isError }
    const before = translateCliMessage(result, sessionId)
    for (const cb of [...callbacks]) cb(result)
    expect(getSessionTurnState(sessionId)).toBe('idle')
    const after = translateCliMessage(result, sessionId)
    for (const messages of [before, after]) {
      expect(messages.find(message => message.type === 'message_complete')).toMatchObject({ scheduledTask })
    }
    // A subsequent ordinary result cannot inherit provenance or supply its own.
    expect(translateCliMessage({ type: 'result', is_error: false, scheduledTask }, sessionId)
      .find(message => message.type === 'message_complete')).not.toHaveProperty('scheduledTask')
  })

  it('uses a matching consumed receipt to attribute a scheduled result within another input batch', async () => {
    const callbacks = fixture()
    const emit = (message: object) => { for (const cb of [...callbacks]) cb(message) }
    spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const sessionId = 'scheduled-in-batch'
    const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
    await submitScheduledTaskTurn(sessionId, 'Check', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence', scheduledTask })

    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['earlier'] })
    emit({ type: 'user', isReplay: true, uuid: 'earlier-guide', message: { role: 'user', content: 'Guide the earlier turn' } })
    const earlier = { type: 'result', is_error: false }
    emit(earlier)
    expect(getSessionTurnState(sessionId)).toBe('running')
    expect(translateCliMessage(earlier, sessionId).find(message => message.type === 'message_complete')).not.toHaveProperty('scheduledTask')

    // The CLI can consume an inbox prompt at tool time without a new start frame for its UUID.
    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['background'] })
    emit({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', duplicate: false, message_id: 'occurrence', source_uuid: sessionMessageUuid('occurrence') })
    emit({ type: 'user', isReplay: true, uuid: 'guide', message: { role: 'user', content: 'Also check tests' } })
    const result = { type: 'result', is_error: false }
    emit(result)
    expect(getSessionTurnState(sessionId)).toBe('idle')
    expect(translateCliMessage(result, sessionId).find(message => message.type === 'message_complete')).toMatchObject({ scheduledTask })
  })

  it('cancels an acknowledged scheduled queue before consumption without attributing the interrupted result', async () => {
    const callbacks = fixture()
    const emit = (message: object) => { for (const cb of [...callbacks]) cb(message) }
    spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const sessionId = 'cancel-scheduled'
    const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
    await submitScheduledTaskTurn(sessionId, 'Check', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'queued-occurrence', scheduledTask })
    emit({ type: 'user', isReplay: true, uuid: 'earlier-guide', message: { role: 'user', content: 'Guide the earlier turn' } })
    stopScheduledTaskTurn(sessionId, 'older-occurrence')
    expect(interrupt).not.toHaveBeenCalled()
    stopScheduledTaskTurn(sessionId, 'queued-occurrence')
    expect(interrupt).toHaveBeenCalledTimes(1)
    const result = { type: 'result', is_error: true, result: 'Interrupted' }
    const before = translateCliMessage(result, sessionId)
    emit(result)
    expect(getSessionTurnState(sessionId)).toBe('idle')
    for (const messages of [before, translateCliMessage(result, sessionId)]) {
      expect(messages.find(message => message.type === 'message_complete')).not.toHaveProperty('scheduledTask')
    }
  })

  function scheduledFixture() {
    const callbacks = fixture()
    const sessionId = 'scheduled-drain'
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const drained = new AbortController()
    const owner = { isCurrent: mock(() => true), drained: drained.signal }
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const force = spyOn(conversationService, 'stopSessionAndWait').mockResolvedValue()
    const kill = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const control = spyOn(conversationService, 'requestControl').mockImplementation(async (_id, _request, _ms, _signal, _canSend, _before, dispatch) => {
      dispatch?.(owner)
      return { status: 'queued' }
    })
    let completed = false
    let result: Record<string, any> | undefined
    const submit = () => submitScheduledTaskTurn(sessionId, 'Check', {
      serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence',
      scheduledTask: { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' },
      onDispatch: turn => { void turn.completed.then(message => { result = message; completed = true }) },
    })
    const emit = (frame: object) => { for (const callback of [...callbacks]) callback(frame) }
    const consume = () => emit({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', message_id: 'occurrence', source_uuid: sessionMessageUuid('occurrence') })
    const stop = () => {
      let forceTimer: (() => void) | undefined
      const timers: { setTimeout(callback: () => void, delay?: number): number | ReturnType<typeof setTimeout> } = globalThis
      const timer = spyOn(timers, 'setTimeout').mockImplementation((callback, delay) => {
        if (delay === 3_000) forceTimer = callback
        return 1
      })
      try { stopScheduledTaskTurn(sessionId, 'occurrence') } finally { timer.mockRestore() }
      return forceTimer
    }
    return { submit, sessionId, stop, emit, consume, control, interrupt, force, kill, drained, owner, completed: () => completed, result: () => result }
  }

  it('only drains a consumed scheduled turn on its own root result', async () => {
    const f = scheduledFixture()
    await f.submit()
    f.emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['earlier'] })
    const force = f.stop()
    f.emit({ type: 'result', is_error: true, result: 'earlier' })
    f.emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [sessionMessageUuid('occurrence')] })
    f.consume()
    f.emit({ type: 'result', parent_tool_use_id: 'child', is_error: false })
    await Promise.resolve()
    expect(f.completed()).toBe(false)
    f.emit({ type: 'result', is_error: true, result: 'Interrupted' })
    await Promise.resolve()
    expect(f.completed()).toBe(true)
    force?.()
    expect(f.interrupt).toHaveBeenCalledTimes(1)
    expect(f.force).not.toHaveBeenCalled()
    expect(f.kill).not.toHaveBeenCalled()
    expect(getSessionTurnState(f.sessionId)).toBe('idle')
  })

  it.each(['queued', 'unknown', 'replaced process', 'replacement user'] as const)('keeps the original exit barrier through %s', async scenario => {
    const f = scheduledFixture()
    if (scenario === 'unknown') {
      f.control.mockImplementationOnce(async (_id, _request, _ms, _signal, _canSend, _before, dispatch) => {
        dispatch?.(f.owner)
        throw new ControlRequestOutcomeUnknownError('enqueue_scheduled_task')
      })
      await expect(f.submit()).rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    } else {
      await f.submit()
    }
    const force = f.stop()
    expect(force).toBeDefined()
    if (scenario === 'replaced process') {
      f.consume()
      f.owner.isCurrent.mockReturnValue(false)
      f.emit({ type: 'result', is_error: true, result: 'Provider binding expired' })
    }
    if (scenario === 'replacement user') {
      spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.message(userSocket(f.sessionId), JSON.stringify({ type: 'user_message', content: 'Human' }))
      for (let i = 0; i < 40; i++) await Promise.resolve()
      expect(conversationService.sendMessage).toHaveBeenCalledTimes(1)
      f.emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['other'] })
      f.emit({ type: 'result', is_error: false, result: 'unrelated' })
    }
    force!()
    await Promise.resolve()
    expect(f.completed()).toBe(false)
    expect(f.interrupt).toHaveBeenCalledTimes(1)
    expect(f.control).toHaveBeenCalledTimes(1)
    expect(f.force).toHaveBeenCalledTimes(scenario === 'queued' || scenario === 'unknown' ? 1 : 0)
    expect(f.kill).not.toHaveBeenCalled()
    f.drained.abort()
    await Promise.resolve()
    expect(f.completed()).toBe(true)
    if (scenario === 'replaced process') expect(f.result()?.result).toBe('Provider binding expired')
  })

  it('retains a consumed task when the enqueue acknowledgment is lost', async () => {
    const f = scheduledFixture()
    f.control.mockImplementationOnce(async (_id, _request, _ms, _signal, _canSend, _before, dispatch) => {
      dispatch?.(f.owner)
      f.consume()
      throw new ControlRequestOutcomeUnknownError('enqueue_scheduled_task')
    })
    expect(await f.submit()).toEqual({ status: 'queued' })
    expect(f.completed()).toBe(false)
    f.emit({ type: 'result', is_error: false, result: 'done' })
    await Promise.resolve()
    expect(f.completed()).toBe(true)
    expect(f.control).toHaveBeenCalledTimes(1)
    expect(f.interrupt).not.toHaveBeenCalled()
  })

  it('keeps a scheduled plan under its occurrence when the requested model needs a restart', async () => {
    const f = scheduledFixture()
    const ws = userSocket(f.sessionId)
    const stopped = mock(() => {})
    const unobserve = observeSessionTurns(event => {
      if (event.sessionId === f.sessionId && event.type === 'stopped') stopped()
    })
    try {
      await f.submit()
      f.consume()
      spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
        filePath: '/tmp/scheduled-plan.jsonl', projectDir: '/tmp', workDir: '/tmp',
        transcriptMessageCount: 0, customTitle: null, runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
      })
      const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
      spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
      const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      const request = { type: 'permission_response', requestId: 'plan', allowed: true }
      handleWebSocket.message(ws, JSON.stringify({
        ...request, inputAttemptId: 'switch', runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
      }))
      for (let i = 0; i < 60; i++) await Promise.resolve()
      expect(respond).not.toHaveBeenCalled()
      expect(ws.sent).toContainEqual(expect.objectContaining({
        type: 'error', requestId: 'plan', inputAttemptId: 'switch', approvalOutcome: 'rejected',
        code: 'SCHEDULED_TASK_RUNTIME_RESTART_UNAVAILABLE',
      }))
      expect(stopped).not.toHaveBeenCalled()
      expect(f.interrupt).not.toHaveBeenCalled()
      expect(metadata).not.toHaveBeenCalled()
      expect(f.completed()).toBe(false)
      handleWebSocket.message(ws, JSON.stringify(request))
      expect(respond).toHaveBeenCalledTimes(1)
      f.emit({ type: 'result', is_error: false, result: 'scheduled result' })
      await Promise.resolve()
      expect(f.result()).toMatchObject({ result: 'scheduled result' })
      expect(send).not.toHaveBeenCalled()
    } finally {
      unobserve()
      f.drained.abort()
    }
  })

  it.each(['batch', 'legacy replay'])('keeps the scheduled result separate after a human takes over via %s', async kind => {
    const f = scheduledFixture()
    await f.submit()
    f.consume()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.message(userSocket(f.sessionId), JSON.stringify({ type: 'user_message', content: 'Human' }))
    for (let i = 0; i < 40; i++) await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)
    f.stop()
    expect(f.interrupt).not.toHaveBeenCalled()
    const uuid = send.mock.calls[0]![3]!.messageUuid
    if (kind === 'batch') f.emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [uuid] })
    else f.emit({ type: 'user', isReplay: true, uuid, message: { role: 'user', content: 'Human' } })
    f.emit({ type: 'result', is_error: false, result: 'human' })
    f.emit({ type: 'result', is_error: false, result: 'unscoped' })
    await Promise.resolve()
    expect(f.completed()).toBe(false)
    f.drained.abort()
    await Promise.resolve()
    expect(f.completed()).toBe(true)
  })

  it.each(['timeout', 'user stop'])('revokes an unsent scheduled admission on %s without interrupting the CLI', async reason => {
    const f = scheduledFixture()
    f.control.mockImplementationOnce(async (_id, _request, _ms, _signal, canSend) => {
      if (reason === 'timeout') expect(f.stop()).toBeUndefined()
      else stopSessionTurn(f.sessionId)
      expect(canSend?.()).toBe(false)
      throw new Error('cancelled before write')
    })
    await expect(f.submit()).rejects.toThrow('cancelled before write')
    expect(f.interrupt).not.toHaveBeenCalled()
    expect(f.force).not.toHaveBeenCalled()
    expect(f.kill).not.toHaveBeenCalled()
    expect(getSessionTurnState(f.sessionId)).toBe('idle')
  })

  it.each(['reserve', 'launch', 'before send', 'after send'])('a scheduled turn keeps the reserving host through %s', async phase => {
    const f = scheduledFixture()
    const release = mock(async () => {})
    const events: string[] = []
    const unsubscribe = observeSessionTurns(event => { events.push(event.type) })
    const replacement = mock(async () => { throw new Error('replacement is full') })
    let disposeReplacement: (() => void) | undefined
    const replace = () => {
      disposeReplacement = turnEvents.registerSessionTurnAdmissionGuard(replacement, async () => false)
    }
    let attempts = 0
    let ownsReservation: boolean | undefined
    const dispose = turnEvents.registerSessionTurnAdmissionGuard(async (_id, canAdmit) => {
      if (++attempts === 1) throw new ApiError(409, 'Full', 'SESSION_WORKER_CAPACITY')
      if (phase === 'reserve') replace()
      ownsReservation = canAdmit()
      return { release }
    })
    const writes = mock(() => {})
    if (phase === 'launch') {
      spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async () => {
        replace()
        return null
      })
    }
    f.control.mockImplementationOnce(async (_id, _request, _ms, _signal, canSend, beforeSend) => {
      if (!canSend?.()) throw new Error('cancelled before receipt')
      await beforeSend?.()
      if (!canSend?.()) throw new Error('cancelled before write')
      writes()
      if (phase === 'after send') replace()
      return { status: 'queued' }
    })
    try {
      const submission = submitScheduledTaskTurn(f.sessionId, 'Check', {
        serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence',
        signal: new AbortController().signal,
        scheduledTask: { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' },
        beforeSend: async () => {
          if (phase === 'before send') replace()
          return true
        },
      })
      if (phase === 'after send') {
        expect(await submission).toEqual({ status: 'queued' })
        expect(writes).toHaveBeenCalledTimes(1)
        expect(release).not.toHaveBeenCalled()
      } else {
        await expect(submission).rejects.toThrow()
        expect(writes).not.toHaveBeenCalled()
        expect(release).toHaveBeenCalledTimes(1)
        expect(getSessionTurnState(f.sessionId)).toBe('idle')
        expect(events).not.toContain('input-committed')
        if (phase !== 'before send') expect(events).not.toContain('user-input')
      }
      expect(attempts).toBe(2)
      expect(ownsReservation).toBe(phase !== 'reserve')
      expect(replacement).not.toHaveBeenCalled()
      expect(f.interrupt).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      disposeReplacement?.()
      dispose()
      f.drained.abort()
    }
  })

  it.each(['available', 'cancelled', 'waiting abort', 'host replacement', 'user stop'])('a scheduled turn losing the last worker slot waits before writing until %s', async outcome => {
    const f = scheduledFixture()
    const controller = new AbortController()
    const capacity = new ApiError(409, 'No free worker', 'SESSION_WORKER_CAPACITY')
    const firstAdmission = Promise.withResolvers<void>()
    let attempts = 0
    const replacement = mock(async () => ({ release: async () => {} }))
    let releaseHost: (() => void) | undefined
    const dispose = turnEvents.registerSessionTurnAdmissionGuard(async () => {
      if (++attempts === 1) {
        firstAdmission.resolve()
        throw capacity
      }
      return { release: async () => {} }
    })
    try {
      const submission = submitScheduledTaskTurn(f.sessionId, 'Check', {
        serverHost: '127.0.0.1', serverPort: 1234, messageId: 'occurrence', signal: controller.signal,
        scheduledTask: { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' },
      })
      await firstAdmission.promise
      expect(f.control).not.toHaveBeenCalled()
      if (outcome !== 'available') {
        if (outcome !== 'cancelled') await new Promise(resolve => setImmediate(resolve))
        if (outcome === 'host replacement') releaseHost = turnEvents.registerSessionTurnAdmissionGuard(replacement)
        else if (outcome === 'user stop') stopSessionTurn(f.sessionId)
        else controller.abort()
        await expect(submission).rejects.toThrow()
        expect(attempts).toBe(1)
        expect(replacement).not.toHaveBeenCalled()
        expect(f.interrupt).not.toHaveBeenCalled()
        expect(f.control).not.toHaveBeenCalled()
        expect(getSessionTurnState(f.sessionId)).toBe('idle')
      } else {
        expect(await submission).toEqual({ status: 'queued' })
        expect(attempts).toBe(2)
        expect(f.control).toHaveBeenCalledTimes(1)
      }
    } finally {
      releaseHost?.()
      dispose()
      f.drained.abort()
    }
  })

  it('uses the shared control turn without any renderer and observes completion', async () => {
    const callbacks = fixture()
    const control = spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const ordinary = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const events: string[] = []
    const unobserve = observeSessionTurns(event => { events.push(event.type) })
    try {
      const ack = await submitSessionTurn('worker', 'Inspect code', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'assignment', sourceSessionId: 'root' })
      expect(ack).toEqual({ status: 'queued' })
      expect(control.mock.calls[0]?.[1]).toEqual({ subtype: 'enqueue_session_message', message_id: 'assignment', sender_session_id: 'root', text: 'Inspect code', start_if_idle: true })
      expect(ordinary).not.toHaveBeenCalled()
      expect(getSessionTurnState('worker')).toBe('running')
      for (const cb of [...callbacks]) cb({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', message_id: 'assignment', source_uuid: sessionMessageUuid('assignment') })
      for (const cb of [...callbacks]) cb({ type: 'result', result: 'Finished', is_error: false })
      await Promise.resolve()
      expect(getSessionTurnState('worker')).toBe('idle')
      expect(ack.status).toBe('queued')
      expect(events).toContain('output')
    } finally { unobserve() }
  })

  it('delivers peer /clear as ordinary agent text while preserving the real user command', async () => {
    fixture()
    const control = spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    const clear = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue(undefined)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/session-clear-fixture')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    const stop = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    await submitSessionTurn('peer-target', '/clear', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'clear-text', sourceSessionId: 'root' })
    expect(control.mock.calls[0]?.[1]).toMatchObject({ subtype: 'enqueue_session_message', text: '/clear' })
    expect(clear).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()

    const ws = { data: { sessionId: 'user-target', connectedAt: Date.now(), channel: 'client' as const, sdkToken: null, serverHost: '127.0.0.1', serverPort: 1234 }, send: mock(() => 1), close: mock(() => {}) }
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(clear).toHaveBeenCalledWith('user-target', '/tmp/session-clear-fixture', 'default')
    expect(stop).toHaveBeenCalledWith('user-target')
    expect(control).toHaveBeenCalledTimes(1)
  })

  function userSocket(sessionId: string) {
    const sent: any[] = []
    return { data: { sessionId, connectedAt: Date.now(), channel: 'client' as const, sdkToken: null, serverHost: '127.0.0.1', serverPort: 1234 }, send: mock((value: string) => { sent.push(JSON.parse(value)); return 1 }), close: mock(() => {}), sent }
  }

  it.each(['unreadable', 'missing', 'legacy'])('handles a cold %s session without changing its project authority', async source => {
    fixture()
    const { ensureCliSessionStartedForControl } = await import('../ws/handler.js')
    const id = source === 'legacy' ? 'named-live-channel' : crypto.randomUUID()
    const lookup = spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(null)
    if (source === 'unreadable') lookup.mockRejectedValue(new Error('Storage unavailable'))
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const attempt = ensureCliSessionStartedForControl(id, new URL('http://127.0.0.1:1234'))
    if (source === 'legacy') {
      await attempt
      expect(start).toHaveBeenCalledTimes(1)
      expect(start.mock.calls[0]?.[3]?.resumeInterruptedTurn).toBe(false)
    } else {
      await expect(attempt).rejects.toMatchObject({ code: source === 'missing' ? 'SESSION_DELETED' : 'WORKDIR_INVALID' })
      expect(start).not.toHaveBeenCalled()
    }
  })

  it.each(['scheduled', 'peer', 'manual'])('starts a cold %s turn with the correct interrupted prompt policy', async source => {
    const f = scheduledFixture()
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(tmpdir())
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const sent = Promise.withResolvers<void>()
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async () => { sent.resolve(); return true })
    try {
      if (source === 'scheduled') await f.submit()
      else if (source === 'peer') await submitSessionTurn(f.sessionId, 'Check', {
        serverHost: '127.0.0.1', serverPort: 1234, messageId: 'assignment', sourceSessionId: 'root',
      })
      else {
        handleWebSocket.message(userSocket(f.sessionId), JSON.stringify({ type: 'user_message', content: 'Human' }))
        await sent.promise
      }
      expect(start).toHaveBeenCalledTimes(1)
      const settings = start.mock.calls[0]?.[3]
      expect(settings?.prewarm).not.toBe(true)
      if (source === 'manual') expect(settings?.resumeInterruptedTurn).not.toBe(false)
      else expect(settings?.resumeInterruptedTurn).toBe(false)
      expect(send).toHaveBeenCalledTimes(source === 'manual' ? 1 : 0)
      expect(f.control).toHaveBeenCalledTimes(source === 'manual' ? 0 : 1)
    } finally { f.drained.abort() }
  })

  it.each(['registered', 'initially absent'])('revokes a %s admission when the host changes while preparing a manual input', async mode => {
    fixture()
    const release = mock(async () => {})
    const dispose = mode === 'registered'
      ? turnEvents.registerSessionTurnAdmissionGuard(async () => ({ release })) : undefined
    let disposeReplacement: (() => void) | undefined
    const writes = mock(() => {})
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _attachments, options) => {
      disposeReplacement = turnEvents.registerSessionTurnAdmissionGuard(async () => { throw new Error('full') })
      if (mode === 'initially absent') disposeReplacement()
      if (!options?.canSend?.()) return false
      writes()
      return true
    })
    const events: string[] = []
    const unsubscribe = observeSessionTurns(event => { events.push(event.type) })
    try {
      const ws = userSocket('stale-worker')
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Inspect' }))
      for (let i = 0; i < 70; i++) await Promise.resolve()
      expect(send).toHaveBeenCalledTimes(1)
      expect(writes).not.toHaveBeenCalled()
      expect(events).toEqual(['user-input'])
      expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'SESSION_ADMISSION_CHANGED', retryable: true }))
      expect(getSessionTurnState('stale-worker')).toBe('idle')
      expect(release).toHaveBeenCalledTimes(mode === 'registered' ? 1 : 0)
    } finally {
      unsubscribe()
      disposeReplacement?.()
      dispose?.()
    }
  })

  it('rejects a capacity-denied manual turn before SDK delivery without reporting worker failure', async () => {
    fixture()
    spyOn(turnEvents, 'admitSessionUserTurn').mockRejectedValue(new ApiError(409, 'Worker capacity is full. Retry after a worker finishes.', 'SESSION_CAPACITY_FULL'))
    const start = spyOn(conversationService, 'startSession')
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const events: string[] = []
    const unobserve = observeSessionTurns(event => { events.push(event.type) })
    try {
      const ws = userSocket('capacity-worker')
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Start now' }))
      for (let i = 0; i < 30; i++) await Promise.resolve()
      expect(ws.sent).toContainEqual({ type: 'error', code: 'SESSION_CAPACITY_FULL', message: 'Worker capacity is full. Retry after a worker finishes.', retryable: true })
      expect(start).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(events).toEqual([])
      expect(getSessionTurnState('capacity-worker')).toBe('idle')
      expect(getSessionChatActivityState('capacity-worker')).toBe('idle')
    } finally { unobserve() }
  })

  it.each([false, true])('retains the manual reservation only when SDK delivery succeeds (%s)', async sent => {
    fixture()
    const release = mock(async () => {})
    spyOn(turnEvents, 'admitSessionUserTurn').mockResolvedValue({ release })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(sent)
    handleWebSocket.message(userSocket(`delivery-${sent}`), JSON.stringify({ type: 'user_message', content: 'Inspect' }))
    for (let i = 0; i < 70; i++) await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(sent ? 0 : 1)
  })

  it('releases only the cancelled manual admission and never delivers after Stop', async () => {
    fixture()
    let finish!: (lease: { release: () => Promise<void> }) => void
    let canAdmit: (() => boolean) | undefined
    const release = mock(async () => {})
    spyOn(turnEvents, 'admitSessionUserTurn').mockImplementation(async (_id, isCurrent) => {
      canAdmit = isCurrent
      return new Promise(resolve => { finish = resolve })
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.message(userSocket('cancel-worker'), JSON.stringify({ type: 'user_message', content: 'Start now' }))
    for (let i = 0; i < 30 && !canAdmit; i++) await Promise.resolve()
    expect(canAdmit?.()).toBe(true)
    expect(getSessionTurnState('cancel-worker')).toBe('blocked')
    stopSessionTurn('cancel-worker')
    expect(canAdmit?.()).toBe(false)
    finish({ release })
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(release).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not deliver a control after Stop revokes admission during readiness', async () => {
    fixture()
    let allowWrite: (() => boolean) | undefined
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockImplementation(async (_id, _request, _timeout, _signal, canSend) => {
      allowWrite = canSend
      await ready
      if (!canSend?.()) throw new Error('Delivery cancelled')
      return { status: 'queued' }
    })
    const pending = submitSessionTurn('worker', 'Inspect', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'stopped', sourceSessionId: 'root' })
    for (let i = 0; i < 30 && !allowWrite; i++) await Promise.resolve()
    expect(allowWrite?.()).toBe(true)
    stopSessionTurn('worker')
    expect(allowWrite?.()).toBe(false)
    release()
    await expect(pending).rejects.toThrow('Delivery cancelled')
  })

  it('rejects a revoked collaboration before starting a turn', async () => {
    fixture()
    const control = spyOn(conversationService, 'requestControl')
    await expect(submitSessionTurn('worker', 'Inspect', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'gone', sourceSessionId: 'root', canSend: () => false })).rejects.toThrow('cancelled')
    expect(control).not.toHaveBeenCalled()
    expect(getSessionTurnState('worker')).toBe('idle')
  })

  it('moves a delegated title into the worktree transcript when no renderer is attached', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'session-turn-title-'))
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    const sessionId = '0b5e1c4a-2f6d-4c8e-9a1b-3d7f5e9c2a10'
    const title = 'Review the auth boundary'
    // Creation names the launch directory; the CLI then writes the
    // conversation into its worktree and reports that cwd in system/init.
    const placeholder = join(configDir, 'projects', '-tmp-collab-source', `${sessionId}.jsonl`)
    const transcript = join(configDir, 'projects', '-tmp-collab-worktree', `${sessionId}.jsonl`)
    const jsonl = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
    try {
      await mkdir(join(placeholder, '..'), { recursive: true })
      await mkdir(join(transcript, '..'), { recursive: true })
      await writeFile(placeholder, jsonl([
        { type: 'session-meta', isMeta: true, workDir: '/tmp/collab-source', timestamp: '2026-01-01T00:00:00.000Z' },
        { type: 'custom-title', customTitle: title, timestamp: '2026-01-01T00:00:00.000Z' },
      ]))
      await writeFile(transcript, jsonl([{
        type: 'user', uuid: 'assignment-user', parentUuid: null, sessionId, cwd: '/tmp/collab-worktree',
        timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'Message from another session' },
      }]))
      const callbacks = new Set<(message: any) => void>()
      spyOn(conversationService, 'hasSession').mockReturnValue(true)
      spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
      spyOn(conversationService, 'onOutput').mockImplementation((_id, cb) => { callbacks.add(cb) })
      spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, cb) => { callbacks.delete(cb) })
      spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })

      await submitSessionTurn(sessionId, title, { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'assignment', sourceSessionId: 'root' })
      for (const cb of [...callbacks]) cb({ type: 'system', subtype: 'init', cwd: '/tmp/collab-worktree', model: 'mock-opus', session_id: sessionId })

      const deadline = Date.now() + 5_000
      while (await access(placeholder).then(() => true, () => false)) {
        if (Date.now() > deadline) throw new Error('placeholder transcript was never retired')
        await Bun.sleep(10)
      }
      expect(await readFile(transcript, 'utf8')).toContain(`"customTitle":"${title}"`)
      expect((await sessionService.listSessions()).sessions.find(session => session.id === sessionId)?.title).toBe(title)
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      await rm(configDir, { recursive: true, force: true })
    }
  })

  it('returns explicit historical-consumption acknowledgments without inventing a fresh turn', async () => {
    fixture()
    spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'consumed', duplicate: true })
    const ack = await submitSessionTurn('worker', 'Already read', { serverHost: '127.0.0.1', serverPort: 1234, messageId: 'duplicate', sourceSessionId: 'root' })
    expect(ack).toEqual({ status: 'consumed' })
    expect(getSessionTurnState('worker')).toBe('idle')
  })
})
