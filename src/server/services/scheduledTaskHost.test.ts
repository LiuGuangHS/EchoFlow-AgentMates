import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionService } from './sessionService.js'
import { conversationService } from './conversationService.js'
import * as handler from '../ws/handler.js'
import * as catalog from './sessionModelCatalog.js'
import { emitSessionTurnEvent, observeSessionTurns } from './sessionTurnEvents.js'
import { executeScheduledSessionTask } from './scheduledTaskHost.js'
import { reportScheduledTaskNotificationDecision } from './scheduledTaskNotificationDecision.js'
import { ScheduledTaskBusyError, withScheduledTaskExecution, type ScheduledSessionTaskInput } from './scheduledTaskExecution.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'scheduled-host-'))
  spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'target' } as any)
  spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(dir)
  spyOn(handler, 'getCollaborationRuntime').mockResolvedValue({ providerId: 'fixture', modelId: 'fixture-model' })
  spyOn(handler, 'getSessionTurnState').mockReturnValue('idle')
  spyOn(catalog, 'validateSessionRuntime').mockImplementation(async runtime => runtime)
})
afterEach(async () => { mock.restore(); await rm(dir, { recursive: true, force: true }) })

function input(): ScheduledSessionTaskInput {
  return {
    task: { id: 'task', name: 'Check', cron: '0 9 * * *', prompt: 'Check status', createdAt: 1, enabled: true, execution: { kind: 'session', targetSessionId: 'target' }, notificationPolicy: 'important' },
    runId: 'run', occurrenceId: 'occurrence', scheduledFor: '2026-10-26T01:00:00Z', signal: new AbortController().signal, canSend: async () => true,
  }
}
const endpoint = { serverHost: '127.0.0.1', serverPort: 1234 }
function consumed() {
  emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'system', subtype: 'session_message_receipt', message_id: 'occurrence', status: 'consumed' } })
}

test('scheduled host accepts only its receipt and root result and retains the notification decision', async () => {
  const resolved = mock(async () => {})
  const deliver = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (id, _content, options) => {
    expect(options.scheduledTask).toMatchObject({ taskId: 'task', runId: 'run' })
    expect(options.scheduledResult).toBe(true)
    expect(options.messageId).toBe('occurrence')
    emitSessionTurnEvent({ type: 'output', sessionId: id, message: { type: 'result', is_error: false, result: 'stale result' } })
    consumed()
    emitSessionTurnEvent({ type: 'output', sessionId: id, message: { type: 'result', parent_tool_use_id: 'child', is_error: false, result: 'nested result' } })
    reportScheduledTaskNotificationDecision('run', id, 'silent')
    emitSessionTurnEvent({ type: 'output', sessionId: id, message: { type: 'result', is_error: false, result: 'No change' } })
    return { status: 'queued' }
  })
  expect(await executeScheduledSessionTask({ ...input(), onSessionResolved: resolved }, endpoint)).toEqual({ status: 'completed', sessionId: 'target', output: 'No change', notificationDecision: 'silent' })
  expect(resolved).toHaveBeenCalledWith('target')
  expect(deliver).toHaveBeenCalledTimes(1)
  expect(() => reportScheduledTaskNotificationDecision('run', 'target', 'notify')).toThrow()
})

test('removed targets and invalid runtime never silently fall back to a new conversation', async () => {
  const send = spyOn(handler, 'submitScheduledTaskTurn')
  spyOn(sessionService, 'getSessionSummary').mockResolvedValue(null)
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'failed', error: 'Scheduled task target session no longer exists' })
  expect(send).not.toHaveBeenCalled()
})

test('a revoked task is not delivered and an already-consumed task is not replayed', async () => {
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockResolvedValue({ status: 'consumed' })
  expect(await executeScheduledSessionTask({ ...input(), canSend: async () => false }, endpoint)).toMatchObject({ status: 'failed' })
  expect(send).not.toHaveBeenCalled()
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'failed', sessionId: 'target', error: expect.stringContaining('already delivered') })
  expect(send).toHaveBeenCalledTimes(1)
})

test.each(['confirmed', 'wrong range', 'empty', 'already consumed', 'lost acknowledgement', 'known failure'] as const)(
  'scheduled review requires an attributed result confirming exactly the pinned commit (%s)', async outcome => {
    const request = input()
    const head = 'a'.repeat(40)
    request.task.review = { branch: 'main' }
    request.review = { workDir: await realpath(dir), range: { branch: 'main', head, count: 1 } }
    spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (_id, _content, options) => {
      if (outcome === 'already consumed') return { status: 'consumed' }
      const result = outcome === 'empty' ? '' : 'Checked all files.\nREVIEWED ' + (outcome === 'wrong range' ? 'b'.repeat(40) : head)
      options.onDispatch?.({
        isCurrent: () => false,
        completed: Promise.resolve(outcome === 'lost acknowledgement' ? undefined : {
          type: 'result', is_error: outcome === 'known failure', result,
        }),
      })
      if (outcome === 'lost acknowledgement') throw new Error('lost control response')
      return { status: 'queued' }
    })
    const result = await executeScheduledSessionTask(request, endpoint)
    if (outcome === 'confirmed') expect(result).toMatchObject({ status: 'completed', output: 'Checked all files.' })
    else if (outcome === 'known failure') {
      expect(result.status).toBe('failed')
      expect(result.delivery).toBeUndefined()
    } else expect(result).toMatchObject({ status: 'failed', delivery: 'uncertain' })
  },
)

test.each(['none', 'legacy'] as const)('only a bound policy marks the terminal observer event (%s)', async policy => {
  const request = input()
  if (policy === 'legacy') delete request.task.notificationPolicy
  else request.task.notificationPolicy = policy
  const callbacks = new Set<(message: any) => void>()
  const emit = (message: object) => { for (const callback of [...callbacks]) callback(message) }
  const drained = new AbortController()
  spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
  spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
  spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Scheduled')
  spyOn(conversationService, 'hasSession').mockReturnValue(true)
  spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
  spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
  spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
  const observed: boolean[] = []
  const unbind = observeSessionTurns(event => {
    if (event.type === 'output' && event.sessionId === 'target' && event.message.type === 'result') {
      observed.push(event.scheduledResult === true)
    }
  })
  spyOn(conversationService, 'requestControl').mockImplementation(async (_id, _request, _ms, _signal, _canSend, _before, dispatch) => {
    dispatch?.({ isCurrent: () => true, drained: drained.signal })
    emit({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', message_id: request.occurrenceId })
    emit({ type: 'result', is_error: false, scheduledResult: policy === 'legacy', result: 'done' })
    return { status: 'queued' }
  })
  try {
    expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'completed', output: 'done' })
    expect(observed).toEqual([policy === 'none'])
  } finally {
    unbind()
    drained.abort()
    handler.__resetWebSocketHandlerStateForTests()
  }
})

test.each(['detached', 'cli'] as const)('a consumed review distinguishes an exit diagnostic from a CLI failure (%s)', async source => {
  const request = input()
  request.task.review = { branch: 'main' }
  request.review = { workDir: await realpath(dir), range: { branch: 'main', head: 'a'.repeat(40), count: 1 } }
  const callbacks = new Set<(message: any) => void>()
  const emit = (message: object) => { for (const callback of [...callbacks]) callback(message) }
  const drained = new AbortController()
  let attached = true
  spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
  spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
  spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Review')
  spyOn(conversationService, 'hasSession').mockImplementation(() => attached)
  spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
  spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
  spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
  const send = spyOn(conversationService, 'requestControl').mockImplementation(async (_id, _request, _ms, _signal, _canSend, _before, dispatch) => {
    dispatch?.({ isCurrent: () => attached, drained: drained.signal })
    emit({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', message_id: request.occurrenceId })
    attached = source === 'cli'
    emit({ type: 'result', is_error: true, result: 'Provider binding expired' })
    drained.abort()
    return { status: 'queued' }
  })
  try {
    const result = await executeScheduledSessionTask(request, endpoint)
    expect(result).toMatchObject({ status: 'failed', error: 'Provider binding expired' })
    expect(result.delivery).toBe(source === 'detached' ? 'uncertain' : undefined)
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    handler.__resetWebSocketHandlerStateForTests()
  }
})

test('a changed review workspace is refused before sending to an existing session', async () => {
  const request = input()
  request.task.review = { branch: 'main' }
  request.review = { workDir: join(dir, 'other'), range: { branch: 'main', head: 'a'.repeat(40), count: 1 } }
  const send = spyOn(handler, 'submitScheduledTaskTurn')
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'failed', delivery: 'not-sent' })
  expect(send).not.toHaveBeenCalled()
})

test('a stop terminates this run without interpreting the next user result', async () => {
  spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async () => {
    consumed()
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'target' })
    emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'next user result' } })
    return { status: 'queued' }
  })
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'failed', error: expect.stringContaining('stopped') })
})

test('aborting after queue acceptance cancels this delivery before a consumed receipt', async () => {
  const controller = new AbortController()
  const stop = spyOn(handler, 'stopScheduledTaskTurn').mockImplementation(() => {
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'target' })
  })
  spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async () => {
    queueMicrotask(() => controller.abort())
    return { status: 'queued' }
  })
  expect(await executeScheduledSessionTask({ ...input(), signal: controller.signal }, endpoint)).toMatchObject({ status: 'timeout' })
  expect(stop).toHaveBeenCalledWith('target', 'occurrence')
})

test.each(['timeout', 'user stop', 'unknown'] as const)('keeps the target lease until the dispatched turn drains after %s', async reason => {
  const controller = new AbortController()
  const dispatched = Promise.withResolvers<void>()
  const done = Promise.withResolvers<undefined>()
  const stop = spyOn(handler, 'stopScheduledTaskTurn').mockImplementation(() => {})
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (_id, _content, options) => {
    options.onDispatch?.({ isCurrent: () => true, completed: done.promise })
    dispatched.resolve()
    if (reason === 'unknown') throw new Error('Lost control response')
    return { status: 'queued' }
  })
  const request = { ...input(), signal: controller.signal }
  const contender = { ...request.task, id: 'second' }
  const execute = withScheduledTaskExecution(dir, request.task, () => executeScheduledSessionTask(request, endpoint))
  await Promise.race([dispatched.promise, execute])
  if (reason === 'timeout') controller.abort()
  if (reason === 'user stop') emitSessionTurnEvent({ type: 'stopped', sessionId: 'target' })
  // Neither an unrelated result nor an idle snapshot proves the original writer stopped.
  consumed()
  emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'human' } })
  try {
    const state = await Promise.race([execute.then(() => 'released'), Bun.sleep(25).then(() => 'held')])
    expect(state).toBe('held')
    await expect(withScheduledTaskExecution(dir, contender, async () => 'ran')).rejects.toBeInstanceOf(ScheduledTaskBusyError)
  } finally {
    done.resolve(undefined)
    await execute
  }
  expect(await execute).toMatchObject({
    status: reason === 'timeout' ? 'timeout' : 'failed',
    error: expect.stringContaining(reason === 'timeout' ? 'timed out' : reason === 'user stop' ? 'stopped' : 'Lost control response'),
  })
  expect(send).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(reason === 'user stop' ? 0 : 1)
  expect(await withScheduledTaskExecution(dir, contender, async () => 'ran')).toBe('ran')
})

test('a replacement stop and result cannot finish the scheduled owner', async () => {
  const done = Promise.withResolvers<Record<string, unknown>>()
  const stop = spyOn(handler, 'stopScheduledTaskTurn')
  spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (_id, _content, options) => {
    options.onDispatch?.({ isCurrent: () => false, completed: done.promise })
    consumed()
    emitSessionTurnEvent({ type: 'stopped', sessionId: 'target' })
    emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'replacement' } })
    done.resolve({ type: 'result', is_error: false, result: 'original' })
    return { status: 'queued' }
  })
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'completed', output: 'original' })
  expect(stop).not.toHaveBeenCalled()
})

test('a new scheduled conversation inherits source permissions and records its runtime before delivery', async () => {
  spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({ workDir: dir, permissionMode: 'default' } as any)
  const runtime = { providerId: 'fixture', modelId: 'fixture-model' }
  spyOn(catalog, 'resolveSessionRuntime').mockResolvedValue(runtime)
  const create = spyOn(sessionService, 'createSession').mockResolvedValue({ sessionId: 'target', workDir: dir } as any)
  const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
  spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async () => {
    expect(metadata).toHaveBeenCalledWith('target', expect.objectContaining({ permissionMode: 'default', runtimeProviderId: 'fixture', runtimeModelId: 'fixture-model' }))
    consumed()
    emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'Finished' } })
    return { status: 'queued' }
  })
  const request = input()
  request.task = { ...request.task, sourceSessionId: 'source', execution: { kind: 'new-session' }, permissionMode: 'bypassPermissions' }
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'completed', sessionId: 'target' })
  expect(create).toHaveBeenCalledWith(dir, undefined, 'default')
})

test('a human turn starting during target validation delays delivery without consuming its result', async () => {
  let busy = true
  spyOn(handler, 'getSessionTurnState').mockImplementation(() => busy ? 'running' : 'idle')
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async () => {
    expect(busy).toBe(false)
    consumed()
    emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'Scheduled result' } })
    return { status: 'queued' }
  })
  const execution = executeScheduledSessionTask(input(), endpoint)
  await Bun.sleep(20)
  expect(send).not.toHaveBeenCalled()
  emitSessionTurnEvent({ type: 'stopped', sessionId: 'target' })
  emitSessionTurnEvent({ type: 'output', sessionId: 'target', message: { type: 'result', is_error: false, result: 'Human result' } })
  busy = false
  expect(await execution).toMatchObject({ status: 'completed', output: 'Scheduled result' })
})

test('cancelling while waiting for a human turn never interrupts that turn', async () => {
  spyOn(handler, 'getSessionTurnState').mockReturnValue('running')
  const send = spyOn(handler, 'submitScheduledTaskTurn')
  const stop = spyOn(handler, 'stopScheduledTaskTurn')
  const controller = new AbortController()
  const execution = executeScheduledSessionTask({ ...input(), signal: controller.signal }, endpoint)
  await Bun.sleep(20)
  controller.abort(new Error('Task timed out'))
  expect(await execution).toMatchObject({ status: 'timeout', error: 'Task timed out' })
  expect(send).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
})
