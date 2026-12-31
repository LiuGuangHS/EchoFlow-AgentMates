import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as registry from '../utils/cleanupRegistry.js'
import * as shutdown from '../utils/gracefulShutdown.js'
import { DirectConnectError } from './createDirectConnectSession.js'
import type { ServerConfig } from './types.js'

const originals = {
  './backends/dangerousBackend.js': { ...await import('./backends/dangerousBackend.js') },
  './sessionManager.js': { ...await import('./sessionManager.js') },
  './serverLog.js': { ...await import('./serverLog.js') },
  './server.js': { ...await import('./server.js') },
  './serverBanner.js': { ...await import('./serverBanner.js') },
  './lockfile.js': { ...await import('./lockfile.js') },
}

// Reload the optional modules together: Bun otherwise keeps the previous
// namespace's __stubMissing marker even when the next listener is complete.
function install(modules: Record<keyof typeof originals, object>) {
  delete require.cache[require.resolve('./directConnectServer.js')]
  for (const [path, source] of Object.entries(modules)) {
    delete require.cache[require.resolve(path)]
    mock.module(path, () => source)
  }
}

afterEach(() => install(originals))

type Options = Parameters<typeof import('./directConnectServer.js').startDirectConnectServer>[0]
const defaults: Options = { host: '127.0.0.1', port: '0', idleTimeout: '600000', maxSessions: '32' }

function fixture() {
  const events: string[] = []
  const stop = mock(async (force: boolean) => { events.push('stop ' + force) })
  const destroyAll = mock(async () => { events.push('destroy') })
  class DangerousBackend {}
  class SessionManager {
    constructor(
      readonly backend: DangerousBackend,
      readonly limits: Required<Pick<ServerConfig, 'idleTimeoutMs' | 'maxSessions'>>,
    ) {}
    destroyAll = destroyAll
  }
  const logger = {}
  const createServerLogger = mock(() => logger)
  const socket: { port?: number; stop: typeof stop } = { port: 8181, stop }
  const startServer = mock((_config: ServerConfig, _manager: SessionManager, _logger: object) => socket)
  const printBanner = mock((_config: ServerConfig, _token: string, _port: number) => {})
  const probeRunningServer = mock(async (): Promise<{ pid: number; httpUrl: string } | null> => null)
  const writeServerLock = mock(async (_lock: object) => {})
  const removeServerLock = mock(async () => { events.push('unlock') })
  const modules: Record<keyof typeof originals, object> = {
    './backends/dangerousBackend.js': { DangerousBackend },
    './sessionManager.js': { SessionManager },
    './serverLog.js': { createServerLogger },
    './server.js': { startServer },
    './serverBanner.js': { printBanner },
    './lockfile.js': { probeRunningServer, writeServerLock, removeServerLock },
  }

  // Invoke only this listener's shutdown hook, without signalling the test
  // process or draining cleanup handlers owned by other services.
  const unregister = mock(() => { events.push('unregister') })
  const register = spyOn(registry, 'registerCleanup').mockReturnValue(unregister)
  function terminate() {
    const close = register.mock.calls[0]?.[0]
    if (!close) throw new Error('No server cleanup registered')
    return close()
  }
  async function start(options: Partial<Options> = {}) {
    install(modules)
    const { startDirectConnectServer } = await import('./directConnectServer.js')
    await startDirectConnectServer({ ...defaults, ...options })
  }
  return {
    [Symbol.dispose]() { register.mockRestore() },
    modules, start, terminate, register, unregister, events, logger, DangerousBackend, createServerLogger,
    startServer, printBanner, probeRunningServer, writeServerLock, removeServerLock, socket, stop, destroyAll,
  }
}

test('the generated server modules refuse startup before registering any cleanup', async () => {
  using register = spyOn(registry, 'registerCleanup')
  const { startDirectConnectServer } = await import('./directConnectServer.js')
  await expect(startDirectConnectServer(defaults)).rejects.toThrow(
    new DirectConnectError('Session server is unavailable in this build.'),
  )
  expect(register).not.toHaveBeenCalled()
})

test.each([
  './backends/dangerousBackend.js', './sessionManager.js', './serverLog.js', './server.js', './serverBanner.js',
] as const)('an incomplete %s prevents even a lock probe', async path => {
  using server = fixture()
  server.modules[path] = {}
  await expect(server.start()).rejects.toThrow('Session server is unavailable in this build.')
  expect(server.probeRunningServer).not.toHaveBeenCalled()
  expect(server.register).not.toHaveBeenCalled()
})

test('a marked listener and an incomplete lock API are unavailable even with callable exports', async () => {
  using server = fixture()
  server.modules['./server.js'] = { __stubMissing: true, startServer: server.startServer }
  await expect(server.start()).rejects.toThrow('Session server is unavailable in this build.')
  server.modules['./server.js'] = { startServer: server.startServer }
  server.modules['./lockfile.js'] = {
    probeRunningServer: server.probeRunningServer, writeServerLock: server.writeServerLock,
  }
  await expect(server.start()).rejects.toThrow('Session server is unavailable in this build.')
  expect(server.probeRunningServer).not.toHaveBeenCalled()
  expect(server.startServer).not.toHaveBeenCalled()
})

test('an occupied or unreadable lock does not create or tear down a server', async () => {
  using server = fixture()
  const failure = new Error('probe failed')
  server.probeRunningServer.mockResolvedValueOnce({ pid: 27, httpUrl: 'http://127.0.0.1:8080' })
    .mockRejectedValueOnce(failure)
  await expect(server.start()).rejects.toThrow('already running (pid 27) at http://127.0.0.1:8080')
  await expect(server.start()).rejects.toBe(failure)
  expect(server.createServerLogger).not.toHaveBeenCalled()
  expect(server.register).not.toHaveBeenCalled()
  expect(server.startServer).not.toHaveBeenCalled()
  expect(server.writeServerLock).not.toHaveBeenCalled()
  expect(server.events).toEqual([])
})

test('shutdown during the probe prevents any late listener', async () => {
  using server = fixture()
  const probing = Promise.withResolvers<void>()
  const result = Promise.withResolvers<null>()
  using shuttingDown = spyOn(shutdown, 'isShuttingDown').mockReturnValue(false)
  server.probeRunningServer.mockImplementation(() => {
    probing.resolve()
    return result.promise
  })
  const starting = server.start()
  await probing.promise
  shuttingDown.mockReturnValue(true)
  result.resolve(null)
  await starting
  expect(server.startServer).not.toHaveBeenCalled()
  expect(server.register).not.toHaveBeenCalled()
  expect(server.writeServerLock).not.toHaveBeenCalled()
})

test('TCP startup forwards session limits, announces the bound port and publishes a credential-free lock', async () => {
  using server = fixture()
  const startedAt = 1_720_000_000_123
  using clock = spyOn(Date, 'now').mockReturnValue(startedAt)
  await server.start()
  expect(server.startServer).toHaveBeenCalledTimes(1)
  const call = server.startServer.mock.calls[0]
  if (!call) throw new Error('Expected the listener to start')
  const [config, manager, logger] = call
  expect(manager.backend).toBeInstanceOf(server.DangerousBackend)
  expect(manager.limits).toEqual({ idleTimeoutMs: 600000, maxSessions: 32 })
  expect(logger).toBe(server.logger)
  expect(config).toEqual({
    ...manager.limits, host: defaults.host, port: 0, authToken: expect.stringMatching(/^sk-ant-cc-[\w-]{22}$/),
    unix: undefined, workspace: undefined,
  })
  expect(server.printBanner).toHaveBeenCalledWith(config, config.authToken, 8181)
  expect(server.writeServerLock).toHaveBeenCalledTimes(1)
  expect(server.writeServerLock.mock.calls[0]?.[0]).toStrictEqual({
    pid: process.pid, port: 8181, host: defaults.host, httpUrl: 'http://127.0.0.1:8181', startedAt,
  })
  expect(server.register).toHaveBeenCalledTimes(1)
  expect(server.events).toEqual([])
  await Promise.all([server.terminate(), server.terminate()])
  expect(server.events).toEqual(['stop true', 'destroy', 'unlock', 'unregister'])
})

test('a Unix listener uses the supplied token and workspace without requiring a TCP port', async () => {
  using server = fixture()
  delete server.socket.port
  const unix = '/fixture/session.sock'
  await server.start({ unix, authToken: 'fixture-token', workspace: '/fixture/project', idleTimeout: '0', maxSessions: '4' })
  const limits = { idleTimeoutMs: 0, maxSessions: 4 }
  expect(server.startServer.mock.calls[0]?.[1].limits).toEqual(limits)
  expect(server.printBanner).toHaveBeenCalledWith({
    ...limits, port: 0, host: defaults.host, unix, authToken: 'fixture-token', workspace: '/fixture/project',
  }, 'fixture-token', 0)
  expect(server.writeServerLock).toHaveBeenCalledWith({
    pid: process.pid, port: 0, host: defaults.host, httpUrl: 'unix:' + unix, startedAt: expect.any(Number),
  })
  await server.terminate()
  expect(server.events).toEqual(['stop true', 'destroy', 'unlock', 'unregister'])
})

test.each([undefined, 0, -1, 65536, 12.5])('invalid bound TCP port %p releases the listener before publishing', async port => {
  using server = fixture()
  server.socket.port = port
  await expect(server.start()).rejects.toThrow('Session server did not report a valid TCP port.')
  expect(server.printBanner).not.toHaveBeenCalled()
  expect(server.writeServerLock).not.toHaveBeenCalled()
  expect(server.events).toEqual(['stop true', 'destroy', 'unregister'])
})

test('a failed listen destroys the manager, while a failed banner also closes the acquired socket', async () => {
  using server = fixture()
  const failure = new Error('listen failed')
  server.startServer.mockImplementationOnce(() => { throw failure })
  await expect(server.start()).rejects.toBe(failure)
  expect(server.events).toEqual(['destroy', 'unregister'])
  expect(server.printBanner).not.toHaveBeenCalled()
  const banner = new Error('banner failed')
  server.printBanner.mockImplementationOnce(() => { throw banner })
  await expect(server.start()).rejects.toBe(banner)
  expect(server.events).toEqual(['destroy', 'unregister', 'stop true', 'destroy', 'unregister'])
  expect(server.writeServerLock).not.toHaveBeenCalled()
})

test('a rejected lock write keeps teardown registered until the last session is destroyed', async () => {
  using server = fixture()
  const failure = new Error('lock write failed')
  const destroying = Promise.withResolvers<void>()
  const destroyed = Promise.withResolvers<void>()
  delete server.socket.port
  server.writeServerLock.mockRejectedValueOnce(failure)
  server.destroyAll.mockImplementation(() => {
    destroying.resolve()
    return destroyed.promise
  })
  const starting = server.start({ port: '8123' })
  await destroying.promise
  const closing = server.terminate()
  const results = Promise.allSettled([starting, closing])
  try {
    expect(server.writeServerLock).toHaveBeenCalledWith({
      pid: process.pid, port: 8123, host: defaults.host, httpUrl: 'http://127.0.0.1:8123', startedAt: expect.any(Number),
    })
    expect(server.events).toEqual(['stop true'])
  } finally {
    destroyed.resolve()
  }
  expect(await results).toEqual([
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ])
  expect(server.destroyAll).toHaveBeenCalledTimes(1)
  expect(server.events).toEqual(['stop true', 'unregister'])
})

test.each(['published', 'rejected'])('termination while publication is pending waits for the %s lock', async outcome => {
  using server = fixture()
  const writing = Promise.withResolvers<void>()
  const publication = Promise.withResolvers<void>()
  server.writeServerLock.mockImplementation(() => {
    writing.resolve()
    return publication.promise
  })
  const starting = server.start()
  await writing.promise
  const closing = server.terminate()
  const failure = new Error('publication failed')
  const results = Promise.allSettled([starting, closing])
  try {
    expect(server.terminate()).toBe(closing)
    // Let both asynchronous teardown steps settle while the write is still pending.
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(server.events).toEqual(['stop true', 'destroy'])
  } finally {
    if (outcome === 'published') publication.resolve()
    else publication.reject(failure)
  }
  if (outcome === 'published') {
    expect(await results).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    expect(server.events).toEqual(['stop true', 'destroy', 'unlock', 'unregister'])
  } else {
    expect(await results).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ])
    expect(server.events).toEqual(['stop true', 'destroy', 'unregister'])
  }
})

test.each(['stop', 'destroyAll', 'removeServerLock'] as const)('cleanup continues and unregisters after %s rejects', async step => {
  using server = fixture()
  const failure = new Error('cleanup failed')
  server[step].mockRejectedValueOnce(failure)
  await server.start()
  await expect(server.terminate()).rejects.toBe(failure)
  expect(server.stop).toHaveBeenCalledTimes(1)
  expect(server.destroyAll).toHaveBeenCalledTimes(1)
  expect(server.removeServerLock).toHaveBeenCalledTimes(1)
  expect(server.unregister).toHaveBeenCalledTimes(1)
})
