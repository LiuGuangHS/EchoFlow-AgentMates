import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { createElement, type Dispatch, type SetStateAction } from 'react'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { makeResultMessage } from '../../bridge/bridgeMessaging.js'
import type { ToolUseConfirm } from '../../components/permissions/PermissionRequest.js'
import { StdoutMessageSchema } from '../../entrypoints/sdk/controlSchemas.js'
import {
  SDKAssistantMessageSchema,
  SDKMessageSchema,
  SDKResultMessageSchema,
} from '../../entrypoints/sdk/coreSchemas.js'
import { createPermissionQueueOps } from '../../hooks/toolPermission/PermissionContext.js'
import { useDirectConnect } from '../../hooks/useDirectConnect.js'
import type { Message } from '../../types/message.js'
import * as shutdown from '../../utils/gracefulShutdown.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { buildSystemInitMessage } from '../../utils/messages/systemInit.js'
import { DirectConnectSessionManager } from '../directConnectManager.js'

const identity = { uuid: crypto.randomUUID(), session_id: 'session' }
const classifierEnabled = feature('TRANSCRIPT_CLASSIFIER') ? true : false
const config = {
  serverUrl: 'http://127.0.0.1',
  wsUrl: 'ws://127.0.0.1',
  sessionId: identity.session_id,
  authToken: 'fixture',
}

test('DirectConnect routes legacy requests and forwards only valid SDK frames', () => {
  const status = { ...identity, type: 'system', subtype: 'status', status: null, extension: 'kept' }
  const prompt = { type: 'user', message: { role: 'user', content: 'Before parent IDs' } }
  const request = { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool', input: {} }
  const frames = [
    { type: 'control_request', requestId: 'legacy', request },
    { type: 'control_request', request_id: 'broken', request: { ...request, tool_name: 123 } },
    { type: 'control_request', request_id: 'future', request: { subtype: 'future_command' } },
    { type: 'system', subtype: 'input_turn_start', message_uuids: [], ...identity },
    { ...status, status: 'unexpected' },
    { ...identity, type: 'assistant', message: null, parent_tool_use_id: null },
    prompt,
    status,
  ]
  const { received, sent } = deliver(frames)
  expect(received).toEqual([
    { permission: request, id: 'legacy' },
    { ...prompt, parent_tool_use_id: null },
    status,
  ])
  expect(sent.map(message => JSON.parse(message))).toMatchObject([
    { response: { request_id: 'broken', subtype: 'error' } },
    { response: { request_id: 'future', subtype: 'error' } },
  ])
})

function cliInitFrame() {
  const previousSimple = process.env.CLAUDE_CODE_SIMPLE
  const previousKey = process.env.ANTHROPIC_API_KEY
  try {
    process.env.CLAUDE_CODE_SIMPLE = '1'
    process.env.ANTHROPIC_API_KEY = 'fixture'
    const init = buildSystemInitMessage({
      tools: [], mcpClients: [], commands: [], agents: [], skills: [], plugins: [],
      model: 'fixture-model', permissionMode: 'plan', fastMode: false,
    })
    if (init.type !== 'system' || init.subtype !== 'init') throw Error('Missing CLI initialization')
    return init
  } finally {
    if (previousSimple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
    else process.env.CLAUDE_CODE_SIMPLE = previousSimple
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousKey
  }
}

test('DirectConnect recognizes the CLI init frame and historical API key source names', () => {
  const init = cliInitFrame()
  expect(init).toMatchObject({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' })
  const sources = ['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'none', 'user', 'oauth']
  const frames = sources.map(apiKeySource => ({ ...init, apiKeySource }))
  expect(deliver(frames).received).toMatchObject(sources.map(apiKeySource => ({ apiKeySource })))
  for (const frame of frames) expect(StdoutMessageSchema().safeParse(frame).success).toBe(true)
})

test('DirectConnect preserves classifier init and status frames only when the CLI supports them', () => {
  const init = { ...cliInitFrame(), betas: [], permissionMode: 'auto', extension: 'kept' }
  const status = { ...identity, type: 'system', subtype: 'status', status: null, permissionMode: 'auto' }
  const compacting = {
    ...status, uuid: crypto.randomUUID(), status: 'compacting', compact_progress: { output_chars: 12 },
  }
  const frames = [init, status, compacting]
  for (const frame of frames) {
    expect(SDKMessageSchema().safeParse(frame).success).toBe(false)
    expect(StdoutMessageSchema().safeParse(frame).success).toBe(classifierEnabled)
  }
  const { received } = deliver([
    { ...init, permissionMode: 'bubble' },
    { ...status, permissionMode: 'bubble' },
    { ...init, model: 42 },
    { ...status, status: 'unexpected' },
    { ...compacting, compact_progress: { output_chars: 'bad' } },
    { ...identity, type: 'system', subtype: 'input_turn_start', message_uuids: [], permissionMode: 'auto' },
    ...frames,
  ])
  expect(received).toStrictEqual(classifierEnabled ? frames : [])
})

const displayModes = classifierEnabled ? ['plan', 'auto'] : ['plan']
test.each(displayModes)('DirectConnect shows init once and finishes the %s turn with empty usage', async permissionMode => {
  const init = { ...cliInitFrame(), session_id: config.sessionId, permissionMode }
  const status = { ...identity, type: 'system', subtype: 'status', permissionMode }
  const loading: boolean[] = []
  let messages: Message[] = []
  let session: ReturnType<typeof useDirectConnect> | undefined
  function Session() {
    session = useDirectConnect({
      config,
      tools: [],
      setIsLoading: value => loading.push(value),
      setMessages: update => { messages = typeof update === 'function' ? update(messages) : update },
      setToolUseConfirmQueue: () => { throw Error('Unexpected permission request') },
    })
    return null
  }

  using socket = installSocket()
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  await using app = renderTestTerminal(createElement(Session))
  await setImmediate()
  if (!session) throw Error('DirectConnect did not mount')
  socket.open()
  expect(await session.sendMessage('hello')).toBe(true)
  expect(socket.sent).toHaveLength(1)
  expect(loading).toEqual([true])
  socket.receive([
    init,
    { ...init, uuid: crypto.randomUUID() },
    { ...status, status: null, uuid: crypto.randomUUID() },
    { ...status, status: 'compacting' },
    { type: 'result', subtype: 'success', result: 'invalid', usage: { output_tokens: 'bad' } },
  ])
  expect(messages).toHaveLength(2)
  expect(messages).toMatchObject([
    { uuid: init.uuid, content: 'Remote session initialized (model: fixture-model)' },
    { uuid: status.uuid, content: 'Compacting conversation…' },
  ])
  expect(loading).toEqual([true])
  socket.receive([{ type: 'result', subtype: 'success', result: 'done', usage: {} }])
  expect(loading).toEqual([true, false])
})

test('DirectConnect binds approval, cancellation and disconnect to the owning request', async () => {
  using socket = installSocket()
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  let pending: ToolUseConfirm[] = []
  let session: ReturnType<typeof useDirectConnect> | undefined
  const loading: boolean[] = []
  const setQueue: Dispatch<SetStateAction<ToolUseConfirm[]>> = update => {
    pending = typeof update === 'function' ? update(pending) : update
  }
  function Session() {
    session = useDirectConnect({
      config,
      tools: [],
      setIsLoading: value => loading.push(value),
      setMessages: () => { throw new Error('Unexpected message') },
      setToolUseConfirmQueue: setQueue,
    })
    return null
  }
  function request(id: string, version: number) {
    return {
      type: 'control_request', request_id: id,
      request: { subtype: 'can_use_tool', tool_name: 'RemoteTool', tool_use_id: 'shared', input: { version } },
    }
  }
  await using app = renderTestTerminal(createElement(Session))
  await setImmediate()
  if (!session) throw new Error('DirectConnect did not mount')
  expect(await session.sendMessage('before opening')).toBe(false)
  expect(loading).toEqual([])
  expect(socket.sent).toEqual([])
  socket.open()
  socket.receive([request('first', 1), request('second', 2)])
  const [outdated, second] = pending
  const local = createPermissionQueueOps(setQueue)
  const owner = createAssistantMessage({ content: 'Local tool use' })
  local.update('shared', owner, { classifierAutoApproved: true })
  expect(pending[0].classifierAutoApproved).toBeUndefined()
  local.remove('shared', owner)
  expect(pending).toEqual([outdated, second])
  socket.receive([request('first', 3)])
  expect(pending.map(item => item.input)).toEqual([{ version: 3 }, { version: 2 }])
  outdated.onAllow(outdated.input, [])
  expect(socket.sent).toEqual([])
  socket.receive([{ type: 'control_cancel_request', request_id: 'second', uuid: false }])
  expect(pending).toHaveLength(2)
  socket.receive([{ type: 'control_cancel_request', requestId: 'second' }])
  expect(pending).toHaveLength(1)
  expect(loading.at(-1)).toBe(false)
  second.onReject()
  const [current] = pending
  current.onAllow(current.input, [])
  current.onAbort()
  expect(pending).toEqual([])
  expect(loading.at(-1)).toBe(true)
  expect(socket.sent.map(message => JSON.parse(message))).toEqual([{
    type: 'control_response',
    response: {
      subtype: 'success', request_id: 'first',
      response: { behavior: 'allow', updatedInput: { version: 3 } },
    },
  }])
  socket.receive([request('third', 4)])
  const [last] = pending
  session.disconnect()
  last.onAbort()
  socket.receive([request('late', 5)])
  expect(socket.sent).toHaveLength(1)
  expect(pending).toEqual([])
  expect(exit).not.toHaveBeenCalled()
})

test('DirectConnect keeps older assistant blocks and extensions while discarding broken text', () => {
  const content = [
    { type: 'text', text: 'Old reply' },
    { type: 'provider_context', hint: 'preserved' },
    { type: 'image', provider_asset: 'generated-1' },
    { type: 'tool_use', id: 'tool', name: 'Read', input: { file_path: 'example' } },
  ]
  const assistant = {
    ...identity, type: 'assistant', requestId: 'provider-trace', message: { role: 'assistant', content },
  }
  const frames = [
    { ...assistant, message: { role: 'user', content } },
    { ...assistant, message: { role: 'assistant', content: [{ type: 'text', text: 42 }] } },
    assistant,
    { ...assistant, parent_tool_use_id: 'parent' },
  ]
  expect(deliver(frames).received).toStrictEqual([
    { ...assistant, parent_tool_use_id: null },
    { ...assistant, parent_tool_use_id: 'parent' },
  ])
})

test('DirectConnect gives unnumbered CLI replies a local display identity', () => {
  const reply = {
    type: 'assistant',
    session_id: 'session',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] },
  }
  const { received } = deliver([reply, { ...reply, uuid: 2 }])
  expect(received).toMatchObject([reply])
  expect(SDKAssistantMessageSchema().parse(received[0]).uuid).toBeString()
})

test('DirectConnect delivers older success and error results with a nullable stop reason', () => {
  const complete = makeResultMessage('session')
  const { stop_reason, ...old } = complete
  expect(stop_reason).toBeNull()
  const success = {
    ...old, result: 'done', provider_extension: 'kept',
    usage: {
      ...old.usage,
      server_tool_use: { ...old.usage.server_tool_use, future_requests: 3 },
      cache_creation: { ...old.usage.cache_creation, future_tokens: 4 },
    },
  }
  const { result: _successText, ...common } = success
  const failure = { ...common, subtype: 'error_max_turns', is_error: true, errors: ['Turn limit'] }
  const { received } = deliver([
    { ...success, result: 1 },
    { ...failure, errors: [42] },
    success,
    failure,
    complete,
  ])
  expect(received).toStrictEqual([
    { ...success, stop_reason: null },
    { ...failure, stop_reason: null },
    complete,
  ])
})

test('DirectConnect completes results with absent or empty usage and rejects invalid counters', () => {
  const success = { type: 'result', subtype: 'success', result: 'leader done' }
  const failure = { type: 'result', subtype: 'error', is_error: true, result: 'Worker exited' }
  const { received } = deliver([
    success,
    { ...success, usage: {} },
    { ...failure, usage: {} },
    { ...success, usage: null },
    { ...success, usage: { input_tokens: 3 } },
    { ...success, usage: { output_tokens: 'bad' } },
    { ...failure, usage: { input_tokens: 'bad' } },
  ])
  const usage = { input_tokens: 0, output_tokens: 0 }
  expect(received).toHaveLength(3)
  expect(received).toMatchObject([
    { ...success, is_error: false, usage },
    { ...success, is_error: false, usage },
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Worker exited'], usage },
  ])
  for (const frame of received) expect(SDKResultMessageSchema().parse(frame).session_id).toBe('session')
})

test('DirectConnect completes short CLI results while retaining usage, errors and extension fields', () => {
  const success = {
    type: 'result', subtype: 'success', is_error: false, result: 'done',
    usage: { input_tokens: 3, output_tokens: 2, extra: 'kept' },
    session_id: 'session',
  }
  const failure = {
    ...identity, type: 'result', subtype: 'error', is_error: true,
    result: 'Worker exited', usage: { input_tokens: 0, output_tokens: 0 },
  }
  const model = {
    inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 1,
    cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.1, provider_metric: 2,
  }
  const { received } = deliver([
    { type: 'result' },
    { type: 'result', subtype: 'success' },
    { ...success, usage: { input_tokens: 'bad', output_tokens: 1 } },
    { ...success, usage: { ...success.usage, server_tool_use: { web_search_requests: 'bad' } } },
    { ...success, usage: { ...success.usage, cache_creation: { ephemeral_1h_input_tokens: 'bad' } } },
    { ...failure, errors: [42] },
    success,
    failure,
    { ...failure, errors: ['Detailed failure'] },
    { ...success, modelUsage: { legacy: model } },
    { ...success, usage: { output_tokens: 7, speed: 'fast' } },
  ])
  expect(received).toMatchObject([
    {
      ...success,
      stop_reason: null,
      usage: { ...success.usage, server_tool_use: { web_search_requests: 0 } },
    },
    { ...identity, subtype: 'error_during_execution', is_error: true, errors: ['Worker exited'] },
    { subtype: 'error_during_execution', result: 'Worker exited', errors: ['Detailed failure'] },
    { modelUsage: { legacy: { ...model, contextWindow: 0, maxOutputTokens: 0 } } },
    { usage: { input_tokens: 0, output_tokens: 7, speed: 'fast' } },
  ])
  for (const message of received) {
    const parsed = SDKResultMessageSchema().parse(message)
    expect(parsed.type).toBe('result')
    expect(parsed.uuid).toBeString()
  }
})

function installSocket() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  if (!original) throw Error('Missing WebSocket')
  const sockets: FixtureSocket[] = []
  const sent: string[] = []
  class FixtureSocket extends EventTarget {
    static OPEN = 1
    readyState = 0
    constructor() {
      super()
      sockets.push(this)
    }
    send(message: string) {
      sent.push(message)
    }
    close() {
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: FixtureSocket })
  return {
    sent,
    open() {
      sockets[0].readyState = FixtureSocket.OPEN
      sockets[0].dispatchEvent(new Event('open'))
    },
    receive(frames: unknown[]) {
      sockets[0].dispatchEvent(new MessageEvent('message', {
        data: frames.map(frame => JSON.stringify(frame)).join('\n'),
      }))
    },
    [Symbol.dispose]() {
      Object.defineProperty(globalThis, 'WebSocket', original)
    },
  }
}

function deliver(frames: unknown[]) {
  using socket = installSocket()
  const received: unknown[] = []
  const manager = new DirectConnectSessionManager(config, {
    onMessage: frame => received.push(frame),
    onPermissionRequest: (permission, id) => received.push({ permission, id }),
  })
  try {
    manager.connect()
    socket.open()
    socket.receive(frames)
    return { received, sent: socket.sent }
  } finally {
    manager.disconnect()
  }
}
