import { type ChildProcess, spawn } from 'child_process'
import { addAbortListener } from 'node:events'
import {
  CancellationTokenSource,
  createMessageConnection,
  type MessageConnection,
  type RequestHandler,
  StreamMessageReader,
  StreamMessageWriter,
  Trace,
} from 'vscode-jsonrpc/node'
import type {
  InitializeParams,
  InitializeResult,
  ServerCapabilities,
} from 'vscode-languageserver-protocol'
import { getCleanupTimeoutMs } from '../../utils/cleanupRegistry.js'
import { logForDebugging } from '../../utils/debug.js'
import { AbortError, errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { withTimeout } from '../../utils/sleep.js'
import { subprocessEnv } from '../../utils/subprocessEnv.js'

// Leave time for both escalation to SIGKILL and the child's exit event.
const EXIT_GRACE_MS = 500
const EXIT_WAIT_MS = EXIT_GRACE_MS * 2
// Indexing can take longer than startup. Only silence on this request counts.
const REQUEST_IDLE_TIMEOUT_MS = 5 * 60_000

/**
 * LSP client interface.
 */
export type LSPClient = {
  readonly capabilities: ServerCapabilities | undefined
  readonly isInitialized: boolean
  start: (
    command: string,
    args: string[],
    options?: {
      env?: Record<string, string>
      cwd?: string
    },
  ) => Promise<void>
  initialize: (params: InitializeParams) => Promise<InitializeResult>
  sendRequest: <TResult>(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<TResult>
  sendNotification: (method: string, params: unknown) => Promise<void>
  onNotification: (method: string, handler: (params: unknown) => void) => void
  onRequest: <TParams, TResult>(
    method: string,
    handler: RequestHandler<TParams, TResult, unknown>,
  ) => void
  stop: () => Promise<void>
}

/**
 * Create an LSP client wrapper using vscode-jsonrpc.
 * Manages communication with an LSP server process via stdio.
 *
 * @param onCrash - Called once when an active transport is lost, including
 *   a process that exits successfully before the client requested shutdown.
 */
export function createLSPClient(
  serverName: string,
  onCrash?: (error: Error) => void,
): LSPClient {
  // State variables in closure
  let process: ChildProcess | undefined
  let connection: MessageConnection | undefined
  let capabilities: ServerCapabilities | undefined
  let isInitialized = false
  let stopRequested = false
  let childExit: Promise<void> | undefined
  let activeOperations = 0
  let checkCancelledRequests = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  // Handlers belong to the client. A restarted server gets a new connection.
  const notifications = new Map<string, (params: unknown) => void>()
  const requests = new Map<string, (target: MessageConnection) => void>()

  function waitForChildExit(exit: Promise<void>): Promise<void> {
    return withTimeout(exit, EXIT_WAIT_MS, `LSP server ${serverName} failed to exit`)
  }

  // Only an idle connection can attribute pending responses to abandoned
  // requests. Give late replies a full idle interval, shared by all cancellations.
  function trackActivity(rpc: MessageConnection) {
    clearTimeout(idleTimer)
    idleTimer = undefined
    activeOperations++
    return {
      [Symbol.dispose]() {
        if (connection !== rpc) return
        activeOperations--
        if (activeOperations || stopRequested || !checkCancelledRequests) return
        checkCancelledRequests = rpc.hasPendingResponse()
        if (!checkCancelledRequests) return
        const timer = setTimeout(() => {
          if (connection !== rpc || stopRequested || idleTimer !== timer) return
          idleTimer = undefined
          checkCancelledRequests = false
          if (rpc.hasPendingResponse()) {
            failTransport(new Error(`LSP server ${serverName} left cancelled requests unanswered`))
          }
        }, REQUEST_IDLE_TIMEOUT_MS)
        idleTimer = timer.unref()
      },
    }
  }

  function dispose(sentExit = false): void {
    const child = process
    const rpc = connection
    process = undefined
    connection = undefined
    clearTimeout(idleTimer)
    idleTimer = undefined
    activeOperations = 0
    checkCancelledRequests = false
    isInitialized = false
    capabilities = undefined
    // jsonrpc emits close without rejecting outstanding requests. dispose()
    // settles those requests even if the server disappeared during initialize.
    try {
      rpc?.dispose()
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        // An acknowledged shutdown does not guarantee process exit. Track
        // the actual child, so late events cannot terminate a replacement.
        childExit = new Promise<void>(resolve => {
          const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS)
          child.once('exit', () => {
            clearTimeout(timer)
            childExit = undefined
            resolve()
          })
          if (!sentExit) child.kill()
        })
      }
    }
  }

  function failTransport(error: Error): void {
    dispose()
    if (stopRequested) return
    logError(error)
    onCrash?.(error)
  }

  return {
    get capabilities(): ServerCapabilities | undefined {
      return capabilities
    },

    get isInitialized(): boolean {
      return isInitialized
    },

    async start(
      command: string,
      args: string[],
      options?: {
        env?: Record<string, string>
        cwd?: string
      },
    ): Promise<void> {
      stopRequested = false
      try {
        // Transport failure starts teardown before the next use can ask for
        // recovery. A stop during that wait must also cancel the pending spawn.
        if (childExit) {
          await waitForChildExit(childExit)
          if (stopRequested) throw new Error(`LSP server ${serverName} stopped before spawning`)
        }

        // 1. Spawn LSP server process
        process = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...subprocessEnv(), ...options?.env },
          cwd: options?.cwd,
          // Prevent visible console window on Windows (no-op on other platforms)
          windowsHide: true,
        })

        if (!process.stdout || !process.stdin) {
          throw new Error('LSP server process stdio not available')
        }

        // 1.5. Wait for process to successfully spawn before using streams
        // This is CRITICAL: spawn() returns immediately, but the 'error' event
        // (e.g., ENOENT for command not found) fires asynchronously.
        // If we use the streams before confirming spawn succeeded, we get
        // unhandled promise rejections when writes fail on invalid streams.
        const spawnedProcess = process // Capture for closure
        await new Promise<void>((resolve, reject) => {
          const onSpawn = (): void => {
            cleanup()
            resolve()
          }
          const onError = (error: Error): void => {
            cleanup()
            reject(error)
          }
          const cleanup = (): void => {
            spawnedProcess.removeListener('spawn', onSpawn)
            spawnedProcess.removeListener('error', onError)
          }
          spawnedProcess.once('spawn', onSpawn)
          spawnedProcess.once('error', onError)
        })
        if (process !== spawnedProcess) {
          throw new Error(`LSP server ${serverName} stopped while spawning`)
        }

        // Capture stderr for server diagnostics and errors
        if (process.stderr) {
          process.stderr.on('data', (data: Buffer) => {
            const output = data.toString().trim()
            if (output) {
              logForDebugging(`[LSP SERVER ${serverName}] ${output}`)
            }
          })
        }

        // A previous child's late exit must never close its replacement.
        function connectionLost(error: Error) {
          if (process === spawnedProcess) failTransport(error)
        }
        process.on('error', connectionLost)
        process.on('exit', (code, signal) => {
          connectionLost(new Error(`LSP server ${serverName} exited unexpectedly (${signal ?? code})`))
        })

        // Handle stdin stream errors to prevent unhandled promise rejections
        // when the LSP server process exits before we finish writing
        process.stdin.on('error', (error: Error) => {
          if (process === spawnedProcess && !stopRequested) {
            logForDebugging(
              `LSP server ${serverName} stdin error: ${error.message}`,
            )
          }
          // Error is logged but not thrown - the connection error handler will catch this
        })

        // 2. Create JSON-RPC connection
        const reader = new StreamMessageReader(process.stdout)
        const writer = new StreamMessageWriter(process.stdin)
        connection = createMessageConnection(reader, writer)

        // 2.5. Register error/close handlers BEFORE listen() to catch all errors
        // This prevents unhandled promise rejections when the server crashes or closes unexpectedly
        connection.onError(([error]) => connectionLost(error))
        connection.onClose(() => {
          connectionLost(new Error(`LSP server ${serverName} connection closed`))
        })

        for (const [method, handler] of notifications) {
          connection.onNotification(method, handler)
        }
        for (const register of requests.values()) register(connection)
        connection.listen()

        // 3.5. Enable protocol tracing for debugging
        // Note: trace() sends a $/setTrace notification which can fail if the server
        // process has already exited. We catch and log the error rather than letting
        // it become an unhandled promise rejection.
        connection
          .trace(Trace.Verbose, {
            log: (message: string) => {
              logForDebugging(`[LSP PROTOCOL ${serverName}] ${message}`)
            },
          })
          .catch((error: Error) => {
            logForDebugging(
              `Failed to enable tracing for ${serverName}: ${error.message}`,
            )
          })

        logForDebugging(`LSP client started for ${serverName}`)
      } catch (error) {
        const err = error as Error
        logError(
          new Error(`LSP server ${serverName} failed to start: ${err.message}`),
        )
        throw error
      }
    },

    async initialize(params: InitializeParams): Promise<InitializeResult> {
      if (!connection) {
        throw new Error('LSP client not started')
      }

      const rpc = connection
      try {
        const result: InitializeResult = await rpc.sendRequest(
          'initialize',
          params,
        )

        await rpc.sendNotification('initialized', {})
        if (rpc !== connection) throw new Error('LSP client stopped during initialization')
        capabilities = result.capabilities
        isInitialized = true
        logForDebugging(`LSP server ${serverName} initialized`)

        return result
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `LSP server ${serverName} initialize failed: ${err.message}`,
          ),
        )
        throw error
      }
    },

    async sendRequest<TResult>(
      method: string,
      params: unknown,
      signal?: AbortSignal,
    ): Promise<TResult> {
      if (signal?.aborted) throw new AbortError()
      if (!connection) {
        throw new Error('LSP client not started')
      }

      if (!isInitialized) {
        throw new Error('LSP server not initialized')
      }

      const rpc = connection
      using activity = trackActivity(rpc)
      const source = new CancellationTokenSource()
      const interrupted = Promise.withResolvers<never>()
      // JSON-RPC sends $/cancelRequest but still waits for a response. Let the
      // caller leave even if the server ignores cancellation.
      function cancel(error: Error) {
        interrupted.reject(error)
        if (connection === rpc) {
          checkCancelledRequests = true
          source.cancel()
        }
      }
      const timer = setTimeout(() => {
        cancel(new Error(
          `LSP request '${method}' timed out after ${REQUEST_IDLE_TIMEOUT_MS}ms of inactivity`,
        ))
      }, REQUEST_IDLE_TIMEOUT_MS)
      timer.unref()
      const progressToken =
        params && typeof params === 'object' && 'workDoneToken' in params
          ? params.workDoneToken
          : undefined
      const progress = progressToken === undefined
        ? undefined
        : rpc.onUnhandledProgress(({ token }) => {
            if (token === progressToken) timer.refresh()
          })
      try {
        using listener = signal && addAbortListener(signal, () => cancel(new AbortError()))
        return await Promise.race([
          rpc.sendRequest<TResult>(method, params, source.token),
          interrupted.promise,
        ])
      } catch (error) {
        if (error instanceof AbortError) throw error
        logError(
          new Error(
            `LSP server ${serverName} request ${method} failed: ${errorMessage(error)}`,
          ),
        )
        throw error
      } finally {
        clearTimeout(timer)
        progress?.dispose()
        source.dispose()
      }
    },

    async sendNotification(method: string, params: unknown): Promise<void> {
      if (!connection) {
        throw new Error('LSP client not started')
      }

      const rpc = connection
      using activity = trackActivity(rpc)
      try {
        await withTimeout(
          rpc.sendNotification(method, params),
          REQUEST_IDLE_TIMEOUT_MS,
          `LSP server ${serverName} timed out writing ${method}`,
        )
      } catch (error) {
        // A blocked stdio writer also blocks every subsequent save and request.
        if (connection === rpc) {
          failTransport(new Error(
            `LSP server ${serverName} notification ${method} failed: ${errorMessage(error)}`,
          ))
        }
        throw error
      }
    },

    onNotification(method: string, handler: (params: unknown) => void): void {
      if (connection) {
        connection.onNotification(method, handler)
      }
      notifications.set(method, handler)
    },

    onRequest<TParams, TResult>(
      method: string,
      handler: RequestHandler<TParams, TResult, unknown>,
    ): void {
      const register = (target: MessageConnection) => {
        target.onRequest<TResult, unknown>(method, handler)
      }
      if (connection) {
        register(connection)
      }
      requests.set(method, register)
    },

    async stop(): Promise<void> {
      stopRequested = true
      let sentExit = false
      try {
        if (connection && isInitialized) {
          // Both LSP lifecycle messages have zero parameters. Strict servers
          // (including TypeScript 7) reject an empty parameter object.
          const rpc = connection
          await withTimeout(
            rpc.sendRequest('shutdown').then(() => rpc.sendNotification('exit')),
            getCleanupTimeoutMs() - EXIT_WAIT_MS,
            `LSP server ${serverName} timed out during shutdown`,
          )
          sentExit = true
        }
      } catch (error) {
        logError(new Error(`LSP server ${serverName} stop failed: ${errorMessage(error)}`))
        throw error
      } finally {
        dispose(sentExit)
        if (childExit) await waitForChildExit(childExit)
        logForDebugging(`LSP client stopped for ${serverName}`)
      }
    },
  }
}
