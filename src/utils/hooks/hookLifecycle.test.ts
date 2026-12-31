import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import axios from 'axios'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getIsInteractive, getSessionId, setIsInteractive } from '../../bootstrap/state.js'
import { clearThreadGoalHook, ensureThreadGoalHookFromTranscript, getThreadGoal, setThreadGoalHook } from '../../goals/goalState.js'
import * as queryModule from '../../query.js'
import { handleStopHooks } from '../../query/stopHooks.js'
import * as api from '../../services/api/claude.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { toArray } from '../generators.js'
import { executePreToolHooks, executeStopHooks } from '../hooks.js'
import * as queue from '../messageQueueManager.js'
import { createAssistantMessage, createCommandInputMessage } from '../messages.js'
import * as shell from '../ShellCommand.js'
import { asSystemPrompt } from '../systemPromptType.js'
import { addFunctionHook, addSessionHook } from './sessionHooks.js'
import { execPromptHook } from './execPromptHook.js'
import { execHttpHook } from './execHttpHook.js'
import { execAgentHook } from './execAgentHook.js'

const interactive = getIsInteractive()
const thread = getSessionId()
let context: ToolUseContext
const length = mock(() => {})

beforeEach(() => {
  setIsInteractive(false)
  length.mockClear()
  context = createToolUseContext(getDefaultAppState(), { mainLoopModel: 'fixture' })
  context.setResponseLength = length
})

afterEach(() => {
  clearThreadGoalHook(context, thread)
  setIsInteractive(interactive)
  mock.restore()
})

function deferredEvaluator() {
  const started = Promise.withResolvers<AbortSignal>()
  const output = Promise.withResolvers<string>()
  const query = spyOn(api, 'queryModelWithoutStreaming').mockImplementation(async ({ signal }) => {
    started.resolve(signal)
    return createAssistantMessage({ content: await output.promise })
  })
  return { started, output, query }
}

async function runStop() {
  const pending = handleStopHooks([], [], asSystemPrompt([]), {}, {}, context, 'sdk')
  type StopEvent = typeof pending extends AsyncIterable<infer Event> ? Event : never
  const messages: StopEvent[] = []
  let next = await pending.next()
  while (next.done !== true) {
    messages.push(next.value)
    next = await pending.next()
  }
  return { result: next.value, text: JSON.stringify(messages) }
}

function collect(timeout?: number) {
  return toArray(executeStopHooks('default', context.abortController.signal, timeout, false, undefined, context, []))
}

test('PreToolUse reports a shared input serialization failure for each matching command', async () => {
  const commands = ['echo first', 'echo second']
  for (const command of commands) {
    addSessionHook(context.setAppState, thread, 'PreToolUse', 'Read', { type: 'command', command })
  }
  const toJSON = mock(() => { throw new Error('unserializable fixture') })
  const results = await toArray(executePreToolHooks('Read', 'tool-1', { toJSON }, context))
  expect(toJSON).toHaveBeenCalledTimes(1)
  const errors = results.flatMap(({ message }) =>
    message?.type === 'attachment' ? [message.attachment] : [],
  )
  expect(errors).toHaveLength(2)
  for (const command of commands) {
    expect(errors).toContainEqual(expect.objectContaining({
      type: 'hook_error_during_execution',
      content: 'Failed to prepare hook input: unserializable fixture',
      command,
    }))
  }
  expect(results.some(result => result.blockingError || result.preventContinuation)).toBe(false)
})

test('an already stopped turn never starts a Goal evaluator', async () => {
  const { query, output } = deferredEvaluator()
  output.resolve('{"ok":true}')
  const goal = setThreadGoalHook(context, thread, 'finish')
  context.abortController.abort()
  const result = await execPromptHook(goal.hook, 'Stop', 'Stop', '{}', context.abortController.signal, context)
  expect(query).not.toHaveBeenCalled()
  expect(result.outcome).toBe('cancelled')
})

for (const action of ['stop', 'clear', 'replace']) {
  test('Goal ' + action + ' cancels an uncooperative evaluator without stale results', async () => {
    const { started, output } = deferredEvaluator()
    setThreadGoalHook(context, thread, 'finish')
    const pending = runStop()
    const signal = await started.promise
    if (action === 'stop') context.abortController.abort()
    else if (action === 'clear') clearThreadGoalHook(context, thread)
    else setThreadGoalHook(context, thread, 'replacement')
    const early = await Promise.race([pending, Bun.sleep(100).then(() => null)])
    output.resolve('{"ok":true}')
    const settled = await pending
    expect(early).not.toBeNull()
    expect(signal.aborted).toBe(true)
    expect(settled.text).not.toMatch(/Goal marked complete|Goal continuing|hook_success/)
    expect(settled.result.blockingErrors).toEqual([])
    expect(settled.result.preventContinuation).toBe(action === 'stop')
    expect(length).not.toHaveBeenCalled()
    expect(getThreadGoal(thread)?.objective).toBe(action === 'clear' ? undefined : action === 'stop' ? 'finish' : 'replacement')
    expect(getEventListeners(context.abortController.signal, 'abort')).toHaveLength(0)
  })
}

test('one evaluator timeout produces exactly one incomplete Goal result and releases its timer', async () => {
  const { output } = deferredEvaluator()
  setThreadGoalHook(context, thread, 'finish')
  const scheduled = spyOn(globalThis, 'setTimeout')
  const cleared = spyOn(globalThis, 'clearTimeout')
  const pending = collect(25)
  await Bun.sleep(85)
  output.resolve('{"ok":true}')
  const results = await pending
  const failures = results.filter(item => item.blockingError)
  expect(failures).toHaveLength(1)
  expect(failures[0]?.blockingError?.blockingError).toContain('evaluation timed out')
  expect(getThreadGoal(thread)?.objective).toBe('finish')
  const budgets = scheduled.mock.calls.flatMap((args, i) =>
    args[1] === 25 || args[1] === 45000 ? [scheduled.mock.results[i]?.value] : [])
  expect(budgets).toHaveLength(1)
  expect(cleared).toHaveBeenCalledWith(budgets[0])
  expect(getEventListeners(context.abortController.signal, 'abort')).toHaveLength(0)
})

test('ordinary completion clears the only configured Goal timer and removes the session hook once', async () => {
  const { output } = deferredEvaluator()
  setThreadGoalHook(context, thread, 'finish')
  const scheduled = spyOn(globalThis, 'setTimeout')
  const cleared = spyOn(globalThis, 'clearTimeout')
  output.resolve('{"ok":true}')
  const { text } = await runStop()
  expect(text.match(/Goal marked complete/g)).toHaveLength(1)
  expect(getThreadGoal(thread)).toBeNull()
  expect(ensureThreadGoalHookFromTranscript(context, thread, [
    createCommandInputMessage('<local-command-stdout>Goal set: finish</local-command-stdout>'),
  ])).toBeNull()
  const timers = scheduled.mock.calls.flatMap((args, i) => args[1] === 45000 ? [scheduled.mock.results[i]?.value] : [])
  expect(timers).toHaveLength(1)
  expect(cleared).toHaveBeenCalledWith(timers[0])
  expect(getEventListeners(context.abortController.signal, 'abort')).toHaveLength(0)
})

test('a cancelled agent hook releases the child registration while the provider is still reading', async () => {
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<void>()
  spyOn(queryModule, 'query').mockImplementation(async function* (): ReturnType<typeof queryModule.query> {
    started.resolve()
    await late.promise
    return { reason: 'completed' }
  })
  const parent = context.abortController
  const pending = execAgentHook({ type: 'agent', prompt: 'fixture', model: 'fixture' },
    'Stop', 'Stop', '{}', parent.signal, context, undefined, [])
  await Promise.race([started.promise, pending])
  expect(context.getAppState().sessionHooks.size).toBe(1)
  parent.abort()
  const early = await Promise.race([pending, Bun.sleep(100).then(() => null)])
  const registered = context.getAppState().sessionHooks.size
  late.resolve()
  await pending
  expect(early?.outcome).toBe('cancelled')
  expect(registered).toBe(0)
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
})

test('HTTP hooks release the parent when a transport ignores cancellation', async () => {
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<never>()
  spyOn(axios, 'post').mockImplementation(() => {
    started.resolve()
    return late.promise
  })
  const parent = context.abortController
  const pending = execHttpHook({ type: 'http', url: 'http://127.0.0.1/fixture' }, 'Stop', '{}', parent.signal)
  await started.promise
  parent.abort()
  const early = await Promise.race([pending, Bun.sleep(100).then(() => null)])
  late.reject(new Error('late rejection'))
  await pending
  expect(early).toEqual({ ok: false, aborted: true, body: '' })
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
})

test('hard stop while asyncRewake drains a completed child prevents a late wake', async () => {
  const reading = Promise.withResolvers<void>()
  const output = Promise.withResolvers<string>()
  const cleaned = Promise.withResolvers<void>()
  const notification = spyOn(queue, 'enqueuePendingNotification').mockImplementation(() => {})
  const command = shell.createFailedCommand('fixture')
  command.result = Promise.resolve({ code: 2, stdout: '', stderr: '', interrupted: false })
  spyOn(command.taskOutput, 'getStdout').mockImplementation(() => {
    reading.resolve()
    return output.promise
  })
  spyOn(command, 'cleanup').mockImplementation(() => cleaned.resolve())
  spyOn(shell, 'wrapSpawn').mockReturnValue(command)
  addSessionHook(context.setAppState, thread, 'Stop', '', { type: 'command', command: 'cat', asyncRewake: true })
  await collect()
  await reading.promise
  context.abortController.abort()
  output.resolve('late result')
  await cleaned.promise
  expect(notification).not.toHaveBeenCalled()
})

test('parallel function hooks share the caller budget individually and detach on timeout or sync failure', async () => {
  let signal: AbortSignal | undefined
  const late = Promise.withResolvers<boolean>()
  addFunctionHook(context.setAppState, thread, 'Stop', '', (_, current) => {
    signal = current
    return late.promise
  }, 'late')
  addFunctionHook(context.setAppState, thread, 'Stop', '', () => { throw new Error('fixture failure') }, 'sync')
  const pending = collect(20)
  await Bun.sleep(80)
  const cancelled = signal?.aborted
  late.resolve(false)
  const results = await pending
  expect(cancelled).toBe(true)
  expect(results.some(item => item.blockingError)).toBe(false)
  expect(JSON.stringify(results)).toContain('fixture failure')
  if (!signal) throw new Error('The late function hook did not receive a signal')
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  expect(getEventListeners(context.abortController.signal, 'abort')).toHaveLength(0)
})

test('a command hook uses a single timeout and cleans it after a real child exits', async () => {
  addSessionHook(context.setAppState, thread, 'Stop', '', { type: 'command', command: 'echo fixture', timeout: 17 })
  const scheduled = spyOn(globalThis, 'setTimeout')
  const cleared = spyOn(globalThis, 'clearTimeout')
  const results = await collect()
  expect(JSON.stringify(results)).toContain('hook_success')
  const budgets = scheduled.mock.calls.flatMap((args, i) =>
    Number(args[1]) > 15000 && Number(args[1]) <= 17000 ? [scheduled.mock.results[i]?.value] : [])
  expect(budgets).toHaveLength(1)
  expect(cleared).toHaveBeenCalledWith(budgets[0])
  expect(getEventListeners(context.abortController.signal, 'abort')).toHaveLength(0)
})
