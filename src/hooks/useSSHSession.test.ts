import { expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { createElement, useSyncExternalStore } from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import { makeResultMessage } from '../bridge/bridgeMessaging.js'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import type { SDKSystemMessage } from '../entrypoints/sdk/coreTypes.js'
import { createStore } from '../state/store.js'
import type { Message } from '../types/message.js'
import * as shutdown from '../utils/gracefulShutdown.js'
import { withTimeout } from '../utils/sleep.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'
import { type SSHSessionHandle, useSSHSession } from './useSSHSession.js'

type Callbacks = Parameters<SSHSessionHandle['createManager']>[0]
const request = { subtype: 'can_use_tool', tool_name: 'Review', tool_use_id: 'tool', input: {} } as const

function init(model: string): SDKSystemMessage {
  return {
    type: 'system', subtype: 'init', session_id: model, uuid: crypto.randomUUID(),
    model, apiKeySource: 'none', claude_code_version: 'fixture', cwd: '/project',
    permissionMode: 'plan', tools: [], mcp_servers: [], slash_commands: [],
    output_style: 'default', skills: [], plugins: [],
  }
}

function manager() {
  return {
    connect: mock(() => {}),
    disconnect: mock(() => {}),
    respondToPermissionRequest: mock(),
    sendMessage: mock(async (_content: RemoteMessageContent) => true),
    sendInterrupt: mock(),
  }
}

function session(transport = manager()) {
  const ready = Promise.withResolvers<Callbacks>()
  const stop = mock(() => {})
  const create = mock((_callbacks: Callbacks) => transport)
  const handle: SSHSessionHandle = {
    remoteCwd: '/project', proc: { exitCode: 0, signalCode: null },
    getStderrTail: () => 'fixture stderr', proxy: { stop },
    createManager(callbacks) {
      ready.resolve(callbacks)
      return create(callbacks)
    },
  }
  return {
    handle, create, transport, stop,
    attached: () => withTimeout(ready.promise, 1500, 'SSH manager did not attach'),
  }
}

function mount(initial: SSHSessionHandle, onPrompt?: (prompt: ToolUseConfirm) => void) {
  const store = createStore(initial)
  let pending: ToolUseConfirm[] = []
  let messages: Message[] = []
  let client: ReturnType<typeof useSSHSession> | undefined
  const loading = mock()
  const props: Omit<Parameters<typeof useSSHSession>[0], 'session'> = {
    tools: [],
    setIsLoading: loading,
    setMessages(update) {
      messages = typeof update === 'function' ? update(messages) : update
    },
    setToolUseConfirmQueue(update) {
      pending = typeof update === 'function' ? update(pending) : update
      if (pending[0]) onPrompt?.(pending[0])
    },
  }
  function Client() {
    const session = useSyncExternalStore(store.subscribe, store.getState)
    client = useSSHSession({ ...props, session })
    return null
  }
  const view = renderTestTerminal(createElement(Client))
  return {
    ...view, loading,
    replace: (next: SSHSessionHandle) => store.setState(() => next),
    get pending() { return pending },
    get messages() { return messages },
    get client() {
      if (!client) throw new Error('Missing SSH client')
      return client
    },
  }
}

test.each(['createManager', 'connect', 'disconnect', 'stop'])('SSH attempts proxy cleanup once when %s throws', async stage => {
  const { handle, create, transport, stop, attached } = session()
  const failure = new Error(stage)
  const fail = () => { throw failure }
  if (stage === 'createManager') create.mockImplementationOnce(fail)
  if (stage === 'connect') transport.connect.mockImplementationOnce(fail)
  if (stage === 'disconnect') transport.disconnect.mockImplementationOnce(fail)
  if (stage === 'stop') stop.mockImplementationOnce(fail)
  const view = mount(handle)
  const peer = await attached()
  await setImmediate()
  await expect(view.unmount()).rejects.toBe(failure)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(transport.disconnect).toHaveBeenCalledTimes(stage === 'createManager' ? 0 : 1)
  peer.onPermissionRequest(request, 'late')
  expect(view.pending).toEqual([])
  expect(await view.client.sendMessage('late')).toBe(false)
  expect(transport.sendMessage).not.toHaveBeenCalled()
})

test('SSH revokes prompts on failed startup and preserves the first error through failing releases', async () => {
  const { handle, create, transport, stop, attached } = session()
  const failure = new Error('connect')
  const prompts: ToolUseConfirm[] = []
  create.mockImplementationOnce(peer => {
    transport.connect.mockImplementationOnce(() => {
      peer.onPermissionRequest(request, 'pending')
      throw failure
    })
    return transport
  })
  transport.disconnect.mockImplementationOnce(() => { throw new Error('disconnect') })
  stop.mockImplementationOnce(() => { throw new Error('stop') })
  const view = mount(handle, prompt => prompts.push(prompt))
  await attached()
  await setImmediate()
  await expect(view.unmount()).rejects.toBe(failure)
  expect(transport.disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(view.pending).toEqual([])
  expect(prompts).toHaveLength(1)
  prompts[0].onAllow({}, [])
  expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
})

test('SSH retires old callbacks, sends and approvals even when a replacement reuses its manager', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const original = session()
  const { transport } = original
  const next = session(transport)
  const delivery = Promise.withResolvers<boolean>()
  transport.sendMessage.mockReturnValueOnce(delivery.promise)
  await using view = mount(original.handle)
  const first = await original.attached()
  first.onConnected?.()
  first.onMessage(init('first'))
  const sending = view.client.sendMessage('old')
  first.onPermissionRequest(request, 'same')
  const [old] = view.pending
  view.replace(next.handle)
  const second = await next.attached()
  expect(original.stop).toHaveBeenCalledTimes(1)
  expect(view.pending).toEqual([])
  second.onPermissionRequest(request, 'same')
  const [current] = view.pending
  view.loading.mockClear()
  first.onPermissionCancelled?.('same', 'tool')
  first.onPermissionRequest(request, 'late')
  old.onAllow({}, [])
  first.onMessage(init('stale'))
  first.onMessage(makeResultMessage('first'))
  first.onReconnecting(1, 3)
  first.onDisconnected?.()
  first.onConnected?.()
  delivery.resolve(false)
  expect(await sending).toBe(false)
  expect(view.pending).toEqual([current])
  expect(view.loading).not.toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
  expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
  second.onMessage(init('second'))
  second.onMessage(init('duplicate'))
  expect(view.messages).toMatchObject([
    { content: 'Remote session initialized (model: first)' },
    { content: 'Remote session initialized (model: second)' },
  ])
  current.onReject('denied')
  expect(transport.respondToPermissionRequest.mock.calls).toEqual([['same', { behavior: 'deny', message: 'denied' }]])
  second.onDisconnected?.()
  expect(exit.mock.calls).toEqual([[1, 'other', {
    finalMessage: 'SSH session failed before connecting.\nRemote stderr (exit 0):\nfixture stderr',
  }]])
})

test('retained SSH controls cannot send to, interrupt or disconnect a replacement', async () => {
  const first = session()
  const next = session()
  await using view = mount(first.handle)
  await first.attached()
  const old = view.client
  view.replace(next.handle)
  const peer = await next.attached()
  peer.onConnected?.()
  expect(await old.sendMessage('obsolete')).toBe(false)
  old.cancelRequest()
  old.disconnect()
  expect(next.transport.sendMessage).not.toHaveBeenCalled()
  expect(next.transport.sendInterrupt).not.toHaveBeenCalled()
  expect(next.transport.disconnect).not.toHaveBeenCalled()
  expect(view.loading).not.toHaveBeenCalled()
  expect(await view.client.sendMessage('current')).toBe(true)
  peer.onMessage(makeResultMessage('current'))
  expect(view.loading.mock.calls).toEqual([[true], [false]])
  expect(await view.client.sendMessage('interruptible')).toBe(true)
  view.client.cancelRequest()
  expect(next.transport.sendInterrupt).toHaveBeenCalledTimes(1)
  expect(view.loading.mock.calls).toEqual([[true], [false], [true], [false]])
})

test('reattaching the same handle does not reactivate its original controls', async () => {
  const first = session()
  const next = session()
  await using view = mount(first.handle)
  await first.attached()
  const previous = view.client
  view.replace(next.handle)
  await next.attached()
  const reattached = Promise.withResolvers<void>()
  first.transport.connect.mockImplementationOnce(() => reattached.resolve())
  view.replace(first.handle)
  await withTimeout(reattached.promise, 1500, 'SSH manager did not reattach')
  expect(await previous.sendMessage('old')).toBe(false)
  previous.cancelRequest()
  previous.disconnect()
  expect(first.transport.sendInterrupt).not.toHaveBeenCalled()
  expect(first.transport.disconnect).toHaveBeenCalledTimes(1)
  expect(await view.client.sendMessage('new')).toBe(true)
  expect(first.transport.sendMessage.mock.calls).toEqual([['new']])
})

test('SSH rejects approvals from the reconnect gap and accepts a fresh request after connection', async () => {
  const { handle, attached, transport } = session()
  await using view = mount(handle)
  const peer = await attached()
  peer.onConnected?.()
  const delayed = Promise.withResolvers<boolean>()
  transport.sendMessage.mockReturnValueOnce(delayed.promise)
  const sent = view.client.sendMessage('old turn')
  peer.onPermissionRequest(request, 'same')
  const [stale] = view.pending
  peer.onReconnecting(1, 2)
  expect(view.pending).toEqual([])
  expect(view.messages).toMatchObject([{ level: 'warning' }])
  peer.onPermissionRequest(request, 'during-gap')
  expect(view.pending).toEqual([])
  peer.onConnected?.()
  peer.onPermissionRequest(request, 'same')
  stale.onAllow({}, [])
  expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
  view.pending[0].onAllow({ reviewed: true }, [])
  expect(transport.respondToPermissionRequest.mock.calls).toEqual([
    ['same', { behavior: 'allow', updatedInput: { reviewed: true } }],
  ])
  delayed.resolve(false)
  expect(await sent).toBe(false)
  expect(view.loading).toHaveBeenLastCalledWith(true)
})

test('a failed explicit disconnect revokes approval before teardown and releases the proxy once', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const { handle, transport, attached, stop } = session()
  const failure = new Error('disconnect')
  {
    await using view = mount(handle)
    const peer = await attached()
    peer.onPermissionRequest(request, 'pending')
    const [stale] = view.pending
    transport.disconnect.mockImplementationOnce(() => {
      stale.onAllow({}, [])
      peer.onDisconnected?.()
      throw failure
    })
    expect(() => view.client.disconnect()).toThrow(failure)
    expect(view.pending).toEqual([])
    expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledTimes(1)
    view.client.disconnect()
  }
  expect(transport.disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})

test('explicit disconnect keeps the normal proxy lifetime and ignores synchronous teardown events', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const { handle, transport, attached, stop } = session()
  {
    await using view = mount(handle)
    const peer = await attached()
    peer.onConnected?.()
    peer.onPermissionRequest(request, 'pending')
    const [approval] = view.pending
    transport.disconnect.mockImplementationOnce(() => {
      peer.onDisconnected?.()
      peer.onMessage(init('late'))
      peer.onPermissionRequest(request, 'late')
      approval.onAllow({}, [])
    })
    view.client.disconnect()
    view.client.disconnect()
    expect(await view.client.sendMessage('late')).toBe(false)
    expect(view.pending).toEqual([])
    expect(view.messages).toEqual([])
    expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  }
  expect(transport.disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})

test('a handle can report its existing connection and initial message during manager creation', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const { handle, create, transport, attached } = session()
  create.mockImplementationOnce(peer => {
    peer.onConnected?.()
    peer.onMessage(init('early'))
    return transport
  })
  await using view = mount(handle)
  const peer = await attached()
  peer.onMessage(init('repeated'))
  expect(view.messages).toMatchObject([{ content: 'Remote session initialized (model: early)' }])
  peer.onDisconnected?.()
  expect(exit.mock.calls).toEqual([[1, 'other', { finalMessage: 'Remote session ended.' }]])
})

test('a session that already ended during manager creation cannot be connected again', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const { handle, create, transport, attached, stop } = session()
  create.mockImplementationOnce(peer => {
    peer.onDisconnected?.()
    return transport
  })
  {
    await using view = mount(handle)
    await attached()
    expect(await view.client.sendMessage('late')).toBe(false)
  }
  expect(transport.connect).not.toHaveBeenCalled()
  expect(exit).toHaveBeenCalledTimes(1)
  expect(transport.disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})

test('a final SSH disconnect revokes approval and ignores duplicate or late notifications', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const { handle, transport, attached, stop } = session()
  {
    await using view = mount(handle)
    const peer = await attached()
    peer.onConnected?.()
    peer.onPermissionRequest(request, 'pending')
    const [old] = view.pending
    peer.onDisconnected?.()
    expect(view.pending).toEqual([])
    view.loading.mockClear()
    old.onAllow({}, [])
    peer.onMessage(init('late'))
    peer.onReconnecting(1, 2)
    peer.onConnected?.()
    peer.onDisconnected?.()
    expect(exit.mock.calls).toEqual([[1, 'other', { finalMessage: 'Remote session ended.' }]])
    expect(transport.respondToPermissionRequest).not.toHaveBeenCalled()
    expect(view.messages).toEqual([])
    expect(view.loading).not.toHaveBeenCalled()
    expect(await view.client.sendMessage('late')).toBe(false)
    view.client.disconnect()
    expect(transport.disconnect).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
  }
  expect(transport.disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})
