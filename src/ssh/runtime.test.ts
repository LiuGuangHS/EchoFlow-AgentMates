import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { createElement } from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import { getSessionBypassPermissionsMode } from '../bootstrap/state.js'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { type SSHSessionHandle, useSSHSession } from '../hooks/useSSHSession.js'
import * as shutdown from '../utils/gracefulShutdown.js'
import { withTimeout } from '../utils/sleep.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'
import type { SSHOptions } from './runtime.js'

type SSHFactories = NonNullable<typeof import('./runtime.js').sshRuntime>

const originalFactories = { ...await import('./createSSHSession.js') }
const originalManagers = { ...await import('./SSHSessionManager.js') }
const managers = { SSHSessionManager: class {} }

// Both optional namespaces are bound once when the CLI imports the runtime.
function install(factories: object, manager: object) {
  delete require.cache[require.resolve('./runtime.js')]
  delete require.cache[require.resolve('./createSSHSession.js')]
  delete require.cache[require.resolve('./SSHSessionManager.js')]
  mock.module('./createSSHSession.js', () => factories)
  mock.module('./SSHSessionManager.js', () => manager)
}

afterEach(() => install(originalFactories, originalManagers))

async function loadSSH(factories: object, manager: object = managers) {
  install(factories, manager)
  return (await import('./runtime.js')).sshRuntime
}

test('SSH rejects generated or marked factories and missing or invalid managers before opening a session', async () => {
  expect((await import('./runtime.js')).sshRuntime).toBeNull()
  const create = mock()
  const factories = { createLocalSSHSession: create, createSSHSession: create }
  expect(await loadSSH({ ...factories, __stubMissing: true })).toBeNull()
  expect(await loadSSH(factories, { ...managers, __stubMissing: true })).toBeNull()
  expect(await loadSSH(factories, {})).toBeNull()
  expect(await loadSSH(factories, { SSHSessionManager: true })).toBeNull()
  expect(create).not.toHaveBeenCalled()
})

const local: SSHOptions = { cwd: '/fixture', permissionMode: 'plan', dangerouslySkipPermissions: false }
const remote = {
  ...local, host: 'fixture', localVersion: 'offline', dangerouslySkipPermissions: true,
  extraCliArgs: ['--continue', '--model', 'fixture-model'],
}

test('an unavailable or failed SSH factory never selects the other execution mode', async () => {
  const failure = new Error('Fixture connection failed')
  const createLocalSSHSession = mock(() => { throw failure })
  const createSSHSession = mock(async () => { throw failure })
  expect((await loadSSH({ createLocalSSHSession }))?.createSSHSession).toBeUndefined()
  expect((await loadSSH({ createSSHSession }))?.createLocalSSHSession).toBeUndefined()
  const runtime = await loadSSH({ createLocalSSHSession, createSSHSession })
  if (!runtime) throw new Error('Expected SSH factories')
  await expect(runtime.createSSHSession(remote, {})).rejects.toBe(failure)
  expect(createLocalSSHSession).not.toHaveBeenCalled()
  expect(() => runtime.createLocalSSHSession(local)).toThrow(failure)
  expect(createSSHSession).toHaveBeenCalledTimes(1)
  expect(createLocalSSHSession).toHaveBeenCalledTimes(1)
})

type Callbacks = Parameters<SSHSessionHandle['createManager']>[0]

function sessionFixture(exitCode: number | null = null) {
  const ready = Promise.withResolvers<Callbacks>()
  const stop = mock()
  const disconnect = mock()
  const send = mock(async (_content: RemoteMessageContent) => true)
  const interrupt = mock()
  const respond = mock()
  const handle: SSHSessionHandle = {
    remoteCwd: '/fixture/session',
    proc: { exitCode, signalCode: null },
    proxy: { stop },
    getStderrTail: () => 'fixture stderr',
    createManager(callbacks) {
      return {
        connect: () => ready.resolve(callbacks),
        disconnect, sendMessage: send, sendInterrupt: interrupt, respondToPermissionRequest: respond,
      }
    },
  }
  return { handle, ready, stop, disconnect, send, interrupt, respond }
}

function mount(session: SSHSessionHandle) {
  const loading = mock()
  let pending: ToolUseConfirm[] = []
  let client: ReturnType<typeof useSSHSession> | undefined
  function Client() {
    client = useSSHSession({
      session, tools: [], setMessages: mock(), setIsLoading: loading,
      setToolUseConfirmQueue: update => {
        pending = typeof update === 'function' ? update(pending) : update
      },
    })
    return null
  }
  const terminal = renderTestTerminal(createElement(Client))
  return {
    loading,
    get pending() { return pending },
    get client() {
      if (!client) throw new Error('SSH session did not mount')
      return client
    },
    [Symbol.asyncDispose]: terminal.unmount,
  }
}

test('the remote handle owns sends, interrupts and approvals until the REPL releases it', async () => {
  const fixture = sessionFixture()
  const createSSHSession = mock<SSHFactories['createSSHSession']>(async () => fixture.handle)
  const runtime = await loadSSH({ createSSHSession })
  if (!runtime) throw new Error('Expected a remote SSH factory')
  const bypass = getSessionBypassPermissionsMode()
  const progress = { onProgress: mock() }
  const session = await runtime.createSSHSession(remote, progress)
  expect(createSSHSession.mock.calls).toEqual([[remote, progress]])
  expect(session).toBe(fixture.handle)
  expect(getSessionBypassPermissionsMode()).toBe(bypass)
  const request = { subtype: 'can_use_tool', tool_name: 'Review', tool_use_id: 'tool', input: {} } as const
  let late: ToolUseConfirm
  {
    await using view = mount(session)
    const peer = await withTimeout(fixture.ready.promise, 1500, 'SSH manager did not connect')
    peer.onConnected?.()
    expect(view.client.isRemoteMode).toBe(true)
    expect(await view.client.sendMessage('review')).toBe(true)
    expect(fixture.send.mock.calls).toEqual([['review']])
    view.client.cancelRequest()
    expect(fixture.interrupt).toHaveBeenCalledTimes(1)
    peer.onPermissionRequest(request, 'first')
    const [cancelled] = view.pending
    peer.onPermissionCancelled?.('first', request.tool_use_id)
    cancelled.onAllow({}, [])
    expect(fixture.respond).not.toHaveBeenCalled()
    peer.onPermissionRequest(request, 'next')
    expect(view.pending).toMatchObject([{ origin: 'remote', requestId: 'next' }])
    view.pending[0].onAllow({ approved: true }, [])
    expect(fixture.respond.mock.calls).toEqual([['next', { behavior: 'allow', updatedInput: { approved: true } }]])
    peer.onPermissionRequest(request, 'pending')
    late = view.pending[0]
    expect(fixture.stop).not.toHaveBeenCalled()
  }
  late.onReject('too late')
  expect(fixture.respond).toHaveBeenCalledTimes(1)
  expect(fixture.disconnect).toHaveBeenCalledTimes(1)
  expect(fixture.stop).toHaveBeenCalledTimes(1)
})

test('a local proxy failure before connection reports stderr and releases the owned handle once', async () => {
  using exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const fixture = sessionFixture(255)
  const createLocalSSHSession = mock<SSHFactories['createLocalSSHSession']>(() => fixture.handle)
  const runtime = await loadSSH({ createLocalSSHSession })
  if (!runtime) throw new Error('Expected a local SSH factory')
  const session = runtime.createLocalSSHSession(local)
  expect(createLocalSSHSession.mock.calls).toEqual([[local]])
  expect(session).toBe(fixture.handle)
  {
    await using view = mount(session)
    const peer = await withTimeout(fixture.ready.promise, 1500, 'Local proxy did not attach')
    peer.onDisconnected?.()
    expect(exit.mock.calls).toEqual([[1, 'other', {
      finalMessage: 'SSH session failed before connecting.\nRemote stderr (exit 255):\nfixture stderr',
    }]])
    expect(view.loading).toHaveBeenLastCalledWith(false)
    view.client.disconnect()
    peer.onDisconnected?.()
    expect(await view.client.sendMessage('late')).toBe(false)
    expect(fixture.send).not.toHaveBeenCalled()
    expect(exit).toHaveBeenCalledTimes(1)
  }
  expect(fixture.disconnect).toHaveBeenCalledTimes(1)
  expect(fixture.stop).toHaveBeenCalledTimes(1)
})
