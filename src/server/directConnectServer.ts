import { randomBytes } from 'node:crypto'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { isShuttingDown } from '../utils/gracefulShutdown.js'
import * as backend from './backends/dangerousBackend.js'
import { DirectConnectError } from './createDirectConnectSession.js'
import * as lockfile from './lockfile.js'
import * as listener from './server.js'
import * as banner from './serverBanner.js'
import * as logging from './serverLog.js'
import * as sessions from './sessionManager.js'
import type { ServerConfig } from './types.js'

type Missing = { __stubMissing: true }
type Lock = { pid: number; port: number; host: string; httpUrl: string; startedAt: number }
type Listener = { port?: number; stop(closeConnections: boolean): void | Promise<void> }
type SessionLimits = Required<Pick<ServerConfig, 'idleTimeoutMs' | 'maxSessions'>>

// This server speaks POST /sessions. The standalone product server has a
// different protocol. Check the entire group before touching a lock or port.
function resolveServer<Backend, Manager extends { destroyAll(): Promise<void> }, Logger>(
  backends: Missing | { DangerousBackend: new () => Backend },
  managers: Missing | { SessionManager: new (backend: Backend, limits: SessionLimits) => Manager },
  logs: Missing | { createServerLogger(): Logger },
  server: Missing | { startServer(config: ServerConfig, manager: Manager, logger: Logger): Listener },
  output: Missing | { printBanner(config: ServerConfig, token: string, port: number): void },
  locks: Missing | {
    probeRunningServer(): Promise<Pick<Lock, 'pid' | 'httpUrl'> | null>
    writeServerLock(lock: Lock): Promise<void>
    removeServerLock(): Promise<void>
  },
) {
  if (
    '__stubMissing' in backends || typeof backends.DangerousBackend !== 'function' ||
    '__stubMissing' in managers || typeof managers.SessionManager !== 'function' ||
    '__stubMissing' in logs || typeof logs.createServerLogger !== 'function' ||
    '__stubMissing' in server || typeof server.startServer !== 'function' ||
    '__stubMissing' in output || typeof output.printBanner !== 'function' ||
    '__stubMissing' in locks || typeof locks.probeRunningServer !== 'function' ||
    typeof locks.writeServerLock !== 'function' || typeof locks.removeServerLock !== 'function'
  ) {
    throw new DirectConnectError('Session server is unavailable in this build.')
  }
  return { backends, managers, logs, server, output, locks }
}

export async function startDirectConnectServer(options: {
  port: string
  host: string
  authToken?: string
  unix?: string
  workspace?: string
  idleTimeout: string
  maxSessions: string
}) {
  const { backends, managers, logs, server, output, locks } =
    resolveServer(backend, sessions, logging, listener, banner, lockfile)
  const existing = await locks.probeRunningServer()
  // Shutdown may already have drained the registry while the probe was pending.
  if (isShuttingDown()) return
  if (existing) {
    throw new DirectConnectError(`A session server is already running (pid ${existing.pid}) at ${existing.httpUrl}`)
  }

  const limits = {
    idleTimeoutMs: parseInt(options.idleTimeout, 10),
    maxSessions: parseInt(options.maxSessions, 10),
  }
  const config: ServerConfig = {
    ...limits,
    port: parseInt(options.port, 10),
    host: options.host,
    authToken: options.authToken ?? `sk-ant-cc-${randomBytes(16).toString('base64url')}`,
    unix: options.unix,
    workspace: options.workspace,
  }
  const logger = logs.createServerLogger()
  const manager = new managers.SessionManager(new backends.DangerousBackend(), limits)
  let socket: Listener | undefined
  let publication: Promise<void> | undefined
  let closing: Promise<void> | undefined

  async function close() {
    try {
      await socket?.stop(true)
    } finally {
      try {
        await manager.destroyAll()
      } finally {
        // A signal may arrive while the lock is being written. Only remove
        // a lock whose creation completed successfully in this process.
        if (publication) {
          await publication
          await locks.removeServerLock()
        }
      }
    }
  }

  // A startup error and a signal must await the same cleanup.
  const unregister = registerCleanup(stop)
  function stop(): Promise<void> {
    return closing ??= close().finally(unregister)
  }

  try {
    socket = server.startServer(config, manager, logger)
    const port = socket.port ?? config.port
    if (!config.unix && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new DirectConnectError('Session server did not report a valid TCP port.')
    }
    output.printBanner(config, config.authToken, port)
    publication = locks.writeServerLock({
      pid: process.pid, port, host: config.host, startedAt: Date.now(),
      httpUrl: config.unix ? `unix:${config.unix}` : `http://${config.host}:${port}`,
    })
    await publication
  } catch (error) {
    await stop()
    throw error
  }
}
