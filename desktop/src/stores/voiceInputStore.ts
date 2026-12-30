import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import {
  voiceApi,
  type VoiceCatalog,
  type VoiceCorrectionTarget,
  type VoicePreferences,
  type VoiceProviderStatus,
} from '@/api/voice'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'

const POLL_INTERVAL_MS = 500
// A blip must not freeze the progress of a download the server is still running.
const MAX_CONSECUTIVE_POLL_FAILURES = 3
const TERMINAL_PHASES = new Set(['ready', 'failed', 'cancelled', 'unprepared'])
const CORRECTION_FIELDS: ReadonlyArray<keyof VoicePreferences> = [
  'correctionEnabled',
  'correctionProviderId',
  'correctionModelId',
]

type VoiceInputState = {
  catalog: VoiceCatalog | null
  loading: boolean
  error: string | null
  /** Loads the catalog once; safe to call from every consumer. */
  loadCatalog: (options?: { force?: boolean }) => Promise<void>
  updatePreferences: (patch: Partial<VoicePreferences>) => Promise<void>
  /** Starts (or joins) a download and polls until it reaches a terminal phase. */
  prepare: (providerId: string) => Promise<void>
  cancelPrepare: (providerId: string) => Promise<void>
  removeAssets: (providerId: string) => Promise<void>
}

function replaceProvider(catalog: VoiceCatalog | null, status: VoiceProviderStatus): VoiceCatalog | null {
  if (!catalog) return catalog
  return {
    ...catalog,
    providers: catalog.providers.map(item => item.info.id === status.info.id ? status : item),
  }
}

export const useVoiceInputStore = create<VoiceInputState>((set, get) => {
  let catalogLoad: Promise<void> | null = null
  let catalogRefreshRequested = false
  const polls = new Map<string, { timer: ReturnType<typeof setTimeout> }>()

  // A replacement host can use the same provider IDs. Its first catalog read
  // must start immediately, even if the retired host has not replied.
  subscribeConnection(() => {
    for (const poll of polls.values()) clearTimeout(poll.timer)
    polls.clear()
    catalogLoad = null
    catalogRefreshRequested = false
    set({ catalog: null, loading: false, error: null })
  })

  const stopPolling = (providerId: string) => {
    const poll = polls.get(providerId)
    if (poll) clearTimeout(poll.timer)
    polls.delete(providerId)
  }

  const poll = (providerId: string, owner: AbortSignal) => {
    if (owner.aborted) return
    stopPolling(providerId)
    // Cancelling or restarting a download also retires its in-flight status read.
    const current = () => !owner.aborted && polls.get(providerId) === task
    let failures = 0
    const tick = async () => {
      if (!current()) return
      try {
        const status = await voiceApi.providerStatus(providerId)
        if (!current()) return
        failures = 0
        if (TERMINAL_PHASES.has(status.preparation.phase)) stopPolling(providerId)
        set(state => ({ catalog: replaceProvider(state.catalog, status) }))
      } catch (error) {
        if (!current()) return
        failures += 1
        if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          stopPolling(providerId)
          set({ error: String(error) })
        }
      }
      if (current()) task.timer = setTimeout(tick, POLL_INTERVAL_MS)
    }
    const task = { timer: setTimeout(tick, POLL_INTERVAL_MS) }
    polls.set(providerId, task)
  }

  async function updateModel(action: 'prepare' | 'cancelPrepare' | 'removeAssets', providerId: string) {
    const owner = connectionSignal()
    if (action !== 'prepare') stopPolling(providerId)
    try {
      const status = await voiceApi[action](providerId)
      if (owner.aborted) return
      set(state => ({
        catalog: replaceProvider(state.catalog, status),
        error: action === 'cancelPrepare' ? state.error : null,
      }))
      if (action === 'prepare' && !TERMINAL_PHASES.has(status.preparation.phase)) poll(providerId, owner)
    } catch (error) {
      if (!owner.aborted) set({ error: String(error) })
    }
  }

  return {
    catalog: null,
    loading: false,
    error: null,

    loadCatalog: async (options) => {
      if (catalogLoad) {
        // A forced read must start after the active request, which may have
        // captured the server state before the caller's change.
        if (options?.force) catalogRefreshRequested = true
        return catalogLoad
      }
      if (get().catalog && !options?.force) return
      const owner = connectionSignal()
      set({ loading: true })
      catalogLoad = (async () => {
        try {
          do {
            catalogRefreshRequested = false
            try {
              const catalog = await voiceApi.catalog()
              // Do not publish a superseded snapshot or restart its poll loops.
              if (owner.aborted || catalogRefreshRequested) continue
              set({ catalog, error: null })
              // Only the desktop manages downloads. The phone reads the catalog alone.
              if (isPhoneWorkspaceMode()) continue
              // Resume progress display if the server is already downloading.
              for (const provider of catalog.providers) {
                if (provider.preparation.phase === 'downloading' || provider.preparation.phase === 'verifying') {
                  poll(provider.info.id, owner)
                }
              }
            } catch (error) {
              if (!owner.aborted && !catalogRefreshRequested) set({ error: String(error) })
            }
          } while (!owner.aborted && catalogRefreshRequested)
        } finally {
          if (!owner.aborted) {
            catalogLoad = null
            set({ loading: false })
          }
        }
      })()
      return catalogLoad
    },

    updatePreferences: async (patch) => {
      const owner = connectionSignal()
      const { preferences } = await voiceApi.updatePreferences(patch)
      if (owner.aborted) return
      set(state => ({ catalog: state.catalog ? { ...state.catalog, preferences } : state.catalog }))
      // The server resolves which model correction will use; a changed choice
      // (or switching it on) has to be read back rather than guessed here.
      if (owner.aborted || !CORRECTION_FIELDS.some(field => field in patch)) return
      try {
        const { correction } = await voiceApi.catalog()
        if (owner.aborted) return
        set(state => ({ catalog: state.catalog ? { ...state.catalog, correction } : state.catalog }))
      } catch {
        // Keep the previous resolution; the next catalog load corrects it.
      }
    },

    prepare: providerId => updateModel('prepare', providerId),
    cancelPrepare: providerId => updateModel('cancelPrepare', providerId),
    removeAssets: providerId => updateModel('removeAssets', providerId),
  }
})

/** The provider the user selected, or undefined before the catalog loads. */
export function selectActiveVoiceProvider(state: Pick<VoiceInputState, 'catalog'>): VoiceProviderStatus | undefined {
  const catalog = state.catalog
  return catalog?.providers.find(item => item.info.id === catalog.preferences.providerId)
}

/** True when the composer should offer the dictation button as usable. */
export function selectVoiceInputReady(state: Pick<VoiceInputState, 'catalog'>): boolean {
  const catalog = state.catalog
  if (!catalog?.supported || !catalog.preferences.enabled) return false
  return selectActiveVoiceProvider(state)?.preparation.phase === 'ready'
}

/**
 * The model AI correction will call after each dictation, or null when
 * correction is off or has nothing usable to call. Older catalogs (and test
 * fixtures written before correction existed) carry no `correction` block.
 */
export function selectVoiceCorrectionTarget(state: Pick<VoiceInputState, 'catalog'>): VoiceCorrectionTarget | null {
  const catalog = state.catalog
  if (!catalog?.preferences.correctionEnabled) return null
  return (catalog.correction as VoiceCatalog['correction'] | undefined)?.target ?? null
}

/**
 * Switched on, but the model cannot transcribe yet: never downloaded, still
 * downloading, failed, or removed. The composer keeps the microphone and sends
 * the user to the download instead of recording.
 */
export function selectVoiceInputNeedsModel(state: Pick<VoiceInputState, 'catalog'>): boolean {
  const catalog = state.catalog
  if (!catalog?.supported || !catalog.preferences.enabled) return false
  return selectActiveVoiceProvider(state)?.preparation.phase !== 'ready'
}
