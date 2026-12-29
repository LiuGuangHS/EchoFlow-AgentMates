import { addAbortListener } from 'node:events'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { logForDebugging } from '../../utils/debug.js'
import { AbortError, errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { getAllLspServers } from './config.js'
import {
  createLSPServerInstance,
  type LSPServerInstance,
} from './LSPServerInstance.js'
import type { ScopedLspServerConfig } from './types.js'

// Startup and document synchronization can have multiple waiters. An abort
// releases this caller without cancelling work needed by the others.
export async function waitForLsp<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  const cancelled = Promise.withResolvers<never>()
  using listener = addAbortListener(signal, () => cancelled.reject(new AbortError()))
  return await Promise.race([work, cancelled.promise])
}

/**
 * LSP Server Manager interface returned by createLSPServerManager.
 * Manages multiple LSP server instances and routes requests based on file extensions.
 */
export type LSPServerManager = {
  /** Initialize the manager by loading all configured LSP servers */
  initialize(): Promise<void>
  /** Shutdown all running servers and clear state */
  shutdown(): Promise<void>
  /** Get the LSP server instance for a given file path */
  getServerForFile(filePath: string): LSPServerInstance | undefined
  /** Ensure the appropriate LSP server is started for the given file */
  ensureServerStarted(filePath: string): Promise<LSPServerInstance | undefined>
  /** Send a request to the appropriate LSP server for the given file */
  sendRequest<T>(
    filePath: string,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<T | undefined>
  /** Get all running server instances */
  getAllServers(): Map<string, LSPServerInstance>
  /** Synchronize file open to LSP server (sends didOpen notification) */
  openFile(filePath: string, content: string, signal?: AbortSignal): Promise<void>
  /** Synchronize file change to LSP server (sends didChange notification) */
  changeFile(filePath: string, content: string): Promise<void>
  /** Synchronize file save to LSP server (sends didSave notification) */
  saveFile(filePath: string): Promise<void>
  /** Synchronize file close to LSP server (sends didClose notification) */
  closeFile(filePath: string): Promise<void>
  /** Check if a file is already open on a compatible LSP server */
  isFileOpen(filePath: string): boolean
}

/**
 * Creates an LSP server manager instance.
 *
 * Manages multiple LSP server instances and routes requests based on file extensions.
 * Uses factory function pattern with closures for state encapsulation (avoiding classes).
 *
 * @returns LSP server manager instance
 *
 * @example
 * const manager = createLSPServerManager()
 * await manager.initialize()
 * const result = await manager.sendRequest('/path/to/file.ts', 'textDocument/definition', params)
 * await manager.shutdown()
 */
export function createLSPServerManager(): LSPServerManager {
  // Private state managed via closures
  const servers: Map<string, LSPServerInstance> = new Map()
  const extensionMap: Map<string, string[]> = new Map()
  // Each successful initialization owns a fresh startTime object. A restarted
  // server needs didOpen again even when it has the same name.
  const openedFiles = new Map<string, { started: Date; version: number }>()
  const pendingWrites = new Map<string, Promise<void>>()

  /**
   * Initialize the manager by loading all configured LSP servers.
   *
   * @throws {Error} If configuration loading fails
   */
  async function initialize(): Promise<void> {
    let serverConfigs: Record<string, ScopedLspServerConfig>

    try {
      const result = await getAllLspServers()
      serverConfigs = result.servers
      logForDebugging(
        `[LSP SERVER MANAGER] getAllLspServers returned ${Object.keys(serverConfigs).length} server(s)`,
      )
    } catch (error) {
      const err = error as Error
      logError(
        new Error(`Failed to load LSP server configuration: ${err.message}`),
      )
      throw error
    }

    // Build extension → server mapping
    for (const [serverName, config] of Object.entries(serverConfigs)) {
      try {
        // Validate config before using it
        if (!config.command) {
          throw new Error(
            `Server ${serverName} missing required 'command' field`,
          )
        }
        if (
          !config.extensionToLanguage ||
          Object.keys(config.extensionToLanguage).length === 0
        ) {
          throw new Error(
            `Server ${serverName} missing required 'extensionToLanguage' field`,
          )
        }

        // Map file extensions to this server (derive from extensionToLanguage)
        const fileExtensions = Object.keys(config.extensionToLanguage)
        for (const ext of fileExtensions) {
          const normalized = ext.toLowerCase()
          if (!extensionMap.has(normalized)) {
            extensionMap.set(normalized, [])
          }
          const serverList = extensionMap.get(normalized)
          if (serverList) {
            serverList.push(serverName)
          }
        }

        // Create server instance
        const instance = createLSPServerInstance(serverName, config)
        servers.set(serverName, instance)

        // Register handler for workspace/configuration requests from the server
        // Some servers (like TypeScript) send these even when we say we don't support them
        instance.onRequest(
          'workspace/configuration',
          (params: { items: Array<{ section?: string }> }) => {
            logForDebugging(
              `LSP: Received workspace/configuration request from ${serverName}`,
            )
            // Return empty/null config for each requested item
            // This satisfies the protocol without providing actual configuration
            return params.items.map(() => null)
          },
        )
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `Failed to initialize LSP server ${serverName}: ${err.message}`,
          ),
        )
        // Continue with other servers - don't fail entire initialization
      }
    }

    logForDebugging(`LSP manager initialized with ${servers.size} servers`)
  }

  /**
   * Detach the routing table before stopping servers, including pending starts.
   *
   * @throws {Error} If one or more servers fail to stop
   */
  async function shutdown(): Promise<void> {
    const toStop = Array.from(servers.entries())
    servers.clear()
    extensionMap.clear()
    openedFiles.clear()
    pendingWrites.clear()

    const results = await Promise.allSettled(
      toStop.map(([, server]) => server.stop()),
    )
    const errors = results
      .map((r, i) =>
        r.status === 'rejected'
          ? `${toStop[i]![0]}: ${errorMessage(r.reason)}`
          : null,
      )
      .filter((e): e is string => e !== null)

    if (errors.length > 0) {
      const err = new Error(
        `Failed to stop ${errors.length} LSP server(s): ${errors.join('; ')}`,
      )
      logError(err)
      throw err
    }
  }

  /**
   * Get the LSP server instance for a given file path.
   * If multiple servers handle the same extension, returns the first registered server.
   * Returns undefined if no server handles this file type.
   */
  function getServerForFile(filePath: string): LSPServerInstance | undefined {
    const ext = path.extname(filePath).toLowerCase()
    const serverNames = extensionMap.get(ext)

    if (!serverNames || serverNames.length === 0) {
      return undefined
    }

    // Use first server (can add priority later)
    const serverName = serverNames[0]
    if (!serverName) {
      return undefined
    }

    return servers.get(serverName)
  }

  /**
   * Ensure the appropriate LSP server is started for the given file.
   * Returns undefined if no server handles this file type.
   *
   * @throws {Error} If server fails to start
   */
  async function ensureServerStarted(
    filePath: string,
  ): Promise<LSPServerInstance | undefined> {
    const server = getServerForFile(filePath)
    if (!server) return undefined

    if (server.state !== 'running') {
      try {
        await server.start()
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `Failed to start LSP server for file ${filePath}: ${err.message}`,
          ),
        )
        throw error
      }
    }

    return server
  }

  /**
   * Send a request to the appropriate LSP server for the given file.
   * Returns undefined if no server handles this file type.
   *
   * @throws {Error} If server fails to start or request fails
   */
  async function sendRequest<T>(
    filePath: string,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const pending = pendingWrites.get(pathToFileURL(path.resolve(filePath)).href)
    if (pending) await waitForLsp(pending, signal)
    if (signal?.aborted) throw new AbortError()
    const server = await waitForLsp(ensureServerStarted(filePath), signal)
    if (!server) return undefined

    try {
      return await server.sendRequest<T>(method, params, signal)
    } catch (error) {
      if (error instanceof AbortError) throw error
      const err = error as Error
      logError(
        new Error(
          `LSP request failed for file ${filePath}, method '${method}': ${err.message}`,
        ),
      )
      throw error
    }
  }

  // Return public interface
  function getAllServers(): Map<string, LSPServerInstance> {
    return servers
  }

  type DocumentUpdate =
    | { kind: 'open' | 'change'; content: string }
    | { kind: 'save' | 'close' }

  // File tools submit change and save without awaiting either. Order writes
  // per URI, including the very first one that starts the language server.
  function syncFile(filePath: string, update: DocumentUpdate): Promise<void> {
    const server = getServerForFile(filePath)
    if (!server) return Promise.resolve()
    const uri = pathToFileURL(path.resolve(filePath)).href
    const previous = pendingWrites.get(uri) ?? Promise.resolve()
    // Edits queued during startup share its result. A fresh full edit can
    // resynchronize an active server, but a save depends on the prior write.
    const ready = previous.catch(error => {
      if (update.kind === 'save' || !server.isHealthy()) throw error
    })
    const write = async () => {
      if (server !== getServerForFile(filePath)) return
      if ('content' in update) await server.start()
      const started = server.startTime
      if (!started || !server.isHealthy()) return
      const opened = openedFiles.get(uri)
      if (opened?.started !== started) {
        if (!('content' in update)) return
        const ext = path.extname(filePath).toLowerCase()
        const languageId = server.config.extensionToLanguage[ext] || 'plaintext'
        await server.sendNotification('textDocument/didOpen', {
          textDocument: { uri, languageId, version: 1, text: update.content },
        })
        if (server.isHealthy() && server.startTime === started) {
          openedFiles.set(uri, { started, version: 1 })
        }
      } else if (update.kind === 'change') {
        const version = opened.version + 1
        await server.sendNotification('textDocument/didChange', {
          textDocument: { uri, version },
          contentChanges: [{ text: update.content }],
        })
        opened.version = version
      } else if (update.kind === 'save') {
        await server.sendNotification('textDocument/didSave', { textDocument: { uri } })
      } else if (update.kind === 'close') {
        await server.sendNotification('textDocument/didClose', { textDocument: { uri } })
        if (openedFiles.get(uri) === opened) openedFiles.delete(uri)
      }
    }
    const next = ready
      .then(() => write().catch(error => {
        const err = new Error(
          `Failed to sync file ${update.kind} ${filePath}: ${errorMessage(error)}`,
          { cause: error },
        )
        logError(err)
        throw err
      }))
      .finally(() => {
        if (pendingWrites.get(uri) === next) pendingWrites.delete(uri)
      })
    pendingWrites.set(uri, next)
    return next
  }

  function isFileOpen(filePath: string): boolean {
    const server = getServerForFile(filePath)
    const fileUri = pathToFileURL(path.resolve(filePath)).href
    return !!server?.isHealthy() && openedFiles.get(fileUri)?.started === server.startTime
  }

  return {
    initialize,
    shutdown,
    getServerForFile,
    ensureServerStarted,
    sendRequest,
    getAllServers,
    openFile(file, content, signal) {
      if (signal?.aborted) return Promise.reject(new AbortError())
      return waitForLsp(syncFile(file, { kind: 'open', content }), signal)
    },
    changeFile: (file, content) => syncFile(file, { kind: 'change', content }),
    saveFile: file => syncFile(file, { kind: 'save' }),
    closeFile: file => syncFile(file, { kind: 'close' }),
    isFileOpen,
  }
}
