import { create, type StoreApi } from 'zustand'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { openTargetsApi, type OpenTarget } from '../api/openTargets'
import { readDesktopPreference } from '../lib/legacyPreferenceMigration'

export type { OpenTarget } from '../api/openTargets'

const CLIENT_CACHE_TTL_MS = 60_000

const OPEN_TARGET_PREFERENCES_STORAGE_KEY = 'agentmates-open-target-preferences'

/**
 * Stored as an object from the first version even though it holds one field.
 * Losing it costs nothing — the menu falls back to the first detected editor —
 * but writing a bare string would force a migration the day a second preference
 * shows up, and this shape absorbs that for free.
 */
type OpenTargetPreferences = {
  version: 1
  editorTargetId: string | null
}

const DEFAULT_PREFERENCES: OpenTargetPreferences = { version: 1, editorTargetId: null }

function parseOpenTargetPreferences(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

export function readOpenTargetPreferences(): OpenTargetPreferences {
  try {
    const { current, legacy } = readDesktopPreference(localStorage, OPEN_TARGET_PREFERENCES_STORAGE_KEY)
    const parsed = parseOpenTargetPreferences(current ?? legacy)
    if (parsed?.version !== undefined && parsed.version !== 1) return DEFAULT_PREFERENCES
    return {
      version: 1,
      editorTargetId: typeof parsed?.editorTargetId === 'string' ? parsed.editorTargetId : null,
    }
  } catch {
    // Unavailable, or written by a shape we no longer understand. Either way the
    // preference is regenerable, so a bad read is not worth surfacing.
    return DEFAULT_PREFERENCES
  }
}

function writeOpenTargetPreferences(preferences: OpenTargetPreferences): void {
  try {
    const { current, legacy, writable } = readDesktopPreference(localStorage, OPEN_TARGET_PREFERENCES_STORAGE_KEY)
    if (!writable) return
    const stored = parseOpenTargetPreferences(current ?? legacy)
    if (legacy !== null && !stored) return
    if (stored?.version !== undefined && stored.version !== 1) return
    localStorage.setItem(OPEN_TARGET_PREFERENCES_STORAGE_KEY, JSON.stringify({ ...stored, ...preferences }))
  } catch { /* localStorage unavailable */ }
}

type OpenTargetState = {
  targets: OpenTarget[]
  platform: string | null
  primaryTargetId: string | null
  lastSuccessfulTargetId: string | null
  /**
   * Which editor gets the single slot in the open-with menu. Null means "the
   * first one detected" — a stable answer, unlike the last one used.
   */
  editorTargetId: string | null
  loading: boolean
  error: string | null
  fetchedAt: number
  ensureTargets: () => Promise<void>
  refreshTargets: () => Promise<void>
  getTargetsForPath: (path: string) => Promise<OpenTarget[]>
  openTarget: (targetId: string, path: string) => Promise<void>
  setEditorTargetId: (targetId: string | null) => void
}

function choosePrimaryTarget(targets: OpenTarget[], apiPrimary: string | null, lastSuccessful: string | null) {
  if (lastSuccessful && targets.some((target) => target.id === lastSuccessful)) return lastSuccessful
  if (apiPrimary && targets.some((target) => target.id === apiPrimary)) return apiPrimary
  return targets[0]?.id ?? null
}

export const useOpenTargetStore = create<OpenTargetState>((set, _get, store) => {
  // The editor preference belongs to the user. Discovery and menu callbacks
  // belong to one connection, even if a reconnect uses the same address.
  subscribeConnection(() => set(forConnection(store)))
  return {
    ...forConnection(store),
    editorTargetId: readOpenTargetPreferences().editorTargetId,
    setEditorTargetId: (targetId) => {
      writeOpenTargetPreferences({ version: 1, editorTargetId: targetId })
      set({ editorTargetId: targetId })
    },
  }
})

function forConnection(store: StoreApi<OpenTargetState>): Omit<OpenTargetState, 'editorTargetId' | 'setEditorTargetId'> {
  const owner = connectionSignal()
  let latestDiscovery = 0
  let latestOpen = 0

  async function refreshTargets(recovery?: { sequence: number; message: string }) {
    if (owner.aborted) return
    const sequence = ++latestDiscovery
    const current = () => !owner.aborted && sequence === latestDiscovery
    function finish(update: Partial<OpenTargetState>) {
      if (!current()) return
      // A subsequent open supersedes the previous failure's recovery as well.
      if (recovery && recovery.sequence !== latestOpen) {
        store.setState({ loading: false })
        return
      }
      store.setState({ ...update, loading: false, error: recovery?.message ?? update.error ?? null })
    }

    store.setState({ loading: true, error: null })
    if (!current()) return
    try {
      const result = await openTargetsApi.list()
      const primaryTargetId = choosePrimaryTarget(
        result.targets,
        result.primaryTargetId,
        store.getState().lastSuccessfulTargetId,
      )
      finish({
        targets: result.targets,
        platform: result.platform,
        primaryTargetId,
        fetchedAt: Date.now(),
      })
    } catch (error) {
      finish({ fetchedAt: 0, error: error instanceof Error ? error.message : String(error) })
    }
  }

  return {
    targets: [],
    platform: null,
    primaryTargetId: null,
    lastSuccessfulTargetId: null,
    loading: false,
    error: null,
    fetchedAt: 0,

    ensureTargets: async () => {
      if (owner.aborted) return
      const { loading, fetchedAt } = store.getState()
      if (!loading) {
        if (fetchedAt > 0 && Date.now() - fetchedAt < CLIENT_CACHE_TTL_MS) return
        void refreshTargets()
      }
      // Follow the current load even when a manual refresh replaces its GET.
      if (owner.aborted || !store.getState().loading) return
      await new Promise<void>(resolve => {
        const unsubscribe = store.subscribe(state => {
          if (state.loading && !owner.aborted) return
          unsubscribe()
          resolve()
        })
      })
    },
    refreshTargets: () => refreshTargets(),

    getTargetsForPath: async (path) => {
      owner.throwIfAborted()
      const result = await openTargetsApi.listForPath(path)
      owner.throwIfAborted()
      return result.targets
    },

    openTarget: async (targetId, path) => {
      owner.throwIfAborted()
      const sequence = ++latestOpen
      const current = () => !owner.aborted && sequence === latestOpen
      try {
        await openTargetsApi.open(targetId, path)
        if (current()) store.setState({ lastSuccessfulTargetId: targetId, primaryTargetId: targetId, error: null })
      } catch (error) {
        if (current()) {
          await refreshTargets({ sequence, message: error instanceof Error ? error.message : String(error) })
        }
        throw error
      }
    },
  }
}

/** Called after persistence migrations, before the app renders. */
export function initializeOpenTargetPreferences(): void {
  useOpenTargetStore.setState({ editorTargetId: readOpenTargetPreferences().editorTargetId })
}
