import { afterEach, expect, mock, test } from 'bun:test'
import { resolve } from 'node:path'

const original = { ...await import('./udsMessaging.js') }

function install(source: object) {
  // Bun otherwise retains exports from the previous backend, including the
  // generated module's __stubMissing marker.
  delete require.cache[require.resolve('./udsMessaging.js')]
  mock.module('./udsMessaging.js', () => source)
}

afterEach(() => {
  delete require.cache[require.resolve('./peerInbox.js')]
  install(original)
})

function inbox() {
  let socket: string | undefined
  return {
    getDefaultUdsSocketPath: mock(() => 'auto.sock'),
    startUdsMessaging: mock(async (path: string, _options: { isExplicit: boolean }) => {
      socket = path
    }),
    getUdsMessagingSocketPath: mock(() => socket),
    setOnEnqueue: mock<(callback: () => void) => void>(),
  }
}

test('a failed inbox import is optional only for automatic startup', async () => {
  delete require.cache[require.resolve('./udsMessaging.js')]
  mock.module('./udsMessaging.js', async () => { throw new Error('missing optional module') })
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  expect(peer.getPeerInboxPath()).toBeUndefined()
  await expect(peer.startPeerInbox('local.sock')).rejects.toThrow('unavailable in this build')
})

test.each([
  { name: 'placeholder', missing: { __stubMissing: true } },
  { name: 'no start', missing: { startUdsMessaging: undefined } },
  { name: 'no getter', missing: { getUdsMessagingSocketPath: undefined } },
  { name: 'no listener', missing: { setOnEnqueue: false } },
])('$name cannot authorize replay or listen, even with a path already present', async ({ missing }) => {
  const sdk = inbox()
  sdk.getUdsMessagingSocketPath.mockReturnValue('parent.sock')
  install({ ...sdk, ...missing })
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  expect(peer.getPeerInboxPath()).toBeUndefined()
  peer.onPeerEnqueue(mock())
  await expect(peer.startPeerInbox('parent.sock')).rejects.toThrow('unavailable in this build')
  expect(() => peer.getPeerInboxPath('parent.sock')).toThrow(peer.PeerInboxError)
  expect(sdk.startUdsMessaging).not.toHaveBeenCalled()
  expect(sdk.setOnEnqueue).not.toHaveBeenCalled()
})

test('an explicit-only inbox accepts a resolved address but only the original request owns replay', async () => {
  const sdk = inbox()
  install({ ...sdk, getDefaultUdsSocketPath: undefined })
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  await expect(peer.startPeerInbox('  ')).rejects.toThrow(peer.PeerInboxError)
  expect(sdk.startUdsMessaging).not.toHaveBeenCalled()
  sdk.getUdsMessagingSocketPath.mockReturnValue(resolve('local.sock'))
  await peer.startPeerInbox('./local.sock')
  expect(sdk.startUdsMessaging).toHaveBeenCalledWith('./local.sock', { isExplicit: true })
  expect(peer.getPeerInboxPath('./local.sock')).toBe(resolve('local.sock'))
  expect(() => peer.getPeerInboxPath('local.sock')).toThrow('did not bind')
  expect(sdk.getDefaultUdsSocketPath).not.toHaveBeenCalled()
})

test.each(['missing', 'foreign', 'unreadable'])('rejects a socket that is %s after startup', async state => {
  const sdk = inbox()
  install(sdk)
  if (state === 'unreadable') sdk.getUdsMessagingSocketPath.mockImplementation(() => { throw new Error('closed') })
  else sdk.getUdsMessagingSocketPath.mockReturnValue(state === 'foreign' ? 'parent.sock' : undefined)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  expect(peer.getPeerInboxPath()).toBeUndefined()
  await expect(peer.startPeerInbox('local.sock')).rejects.toThrow('could not bind')
  expect(() => peer.getPeerInboxPath('local.sock')).toThrow(peer.PeerInboxError)
  peer.onPeerEnqueue(mock())
  expect(sdk.setOnEnqueue).not.toHaveBeenCalled()
})

test('an auto-bound inbox wakes once after registration and stops when the SDK closes it', async () => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  expect(sdk.startUdsMessaging).toHaveBeenCalledWith('auto.sock', { isExplicit: false })
  expect(peer.getPeerInboxPath()).toBe('auto.sock')
  expect(() => peer.getPeerInboxPath('auto.sock')).toThrow('did not bind')

  const wake = mock()
  sdk.setOnEnqueue.mockImplementationOnce(notify => notify())
  peer.onPeerEnqueue(wake)
  expect(wake).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(1)

  const [notify] = sdk.setOnEnqueue.mock.calls[0]!
  notify()
  sdk.getUdsMessagingSocketPath.mockReturnValue(undefined)
  await Promise.resolve()
  sdk.getUdsMessagingSocketPath.mockReturnValue('auto.sock')
  expect(peer.getPeerInboxPath()).toBeUndefined()
  peer.onPeerEnqueue(wake)
  notify()
  await Promise.resolve()
  expect(sdk.setOnEnqueue).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenCalledTimes(1)
})

test('a stopped explicit socket stays lost until this process binds it again', async () => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox('local.sock')
  const wake = mock()
  peer.onPeerEnqueue(wake)
  const [oldNotify] = sdk.setOnEnqueue.mock.calls[0]!
  sdk.getUdsMessagingSocketPath.mockImplementationOnce(() => { throw new Error('stopped') })
  expect(() => peer.getPeerInboxPath()).toThrow('lost the requested socket')
  expect(() => peer.getPeerInboxPath('local.sock')).toThrow(peer.PeerInboxError)
  oldNotify()
  await peer.startPeerInbox('local.sock')
  peer.onPeerEnqueue(wake)
  oldNotify()
  sdk.setOnEnqueue.mock.calls[1]![0]()
  await Promise.resolve()
  expect(wake).toHaveBeenCalledTimes(1)
  expect(peer.getPeerInboxPath('local.sock')).toBe('local.sock')
})

test.each([
  { mode: 'automatic', path: undefined },
  { mode: 'explicit', path: 'explicit.sock' },
])('a failed $mode listener cannot flush a queued wakeup', async ({ path }) => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox(path)
  const wake = mock()
  sdk.setOnEnqueue.mockImplementationOnce(notify => {
    notify()
    throw new Error('listener refused')
  })
  if (path) expect(() => peer.onPeerEnqueue(wake)).toThrow('could not listen')
  else peer.onPeerEnqueue(wake)
  await Promise.resolve()
  expect(wake).not.toHaveBeenCalled()
  expect(peer.getPeerInboxPath()).toBeUndefined()
})

test('a reentrant listener survives the previous registration failing after a synchronous flush', async () => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  const first = mock()
  const second = mock()
  sdk.setOnEnqueue.mockImplementationOnce(notify => {
    notify()
    peer.onPeerEnqueue(second)
    throw new Error('superseded')
  })
  peer.onPeerEnqueue(first)
  sdk.setOnEnqueue.mock.calls[1]![0]()
  await Promise.resolve()
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledTimes(1)
  expect(peer.getPeerInboxPath()).toBe('auto.sock')
})

test('a wakeup checks its listener again after the SDK reports the socket', async () => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox()
  const first = mock()
  const second = mock()
  peer.onPeerEnqueue(first)
  sdk.getUdsMessagingSocketPath.mockImplementationOnce(() => {
    peer.onPeerEnqueue(second)
    return 'auto.sock'
  })
  sdk.setOnEnqueue.mock.calls[0]![0]()
  await Promise.resolve()
  expect(first).not.toHaveBeenCalled()
  sdk.setOnEnqueue.mock.calls[1]![0]()
  await Promise.resolve()
  expect(second).toHaveBeenCalledTimes(1)
})

test('starting a replacement revokes queued wakeups even if binding fails', async () => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  await peer.startPeerInbox('first.sock')
  const wake = mock()
  peer.onPeerEnqueue(wake)
  sdk.setOnEnqueue.mock.calls[0]![0]()
  sdk.startUdsMessaging.mockRejectedValueOnce(new Error('busy'))
  await expect(peer.startPeerInbox('second.sock')).rejects.toThrow('could not bind')
  expect(wake).not.toHaveBeenCalled()
  expect(() => peer.getPeerInboxPath('first.sock')).toThrow(peer.PeerInboxError)
  expect(() => peer.getPeerInboxPath('second.sock')).toThrow(peer.PeerInboxError)
})

test.each(['automatic', 'explicit'])('a late %s bind cannot change replay ownership at the same address', async mode => {
  const sdk = inbox()
  install(sdk)
  const peer = await import('./peerInbox.js')
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  sdk.startUdsMessaging.mockImplementationOnce(async () => {
    started.resolve()
    await finish.promise
  })
  const explicit = mode === 'explicit'
  const pending = peer.startPeerInbox(explicit ? 'auto.sock' : undefined)
  await started.promise
  await peer.startPeerInbox(explicit ? undefined : 'auto.sock')
  finish.resolve()
  if (explicit) {
    await expect(pending).rejects.toThrow(peer.PeerInboxError)
    expect(() => peer.getPeerInboxPath('auto.sock')).toThrow('did not bind')
  } else {
    await pending
    expect(peer.getPeerInboxPath('auto.sock')).toBe('auto.sock')
  }
  expect(peer.getPeerInboxPath()).toBe('auto.sock')
})
