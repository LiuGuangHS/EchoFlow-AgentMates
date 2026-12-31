import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import { launchUltraplan, stopUltraplan } from '../../commands/ultraplan.js'
import { executionErrorResult } from '../../QueryEngine.js'
import * as analytics from '../../services/analytics/index.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createStore } from '../../state/store.js'
import { TaskOutputTool } from '../../tools/TaskOutputTool/TaskOutputTool.js'
import * as remote from '../../utils/background/remote/remoteSession.js'
import * as logging from '../../utils/log.js'
import { getCommandQueue, resetCommandQueue } from '../../utils/messageQueueManager.js'
import { drainSdkEvents } from '../../utils/sdkEventQueue.js'
import * as storage from '../../utils/sessionStorage.js'
import * as delay from '../../utils/sleep.js'
import * as output from '../../utils/task/diskOutput.js'
import * as teleport from '../../utils/teleport.js'
import * as api from '../../utils/teleport/api.js'
import { approval, privatePlan, sessionId } from '../../utils/ultraplan/__tests__/fixtures.js'
import { stopTask, stopTaskFromControlRequest } from '../stopTask.js'
import { getRemoteTaskSessionUrl, registerRemoteAgentTask, RemoteAgentTask, restoreRemoteAgentTasks } from './RemoteAgentTask.js'

const url = getRemoteTaskSessionUrl(sessionId)
const other = { sessionId: 'session_other', taskId: 'rother000', plan: 'other plan' }
const otherUrl = getRemoteTaskSessionUrl(other.sessionId)
const interactive = getIsInteractive()

beforeEach(() => {
  setIsInteractive(false)
  spyOn(remote, 'checkBackgroundRemoteSessionEligibility').mockResolvedValue([])
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(storage, 'recordQueueOperation').mockResolvedValue(undefined)
  spyOn(storage, 'writeRemoteAgentMetadata').mockResolvedValue(undefined)
  spyOn(output, 'initTaskOutput').mockImplementation(async id => output.getTaskOutputPath(id))
})

afterEach(() => {
  mock.restore()
  resetCommandQueue()
  drainSdkEvents()
  setIsInteractive(interactive)
})

function nextTurn() {
  return new Promise<void>(resolve => setImmediate(resolve))
}

async function launch() {
  const { getState: getAppState, setState: setAppState } = createStore(getDefaultAppState())
  const create = spyOn(teleport, 'teleportToRemote').mockResolvedValue({ id: sessionId, title: 'Plan' })
  const archive = spyOn(teleport, 'archiveRemoteSession').mockResolvedValue(undefined)
  const append = spyOn(output, 'appendTaskOutput').mockImplementation(() => {})
  spyOn(output, 'getTaskOutput').mockImplementation(async id =>
    append.mock.calls.filter(([taskId]) => taskId === id).map(([, text]) => text).join(''),
  )
  const evict = spyOn(output, 'evictTaskOutput').mockResolvedValue(undefined)
  const remove = spyOn(storage, 'deleteRemoteAgentMetadata').mockResolvedValue(undefined)
  // Registration starts the detail poll first, then the independent approval scanner.
  const progress = Promise.withResolvers<teleport.PollRemoteSessionResponse>()
  const decision = Promise.withResolvers<teleport.PollRemoteSessionResponse>()
  const poll = spyOn(teleport, 'pollRemoteSessionEvents')
    .mockRejectedValue(new Error('Unexpected poll'))
    .mockReturnValueOnce(progress.promise)
    .mockReturnValueOnce(decision.promise)
  await launchUltraplan({ getAppState, setAppState, signal: new AbortController().signal, blurb: 'Plan' })
  await nextTurn()
  const [task] = Object.values(getAppState().tasks)
  if (task?.type !== 'remote_agent' || !task.isUltraplan) throw new Error('Expected a remote plan')
  expect(poll.mock.calls).toEqual([[sessionId, null], [sessionId, null]])
  expect(getAppState().ultraplanSessionUrl).toBe(url)
  expect(drainSdkEvents()).toMatchObject([{ subtype: 'task_started', task_id: task.id }])

  const timers = spyOn(globalThis, 'setTimeout')
  return {
    getAppState, setAppState, task, progress, decision, create, archive, append, evict, remove,
    async [Symbol.asyncDispose]() {
      setAppState(prev => ({ ...prev, tasks: {} }))
      progress.resolve({ newEvents: [], lastEventId: null, sessionStatus: 'archived' })
      decision.resolve(approval('local'))
      await nextTurn()
      for (const [index, args] of timers.mock.calls.entries()) {
        const result = timers.mock.results[index]
        if (args[1] === 1000 && result?.type === 'return') clearTimeout(result.value)
      }
    },
  }
}

test.each(['generic', 'dedicated'])('%s stop releases the approved local plan exactly once', async route => {
  await using plan = await launch()
  const { getAppState, setAppState, task, decision, archive } = plan
  plan.progress.resolve(approval('local'))
  decision.resolve(approval('local'))
  await nextTurn()
  expect(getAppState().ultraplanPendingChoice).toEqual({ sessionId, taskId: task.id, plan: privatePlan })
  archive.mockRejectedValue(new Error('Archive unavailable'))
  if (route === 'generic') await stopTask(task.id, plan)
  else await stopUltraplan(task.id, sessionId, setAppState)
  expect(getAppState().tasks[task.id]).toMatchObject({ status: 'killed', notified: true })
  expect(getAppState().ultraplanSessionUrl).toBeUndefined()
  expect(getAppState().ultraplanPendingChoice).toBeUndefined()
  await stopUltraplan(task.id, sessionId, setAppState)
  expect(archive.mock.calls).toEqual([[sessionId]])
  expect(plan.evict.mock.calls).toEqual([[task.id]])
  expect(plan.remove.mock.calls).toEqual([[task.id]])
  expect(drainSdkEvents()).toEqual([
    expect.objectContaining({ subtype: 'task_notification', task_id: task.id, status: 'stopped', summary: 'Plan' }),
  ])
  if (route === 'generic') expect(getCommandQueue()).toEqual([])
  else expect(getCommandQueue()).toEqual([
    expect.objectContaining({ mode: 'task-notification', value: 'Ultraplan stopped.\n\nSession: ' + url }),
    expect.objectContaining({ mode: 'task-notification', isMeta: true }),
  ])
})

test('a pending browser decision can still be cancelled and archived', async () => {
  await using plan = await launch()
  const pending = approval('remote')
  pending.newEvents.pop()
  plan.progress.resolve(pending)
  await nextTurn()
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('killed')
  expect(plan.archive.mock.calls).toEqual([[sessionId]])
  expect(getCommandQueue()).toHaveLength(2)
})

test('the returned plan stays in memory and out of task output, logs and model messages', async () => {
  const callTool = await loadToolCaller()
  await using plan = await launch()
  const { task, getAppState, progress, decision, archive, append } = plan
  progress.resolve(approval('local'))
  decision.resolve(approval('local'))
  await nextTurn()
  expect(getAppState().ultraplanPendingChoice).toEqual({ taskId: task.id, sessionId, plan: privatePlan })
  expect(getAppState().ultraplanSessionUrl).toBe(url)
  expect(getAppState().tasks[task.id]).toMatchObject({
    status: 'running', ultraplanPhase: 'plan_ready',
    log: [{ message: { content: [{ type: 'tool_use', name: 'ExitPlanMode', input: {} }] } }],
  })
  expect(JSON.stringify(getAppState().tasks)).not.toContain(privatePlan)
  expect(append).not.toHaveBeenCalled()
  const { data } = await callTool(TaskOutputTool,
    { task_id: task.id, block: false, timeout: 0 }, createToolUseContext(getAppState()))
  expect(data.task?.output).toBe('')
  expect(JSON.stringify(TaskOutputTool.mapToolResultToToolResultBlockParam(data, 'read'))).not.toContain(privatePlan)
  expect(getCommandQueue()).toEqual([])
  expect(drainSdkEvents()).toEqual([])
  expect(archive).not.toHaveBeenCalled()
  expect(plan.remove).not.toHaveBeenCalled()
})

test.each(['local', 'remote'] as const)('%s decision seen by the detail poll survives an approval poll error', async target => {
  await using plan = await launch()
  plan.progress.resolve(approval(target))
  await nextTurn()
  plan.decision.reject(new Error(privatePlan))
  await nextTurn()
  const state = plan.getAppState()
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.append).not.toHaveBeenCalled()
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
  if (target === 'local') {
    expect(state.tasks[plan.task.id]?.status).toBe('running')
    expect(state.ultraplanPendingChoice?.plan).toBe(privatePlan)
    expect(getCommandQueue()).toEqual([])
  } else {
    expect(state.tasks[plan.task.id]?.status).toBe('completed')
    expect(state.ultraplanPendingChoice).toBeUndefined()
    expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
  }
})

test.each(['local', 'remote', 'error'])('a late %s response cannot affect a replacement with the same task ID', async result => {
  await using plan = await launch()
  const { task, getAppState, setAppState } = plan
  setAppState(prev => ({
    ...prev,
    tasks: { [task.id]: { ...task, sessionId: other.sessionId } },
    ultraplanSessionUrl: otherUrl,
    ultraplanPendingChoice: { ...other, taskId: task.id },
  }))
  const before = getAppState()
  plan.progress.resolve({ ...approval('local'), sessionStatus: 'archived' })
  if (result === 'error') plan.decision.reject(new Error('Offline failure'))
  else plan.decision.resolve(approval(result === 'remote' ? 'remote' : 'local'))
  await nextTurn()
  await stopUltraplan(task.id, sessionId, setAppState)
  expect(getAppState()).toBe(before)
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.append).not.toHaveBeenCalled()
  expect(plan.remove).not.toHaveBeenCalled()
  expect(getCommandQueue()).toEqual([])
  expect(drainSdkEvents()).toEqual([])
})

test('web approval without a plan marker is final and never echoed as an extraction error', async () => {
  await using plan = await launch()
  plan.decision.resolve(approval('remote', 'Approved ' + privatePlan))
  await nextTurn()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(plan.remove.mock.calls).toEqual([[plan.task.id]])
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.getAppState().ultraplanSessionUrl).toBeUndefined()
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
})

test('a web approval already in flight supersedes an earlier handoff and blocks a stale stop', async () => {
  await using plan = await launch()
  plan.progress.resolve(approval('local'))
  await nextTurn()
  expect(plan.getAppState().ultraplanPendingChoice?.taskId).toBe(plan.task.id)
  plan.decision.resolve(approval('remote'))
  await nextTurn()
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(plan.getAppState().ultraplanPendingChoice).toBeUndefined()
  expect(plan.getAppState().ultraplanSessionUrl).toBeUndefined()
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
})

test('a successful ExitPlanMode result without plan text cannot be archived by stop', async () => {
  await using plan = await launch()
  plan.progress.resolve(approval('remote', 'Approved'))
  await nextTurn()
  expect(await stopTaskFromControlRequest(plan.task.id, plan)).toMatchObject({ ok: false })
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.archive).not.toHaveBeenCalled()
  plan.decision.resolve(approval('remote', 'Approved'))
  await nextTurn()
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
  expect(drainSdkEvents()).toEqual([])
})

test('an offline decision keeps the session stoppable and only explicit stop archives it once', async () => {
  await using plan = await launch()
  plan.decision.reject(new Error('Offline failure ' + privatePlan))
  await nextTurn()
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('running')
  expect(plan.getAppState().ultraplanSessionUrl).toBe(url)
  expect(getCommandQueue()).toEqual([
    expect.objectContaining({ value: expect.stringContaining('could not confirm') }),
  ])
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('killed')
  expect(plan.archive.mock.calls).toEqual([[sessionId]])
  expect(plan.remove.mock.calls).toEqual([[plan.task.id]])
  expect(drainSdkEvents()).toMatchObject([{ task_id: plan.task.id, status: 'stopped' }])
  expect(getCommandQueue()).toEqual([
    expect.objectContaining({ value: expect.stringContaining('could not confirm') }),
    expect.objectContaining({ value: expect.stringContaining('Ultraplan stopped.') }),
    expect.objectContaining({ isMeta: true }),
  ])
})

test('a later web approval survives an inconclusive approval poll', async () => {
  await using plan = await launch()
  plan.decision.reject(new Error(privatePlan))
  await nextTurn()
  plan.progress.resolve(approval('remote'))
  await nextTurn()
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(plan.archive).not.toHaveBeenCalled()
  expect(getCommandQueue()).toMatchObject([
    { value: expect.stringContaining('could not confirm') },
    { value: expect.stringContaining('executing in') },
  ])
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
})

test('a confirmed remote failure is final and reported once without echoing the payload', async () => {
  await using plan = await launch()
  const failed = { newEvents: [executionErrorResult([privatePlan])], lastEventId: 'end' }
  plan.decision.resolve(failed)
  await nextTurn()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('failed')
  plan.progress.resolve(failed)
  await nextTurn()
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('failed')
  expect(plan.getAppState().ultraplanSessionUrl).toBeUndefined()
  expect(plan.remove.mock.calls).toEqual([[plan.task.id]])
  expect(plan.archive).not.toHaveBeenCalled()
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('Ultraplan failed') }])
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
  expect(drainSdkEvents()).toEqual([])
})

test('a failed launch releases the start guard without echoing the submitted draft', async () => {
  const { getState: getAppState, setState: setAppState } = createStore(getDefaultAppState())
  const errors = spyOn(logging, 'logError').mockImplementation(() => {})
  spyOn(teleport, 'teleportToRemote').mockRejectedValue(new Error(privatePlan))
  await launchUltraplan({
    getAppState, setAppState, signal: new AbortController().signal, blurb: '', seedPlan: privatePlan,
  })
  await nextTurn()
  expect(getAppState().ultraplanLaunching).toBeUndefined()
  expect(getAppState().ultraplanSessionUrl).toBeUndefined()
  expect(Object.keys(getAppState().tasks)).toEqual([])
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('session setup') }])
  expect(JSON.stringify(getCommandQueue())).not.toContain(privatePlan)
  expect(errors).toHaveBeenCalledTimes(1)
  expect(String(errors.mock.calls[0]![0])).not.toContain(privatePlan)
})

test('a browser input request stays visible until the detail poll observes remote archival', async () => {
  await using plan = await launch()
  const pause = Promise.withResolvers<void>()
  spyOn(delay, 'sleep').mockReturnValueOnce(pause.promise)
  try {
    plan.decision.resolve({ newEvents: [], sessionStatus: 'requires_action', lastEventId: null })
    await nextTurn()
    expect(plan.getAppState().tasks[plan.task.id]).toMatchObject({ status: 'running', ultraplanPhase: 'needs_input' })
    plan.progress.resolve({ newEvents: [], sessionStatus: 'archived', lastEventId: null })
    await nextTurn()
  } finally {
    pause.resolve()
    await nextTurn()
  }
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(plan.remove.mock.calls).toEqual([[plan.task.id]])
  expect(plan.archive).not.toHaveBeenCalled()
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('archived') }])
})

test('a detail transport error never writes the response body into logs', async () => {
  await using plan = await launch()
  const errors = spyOn(logging, 'logError').mockImplementation(() => {})
  plan.progress.reject(new Error(privatePlan))
  await nextTurn()
  expect(errors).toHaveBeenCalledTimes(1)
  expect(String(errors.mock.calls[0]![0])).not.toContain(privatePlan)
  expect(plan.append).not.toHaveBeenCalled()
  expect(plan.archive).not.toHaveBeenCalled()
})

test('a restored Ultraplan recognizes web approval even without the optional legacy flag', async () => {
  const { getState: getAppState, setState: setAppState } = createStore(getDefaultAppState())
  const taskId = 'rrestored'
  spyOn(storage, 'listRemoteAgentMetadata').mockResolvedValue([{
    taskId, sessionId, title: 'Plan', command: '', remoteTaskType: 'ultraplan', spawnedAt: 1,
  }])
  spyOn(api, 'fetchSession').mockResolvedValue({
    type: 'session', id: sessionId, title: 'Plan', session_status: 'running',
    environment_id: 'fixture', created_at: '', updated_at: '',
    session_context: {
      sources: [], cwd: '/fixture', outcomes: null, custom_system_prompt: null,
      append_system_prompt: null, model: null,
    },
  })
  const remove = spyOn(storage, 'deleteRemoteAgentMetadata').mockResolvedValue(undefined)
  const archive = spyOn(teleport, 'archiveRemoteSession').mockResolvedValue(undefined)
  const append = spyOn(output, 'appendTaskOutput').mockImplementation(() => {})
  const poll = spyOn(teleport, 'pollRemoteSessionEvents').mockResolvedValue(approval('remote'))
  await restoreRemoteAgentTasks({ getAppState, setAppState, abortController: new AbortController() })
  await nextTurn()
  expect(poll.mock.calls).toEqual([[sessionId, null]])
  expect(getAppState().tasks[taskId]).toMatchObject({ status: 'completed', isUltraplan: true })
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
  expect(archive).not.toHaveBeenCalled()
  expect(append).not.toHaveBeenCalled()
  expect(remove.mock.calls).toEqual([[taskId]])
})

test('a stale task or session handle cannot stop a different plan', async () => {
  await using plan = await launch()
  const before = plan.getAppState()
  await stopUltraplan(plan.task.id, other.sessionId, plan.setAppState)
  await stopUltraplan(other.taskId, sessionId, plan.setAppState)
  expect(plan.getAppState()).toBe(before)
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.remove).not.toHaveBeenCalled()
  expect(drainSdkEvents()).toEqual([])
  expect(getCommandQueue()).toEqual([])
})

test('only generic stop owns an ordinary remote task, even with the same session URL', async () => {
  await using plan = await launch()
  const { task, setAppState, getAppState } = plan
  setAppState(prev => ({
    ...prev,
    tasks: { [task.id]: { ...task, isUltraplan: false, remoteTaskType: 'remote-agent' } },
  }))
  await stopUltraplan(task.id, sessionId, setAppState)
  expect(getAppState().tasks[task.id]?.status).toBe('running')
  await stopTask(task.id, plan)
  expect(getAppState().tasks[task.id]?.status).toBe('killed')
  expect(getAppState().ultraplanSessionUrl).toBe(url)
  expect(plan.archive.mock.calls).toEqual([[sessionId]])
  expect(getCommandQueue()).toEqual([])
})

test('an ordinary remote task still delivers its output and completion notification', async () => {
  const { getState: getAppState, setState: setAppState } = createStore(getDefaultAppState())
  const append = spyOn(output, 'appendTaskOutput').mockImplementation(() => {})
  spyOn(storage, 'deleteRemoteAgentMetadata').mockResolvedValue(undefined)
  spyOn(teleport, 'pollRemoteSessionEvents').mockResolvedValue({
    sessionStatus: 'archived', lastEventId: 'finished',
    newEvents: [{
      type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
      uuid: '11111111-1111-4111-8111-111111111111',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ordinary result', citations: null }] },
    }],
  })
  const task = registerRemoteAgentTask({
    remoteTaskType: 'remote-agent', session: { id: sessionId, title: 'Report' }, command: 'report',
    context: { getAppState, setAppState, abortController: new AbortController() },
  })
  await nextTurn()
  expect(append.mock.calls).toEqual([[task.taskId, 'ordinary result\n']])
  expect(getAppState().tasks[task.taskId]?.status).toBe('completed')
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('Report') }])
})

test.each(['task', 'session'])('another %s owns the pending choice and launch', async mismatch => {
  await using plan = await launch()
  const choice = mismatch === 'task' ? { ...other, sessionId } : { ...other, taskId: plan.task.id }
  plan.setAppState(prev => ({
    ...prev, ultraplanSessionUrl: otherUrl, ultraplanPendingChoice: choice, ultraplanLaunching: true,
  }))
  await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  expect(plan.getAppState().ultraplanSessionUrl).toBe(otherUrl)
  expect(plan.getAppState().ultraplanPendingChoice).toBe(choice)
  expect(plan.getAppState().ultraplanLaunching).toBe(true)
  expect(plan.archive.mock.calls).toEqual([[sessionId]])
})

test('stopping a completed web plan leaves the next launch and its notification alone', async () => {
  await using plan = await launch()
  plan.decision.resolve(approval('remote'))
  await nextTurn()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(getCommandQueue()).toMatchObject([{ value: expect.stringContaining('executing in') }])
  const creating = Promise.withResolvers<null>()
  plan.create.mockReturnValueOnce(creating.promise)
  try {
    await launchUltraplan({
      getAppState: plan.getAppState, setAppState: plan.setAppState,
      blurb: 'Next plan', signal: new AbortController().signal,
    })
    await nextTurn()
    expect(plan.getAppState().ultraplanLaunching).toBe(true)
    const before = plan.getAppState()
    await RemoteAgentTask.kill(plan.task.id, plan.setAppState)
    await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
    expect(plan.getAppState()).toBe(before)
    expect(plan.archive).not.toHaveBeenCalled()
    expect(getCommandQueue()).toHaveLength(1)
    expect(drainSdkEvents()).toEqual([])
  } finally {
    creating.resolve(null)
    await nextTurn()
  }
})

test.each(['local', 'error'])('late %s poll cannot revive a stopped plan or rewrite its output', async result => {
  await using plan = await launch()
  const stopping = stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  plan.setAppState(prev => ({ ...prev, ultraplanSessionUrl: otherUrl, ultraplanPendingChoice: other }))
  await stopping
  plan.progress.resolve({ ...approval('local'), sessionStatus: 'archived' })
  if (result === 'local') plan.decision.resolve(approval('local'))
  else plan.decision.reject(new Error('Stopped while polling'))
  await nextTurn()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('killed')
  expect(plan.append).not.toHaveBeenCalled()
  expect(plan.getAppState().ultraplanPendingChoice).toBe(other)
  expect(plan.getAppState().ultraplanSessionUrl).toBe(otherUrl)
  expect(plan.remove.mock.calls).toEqual([[plan.task.id]])
  expect(plan.archive.mock.calls).toEqual([[sessionId]])
  expect(getCommandQueue()).toHaveLength(2)
})

test.each(['generic', 'dedicated'])('%s stop respects web approval observed by the detail poll', async route => {
  await using plan = await launch()
  const web = approval('remote')
  plan.progress.resolve(web)
  await nextTurn()
  expect(JSON.stringify(plan.getAppState().tasks)).not.toContain(privatePlan)
  if (route === 'generic') {
    expect(await stopTaskFromControlRequest(plan.task.id, plan)).toMatchObject({ ok: false })
  } else {
    await stopUltraplan(plan.task.id, sessionId, plan.setAppState)
  }
  plan.decision.resolve(approval('remote'))
  await nextTurn()
  expect(plan.archive).not.toHaveBeenCalled()
  expect(plan.getAppState().tasks[plan.task.id]?.status).toBe('completed')
  expect(getCommandQueue()).toEqual([expect.objectContaining({ value: expect.stringContaining('executing in') })])
  expect(drainSdkEvents()).toEqual([])
})
