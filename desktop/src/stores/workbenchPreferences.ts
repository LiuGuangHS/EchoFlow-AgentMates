import { create } from 'zustand'
import { canWriteDesktopPreferences } from '../lib/legacyPreferenceMigration'

type WorkbenchPreferences = {
  sidebarPosition: 'left' | 'right'
  activityDisplay: 'compact' | 'detailed'
  fileLinkAction: 'auto' | 'preview' | 'system'
  promptHistoryArrows: boolean
  completionSound: boolean
}

const keys = {
  sidebarPosition: 'echoflow-sidebar-position',
  activityDisplay: 'echoflow-activity-display',
  fileLinkAction: 'echoflow-file-link-action',
  promptHistoryArrows: 'echoflow-prompt-history-arrows',
  completionSound: 'echoflow-completion-sound',
}

function read(key: keyof WorkbenchPreferences) {
  try {
    return localStorage.getItem(keys[key])
  } catch {
    return null
  }
}

function load(): WorkbenchPreferences {
  const fileLinkAction = read('fileLinkAction')
  return {
    fileLinkAction: fileLinkAction === 'preview' || fileLinkAction === 'system' ? fileLinkAction : 'auto',
    sidebarPosition: read('sidebarPosition') === 'right' ? 'right' : 'left',
    activityDisplay: read('activityDisplay') === 'detailed' ? 'detailed' : 'compact',
    promptHistoryArrows: read('promptHistoryArrows') !== 'false',
    completionSound: read('completionSound') === 'true',
  }
}

export const useWorkbenchPreferences = create<WorkbenchPreferences>(() => load())

export function setWorkbenchPreference<K extends keyof WorkbenchPreferences>(key: K, value: WorkbenchPreferences[K]) {
  useWorkbenchPreferences.setState({ [key]: value })
  try {
    if (!canWriteDesktopPreferences(localStorage)) return
    localStorage.setItem(keys[key], String(value))
  } catch {
    // A browser can deny storage while allowing a per-window preference.
  }
}

export function watchWorkbenchPreferences() {
  const names = Object.keys(keys) as (keyof WorkbenchPreferences)[]
  const sync = (event: StorageEvent) => {
    if (event.key === null) {
      useWorkbenchPreferences.setState(load())
      return
    }
    // Other keys may have window-only values after a rejected write.
    const name = names.find(name => keys[name] === event.key)
    if (!name) return
    const current = load()
    // A delayed off event must still retire in-flight reads, even when the
    // same or a different window has already turned history back on.
    if (name === 'promptHistoryArrows' && event.newValue === 'false' && current.promptHistoryArrows) {
      useWorkbenchPreferences.setState({ promptHistoryArrows: false })
    }
    useWorkbenchPreferences.setState({ [name]: current[name] })
  }
  window.addEventListener('storage', sync)
  return () => window.removeEventListener('storage', sync)
}
