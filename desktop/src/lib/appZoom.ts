import { getDesktopHost } from './desktopHost'
import { readDesktopPreference } from './legacyPreferenceMigration'
import {
  APP_ZOOM_STORAGE_KEY,
  DEFAULT_APP_ZOOM,
  LEGACY_UI_ZOOM_STORAGE_KEY,
  normalizeAppZoomLevel,
  type AppZoomAction,
} from './appZoomLevel'

export * from './appZoomLevel'

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type KeyboardShortcutInput = Pick<KeyboardEvent, 'altKey' | 'code' | 'ctrlKey' | 'key' | 'metaKey'>

function getDefaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export function readStoredAppZoomLevel(storage: StorageLike | null = getDefaultStorage()): number {
  if (!storage) return DEFAULT_APP_ZOOM
  try {
    const { current, legacy } = readDesktopPreference(storage, APP_ZOOM_STORAGE_KEY)
    const stored = current ?? legacy
    if (stored !== null) return normalizeAppZoomLevel(stored)
    return normalizeAppZoomLevel(storage.getItem(LEGACY_UI_ZOOM_STORAGE_KEY))
  } catch {
    return DEFAULT_APP_ZOOM
  }
}

function persistAppZoomLevel(level: number, storage: StorageLike | null = getDefaultStorage()) {
  if (!storage) return
  try {
    if (!readDesktopPreference(storage, APP_ZOOM_STORAGE_KEY).writable) return
    storage.setItem(APP_ZOOM_STORAGE_KEY, String(level))
  } catch {
    // localStorage can be unavailable in hardened browser contexts.
  }
}

function setCssAppZoomMode(level: number, mode: 'css' | 'native') {
  if (typeof document === 'undefined') return
  document.documentElement.style.setProperty('--app-zoom', String(level))
  document.documentElement.setAttribute('data-app-zoom-mode', mode)
  document.documentElement.setAttribute('data-app-zoom-percent', String(Math.round(level * 100)))
  document.body?.style.setProperty('zoom', mode === 'css' ? String(level) : '')
}

async function trySetNativeAppZoom(level: number): Promise<boolean> {
  const host = getDesktopHost()
  if (!host.capabilities.zoom) return false
  try {
    await host.zoom.set(level)
    setCssAppZoomMode(level, 'native')
    return true
  } catch {
    return false
  }
}

export async function applyAppZoomLevel(
  input: number,
  options: { persist?: boolean } = {},
): Promise<number> {
  const level = normalizeAppZoomLevel(input)
  if (options.persist !== false) {
    persistAppZoomLevel(level)
  }

  const nativeApplied = await trySetNativeAppZoom(level)
  if (!nativeApplied) {
    setCssAppZoomMode(level, 'css')
  }

  return level
}

export function getAppZoomKeyboardAction(
  event: KeyboardShortcutInput,
  platform: string = typeof navigator === 'undefined' ? '' : navigator.platform,
): AppZoomAction | null {
  if (event.altKey) return null
  const isMac = /mac/i.test(platform)
  const hasPrimaryModifier = isMac ? event.metaKey : event.ctrlKey
  if (!hasPrimaryModifier) return null

  const key = event.key.toLowerCase()
  if (key === '+' || key === '=' || event.code === 'Equal' || event.code === 'NumpadAdd') {
    return 'in'
  }
  if (key === '-' || event.code === 'Minus' || event.code === 'NumpadSubtract') {
    return 'out'
  }
  if (key === '0' || event.code === 'Digit0' || event.code === 'Numpad0') {
    return 'reset'
  }
  return null
}

export function initializeAppZoom(): Promise<number> {
  return applyAppZoomLevel(readStoredAppZoomLevel(), { persist: false })
}
