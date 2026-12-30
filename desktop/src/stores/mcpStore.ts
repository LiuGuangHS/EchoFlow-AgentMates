import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { mcpApi } from '../api/mcp'
import { sessionsApi } from '../api/sessions'
import {
  dedupeMcpProjectPaths,
  getMcpServerIdentityKey,
  isSameMcpServer,
  mcpProjectPathKey,
} from '../lib/mcpIdentity'
import type { McpServerRecord, McpReconnectResult, McpToggleResult, McpUpsertPayload, McpProjectSharingPayload, McpProjectSharingResult } from '../types/mcp'

type McpStore = {
  servers: McpServerRecord[]
  selectedServer: McpServerRecord | null
  selectionVersion: number
  isLoading: boolean
  error: string | null
  fetchServers: (projectPaths?: string[], fallbackCwd?: string) => Promise<void>
  fetchServersForKnownProjects: (currentWorkDir?: string, targetPath?: string) => Promise<void>
  createServer: (name: string, payload: McpUpsertPayload, cwd?: string) => Promise<McpServerRecord>
  updateServer: (server: McpServerRecord, payload: McpUpsertPayload, cwd?: string) => Promise<McpServerRecord>
  saveProjectSharing: (name: string, payload: McpProjectSharingPayload, currentWorkDir?: string) => Promise<McpProjectSharingResult>
  deleteServer: (server: McpServerRecord, cwd?: string) => Promise<void>
  toggleServer: (server: McpServerRecord, cwd?: string, sessionId?: string) => Promise<McpToggleResult>
  reconnectServer: (server: McpServerRecord, cwd?: string, sessionId?: string) => Promise<McpReconnectResult & { stale?: boolean }>
  refreshServerStatus: (server: McpServerRecord, cwd?: string) => Promise<McpServerRecord>
  selectServer: (server: McpServerRecord | null) => void
}

/**
 * The full set of project paths whose MCP servers should appear in the list:
 * the active session's cwd, recent session projects, and every path the
 * server knows to hold MCP config (GH #1126). Callers that refresh the whole
 * store must query this set — fetching a single cwd would overwrite the list
 * with a one-project view.
 */
async function collectKnownProjectPaths(currentWorkDir?: string): Promise<string[]> {
  const [recentProjectPaths, configuredMcpProjectPaths] = await Promise.all([
    sessionsApi.getRecentProjects(8)
      .then(({ projects }) => projects.map((project) => project.realPath))
      .catch(() => []),
    mcpApi.projectPaths()
      .then(({ projectPaths }) => projectPaths)
      .catch(() => []),
  ])
  return dedupeMcpProjectPaths([
    currentWorkDir,
    ...recentProjectPaths,
    ...configuredMcpProjectPaths,
  ])
}

function isProjectScoped(server: Pick<McpServerRecord, 'scope'>) {
  return server.scope === 'local' || server.scope === 'project'
}

function attachProjectPath(server: McpServerRecord, cwd?: string) {
  if (!isProjectScoped(server)) {
    return {
      ...server,
      projectPath: undefined,
    }
  }

  return {
    ...server,
    projectPath: server.projectPath ?? cwd,
  }
}

function preserveCurrentContextActivity(
  next: McpServerRecord,
  previous: Pick<McpServerRecord, 'activeInCurrentContext'>,
) {
  return {
    ...next,
    activeInCurrentContext:
      next.activeInCurrentContext ?? previous.activeInCurrentContext,
  }
}

function replaceServer(
  servers: McpServerRecord[],
  previous: Pick<McpServerRecord, 'name' | 'scope' | 'projectPath'>,
  next: McpServerRecord,
  cwd?: string,
) {
  const normalizedNext = attachProjectPath(next, cwd)
  const index = servers.findIndex((item) => isSameMcpServer(item, previous))
  if (index === -1) return [...servers, normalizedNext]

  return servers.map((item, itemIndex) => (
    itemIndex === index
      ? {
          ...normalizedNext,
          activeInCurrentContext:
            normalizedNext.activeInCurrentContext ?? item.activeInCurrentContext,
        }
      : item
  ))
}

let fetchServersRequestId = 0

export const useMcpStore = create<McpStore>((set, get) => ({
  servers: [],
  selectedServer: null,
  selectionVersion: 0,
  isLoading: false,
  error: null,

  fetchServers: async (projectPaths, fallbackCwd) => {
    const requestId = ++fetchServersRequestId
    set({ isLoading: true, error: null })
    try {
      const normalizedPaths = dedupeMcpProjectPaths(projectPaths ?? [])
      const contexts = normalizedPaths.length > 0 ? normalizedPaths : [fallbackCwd].filter(Boolean)
      const activeContextKey = mcpProjectPathKey(fallbackCwd)

      const responses = await Promise.all(
        (contexts.length > 0 ? contexts : [undefined]).map(async (cwd) => {
          const response = await mcpApi.list(cwd)
          return response.servers.map((server) => ({
            ...server,
            projectPath:
              server.scope === 'local' || server.scope === 'project'
                ? server.projectPath ?? cwd
                : undefined,
            activeInCurrentContext:
              activeContextKey.length > 0 && mcpProjectPathKey(cwd) === activeContextKey,
          }))
        }),
      )

      const deduped = new Map<string, McpServerRecord>()
      for (const group of responses) {
        for (const server of group) {
          const key = getMcpServerIdentityKey(server)
          const existing = deduped.get(key)
          if (!existing || server.activeInCurrentContext) {
            deduped.set(key, server)
          } else if (server.activeInCurrentContext !== existing.activeInCurrentContext) {
            deduped.set(key, {
              ...existing,
              activeInCurrentContext:
                existing.activeInCurrentContext || server.activeInCurrentContext,
            })
          }
        }
      }

      if (requestId !== fetchServersRequestId) return
      set({ servers: [...deduped.values()], isLoading: false })
    } catch (error) {
      if (requestId !== fetchServersRequestId) return
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load MCP servers',
      })
    }
  },

  fetchServersForKnownProjects: async (currentWorkDir, targetPath) => {
    const requestId = ++fetchServersRequestId
    const projectPaths = await collectKnownProjectPaths(currentWorkDir)
    if (requestId !== fetchServersRequestId) return
    if (targetPath) projectPaths.push(targetPath)
    await get().fetchServers(
      projectPaths.length ? projectPaths : undefined,
      currentWorkDir,
    )
  },

  createServer: async (name, payload, cwd) => {
    const owner = connectionSignal()
    const { selectionVersion } = get()
    const response = await mcpApi.create(name, payload, cwd)
    const created = attachProjectPath(response.server, cwd)
    if (owner.aborted) return created
    set((state) => ({
      servers: [...state.servers, created],
      selectedServer: state.selectionVersion === selectionVersion ? created : state.selectedServer,
      error: null,
    }))
    return created
  },

  updateServer: async (server, payload, cwd) => {
    const owner = connectionSignal()
    const { selectionVersion } = get()
    const previousCwd = isProjectScoped(server) ? server.projectPath : undefined
    const response = await mcpApi.update(server.name, payload, cwd, previousCwd)
    const updated = preserveCurrentContextActivity(
      attachProjectPath(response.server, cwd ?? server.projectPath),
      server,
    )
    if (owner.aborted) return updated
    set((state) => ({
      servers: replaceServer(state.servers, server, updated, cwd ?? server.projectPath),
      selectedServer: state.selectionVersion === selectionVersion && state.selectedServer && isSameMcpServer(state.selectedServer, server)
        ? updated
        : state.selectedServer,
      error: null,
    }))
    return updated
  },

  deleteServer: async (server, cwd) => {
    const owner = connectionSignal()
    const { selectionVersion } = get()
    await mcpApi.remove(server.name, server.scope, cwd)
    if (owner.aborted) return
    set((state) => ({
      servers: state.servers.filter((item) => !isSameMcpServer(item, server)),
      selectedServer:
        state.selectionVersion === selectionVersion && state.selectedServer && isSameMcpServer(state.selectedServer, server)
          ? null
          : state.selectedServer,
      error: null,
    }))
  },

  saveProjectSharing: async (name, payload, currentWorkDir) => {
    const owner = connectionSignal()
    const result = await mcpApi.saveProjectSharing(name, payload)
    if (owner.aborted) return result
    // Read actual files again after partial success too. Never remove or add
    // rows optimistically for targets whose write failed.
    const knownPaths = await collectKnownProjectPaths(currentWorkDir)
    if (owner.aborted) return result
    await get().fetchServers(dedupeMcpProjectPaths([
      ...knownPaths,
      ...payload.targets.map(target => target.projectPath),
      ...get().servers.map(server => server.projectPath),
    ]), currentWorkDir)
    return result
  },

  toggleServer: async (server, cwd, sessionId) => {
    const owner = connectionSignal()
    const response = await mcpApi.toggle(server.name, cwd, sessionId)
    const updated = preserveCurrentContextActivity(
      attachProjectPath(response.server, cwd ?? server.projectPath),
      server,
    )
    const result = { ...response, server: updated }
    if (owner.aborted) return result
    set((state) => ({
      servers: replaceServer(state.servers, server, updated, cwd ?? server.projectPath),
      selectedServer: state.selectedServer && isSameMcpServer(state.selectedServer, server) ? updated : state.selectedServer,
      error: null,
    }))
    return result
  },

  reconnectServer: async (server, cwd, sessionId) => {
    const { servers, selectionVersion } = get()
    const snapshot = servers.find(item => isSameMcpServer(item, server))
    const response = await mcpApi.reconnect(server.name, cwd, sessionId)
    const state = get()
    const current = state.servers.find(item => isSameMcpServer(item, server))
    const updated = preserveCurrentContextActivity(
      attachProjectPath(response.server, cwd ?? server.projectPath),
      current ?? server,
    )
    // A passive probe or the initial list read can replace the row without
    // changing its configuration. Never restore a deleted, moved or edited row.
    const original = snapshot ?? server
    const changed = current !== snapshot && (
      !current || current.enabled !== original.enabled ||
      JSON.stringify(current.config) !== JSON.stringify(original.config)
    )
    if (state.selectionVersion !== selectionVersion || changed || !isSameMcpServer(updated, server)) {
      return { ...response, server: updated, stale: true }
    }
    set((state) => ({
      servers: replaceServer(state.servers, server, updated, cwd ?? server.projectPath),
      selectedServer: state.selectedServer && isSameMcpServer(state.selectedServer, server) ? updated : state.selectedServer,
      error: null,
    }))
    return { ...response, server: updated }
  },

  refreshServerStatus: async (server, cwd) => {
    const owner = connectionSignal()
    const snapshot = get().servers.find((item) => isSameMcpServer(item, server))
    const response = await mcpApi.status(server.name, cwd)
    if (owner.aborted) return server
    const current = get().servers.find((item) => isSameMcpServer(item, server))
    // A toggle, edit, or refresh completed while this probe was in flight.
    // Keep its newer state instead of restoring an old enabled connection.
    if (current !== snapshot) return current ?? server
    const updated = preserveCurrentContextActivity(
      attachProjectPath(response.server, cwd ?? server.projectPath),
      server,
    )
    if (!isSameMcpServer(updated, server)) return current ?? server
    set((state) => ({
      servers: replaceServer(state.servers, server, updated, cwd ?? server.projectPath),
      selectedServer: state.selectedServer && isSameMcpServer(state.selectedServer, server) ? updated : state.selectedServer,
      error: null,
    }))
    return updated
  },

  // Reopening the same row also starts a new editor.
  selectServer: (server) => set(state => ({
    selectedServer: server,
    selectionVersion: state.selectionVersion + 1,
  })),
}))

subscribeConnection(() => {
  // Expire discovery, in-flight lists and the editor even when the same URL returns.
  fetchServersRequestId++
  useMcpStore.setState(state => ({
    servers: [],
    selectedServer: null,
    selectionVersion: state.selectionVersion + 1,
    isLoading: false,
    error: null,
  }))
})
