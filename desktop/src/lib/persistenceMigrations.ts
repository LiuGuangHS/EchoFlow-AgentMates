import {
  CURRENT_DESKTOP_PERSISTENCE,
  getLegacyDesktopStorageKeys,
  LEGACY_DESKTOP_STORAGE_SOURCE_MAP,
  LEGACY_PERSISTENCE_VERSION_KEYS,
} from '../../../src/shared/brandCompatibility'
import { DARK_THEME_MODES, LIGHT_THEME_MODES, THEME_MODES } from '../types/settings'
import { migrateLegacyLocalePreference } from '../i18n/locale'
import {
  WORKSPACE_STORAGE_KEY,
  WORKSPACE_STORAGE_VERSION,
} from './workspace/storageKey'
import {
  APP_ZOOM_STORAGE_KEY,
  LEGACY_UI_ZOOM_STORAGE_KEY,
  isValidStoredAppZoomLevel,
  normalizeAppZoomLevel,
} from './appZoomLevel'

import { CHAT_APPEARANCE_STORAGE_KEY, CHAT_APPEARANCE_VERSION, migrateChatAppearance } from './chatAppearance'
import { PREVENT_SLEEP_STORAGE_KEY } from './preventSleepPreference'
import { tabExtensions, unsupportedTabLayout } from './tabBehavior'
import {
  THEME_STORAGE_KEY as CURRENT_THEME_STORAGE_KEY,
  FOLLOW_SYSTEM_THEME_STORAGE_KEY as CURRENT_FOLLOW_SYSTEM_THEME_STORAGE_KEY,
  LIGHT_THEME_STORAGE_KEY as CURRENT_LIGHT_THEME_STORAGE_KEY,
  DARK_THEME_STORAGE_KEY as CURRENT_DARK_THEME_STORAGE_KEY,
  THEME_MIRROR_KEYS,
  THEME_PREFERENCES_STORAGE_KEY,
  readThemeSnapshot,
} from '../theme/systemAppearance'

import {
  CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION,
  DESKTOP_PERSISTENCE_VERSION_KEY,
  canWriteDesktopPreferences,
  copyLegacyPreference,
  isSupportedDesktopSchema,
  LegacyCopyBlockedError,
  readDesktopPersistenceVersion,
  readDesktopPreference,
  readFirstLegacy,
} from './legacyPreferenceMigration'

export { CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION, DESKTOP_PERSISTENCE_VERSION_KEY }

type DesktopMigrationReport = {
  status: 'completed' | 'blocked' | 'unsupported'
  migratedKeys: string[]
  unchangedKeys: string[]
  unsupportedKeys: string[]
  failedKeys: string[]
  blockedKeys: string[]
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const TAB_STORAGE_KEY = 'agentmates-open-tabs'
const SESSION_RUNTIME_STORAGE_KEY = 'agentmates-session-runtime'
const LOCALE_STORAGE_KEY = 'agentmates-locale'
const SIDEBAR_WIDTH_STORAGE_KEY = 'agentmates-sidebar-width'
const OPEN_TARGET_PREFERENCES_STORAGE_KEY = 'agentmates-open-target-preferences'
// Schema 6 retired the standalone Trace page: its list tab, its per-session
// tabs and its Settings rail entry. Per-session traces now live in the chat's
// 轨迹 view, so a trace tab reopens as that session's chat tab.
const LEGACY_TRACE_LIST_TAB_ID = '__traces__'
const LEGACY_TRACE_TAB_PREFIX = '__trace__'
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const PERSISTED_SPECIAL_TAB_TYPES = ['settings', 'scheduled', 'market', 'connectors'] as const
const PERSISTED_SPECIAL_TAB_IDS: Record<(typeof PERSISTED_SPECIAL_TAB_TYPES)[number], string> = {
  settings: '__settings__',
  scheduled: '__scheduled__',
  market: '__market__',
  connectors: '__connectors__',
}
const SUPPORTED_LOCALES = ['en', 'zh', 'zh-TW', 'jp', 'kr']
const WORKSPACE_PERSISTED_TAB_KINDS = ['file', 'browser', 'review', 'terminal']

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isPersistedSpecialTabType(value: unknown): value is (typeof PERSISTED_SPECIAL_TAB_TYPES)[number] {
  return typeof value === 'string' && (PERSISTED_SPECIAL_TAB_TYPES as readonly string[]).includes(value)
}

function getPersistedSpecialTabType(tab: Record<string, unknown>): (typeof PERSISTED_SPECIAL_TAB_TYPES)[number] | null {
  if (tab.sessionId === '__settings__') return 'settings'
  if (tab.sessionId === '__scheduled__') return 'scheduled'
  if (tab.sessionId === '__connectors__') return 'market'
  if (tab.sessionId === '__market__') return 'market'
  return isPersistedSpecialTabType(tab.type) ? tab.type === 'connectors' ? 'market' : tab.type : null
}

function isLegacyTraceListTab(tab: Record<string, unknown>): boolean {
  return tab.sessionId === LEGACY_TRACE_LIST_TAB_ID || tab.type === 'traces'
}

function isLegacyTraceTab(tab: Record<string, unknown>): boolean {
  return tab.type === 'trace' || String(tab.sessionId).startsWith(LEGACY_TRACE_TAB_PREFIX)
}

/** The session a retired per-session trace tab pointed at, or null. */
function getLegacyTraceSessionId(tab: Record<string, unknown>): string | null {
  if (!isLegacyTraceTab(tab)) return null
  const sessionId = String(tab.sessionId)
  const traced = typeof tab.traceSessionId === 'string' && tab.traceSessionId
    ? tab.traceSessionId
    : sessionId.slice(LEGACY_TRACE_TAB_PREFIX.length)
  return traced && !traced.startsWith(LEGACY_TRACE_TAB_PREFIX) ? traced : null
}

function writeJson(storage: StorageLike, key: string, value: unknown): void {
  storage.setItem(key, JSON.stringify(value))
}

class UnsupportedSessionPreference extends Error {}

function isStoredTab(tab: unknown): tab is Record<string, unknown> {
  return isRecord(tab) && typeof tab.sessionId === 'string' && typeof tab.title === 'string'
}

function isStoredSelection(selection: unknown): boolean {
  return isRecord(selection) && typeof selection.modelId === 'string' &&
    (selection.providerId === null || typeof selection.providerId === 'string') &&
    (selection.effortLevel === undefined ||
      (typeof selection.effortLevel === 'string' && EFFORT_LEVELS.includes(selection.effortLevel)))
}

function parseSessionPreference(raw: string, key: string, protectInvalid: (value: unknown) => boolean): unknown {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = null }
  if (unsupportedTabLayout(parsed)) throw new UnsupportedSessionPreference(key)
  const tabs = isRecord(parsed) ? parsed.openTabs : parsed
  const valid = key === TAB_STORAGE_KEY
    ? Array.isArray(tabs) && tabs.every(isStoredTab)
    : isRecord(parsed) && Object.values(parsed).every(isStoredSelection)
  if (!valid && protectInvalid(parsed)) throw new LegacyCopyBlockedError(`Invalid preference for ${key}`)
  return parsed
}

function readLegacySessionPreference(storage: Pick<Storage, 'getItem'>, key: string): string | null {
  const sources = getLegacyDesktopStorageKeys(key)
  for (const source of sources) {
    const raw = storage.getItem(source)
    if (raw === null) continue
    const parsed = parseSessionPreference(raw, key, value => source === sources[0] || value !== null)
    return parsed === null ? null : raw
  }
  return null
}

export function readSessionRuntimePreference(storage: Pick<Storage, 'getItem'>) {
  return readDesktopPreference(storage, SESSION_RUNTIME_STORAGE_KEY, readLegacySessionPreference)
}

export function readTabLayoutPreference(storage: Pick<Storage, 'getItem'>) {
  try {
    return readDesktopPreference(storage, TAB_STORAGE_KEY, readLegacySessionPreference)
  } catch (error) {
    // A newer legacy layout is read-only here. Startup migration still reports the unsupported key.
    if (error instanceof UnsupportedSessionPreference) {
      return { current: null, legacy: null, writable: false }
    }
    throw error
  }
}

function migrateTabs(storage: StorageLike, report: DesktopMigrationReport, phoneWorkspace: boolean): void {
  const raw = storage.getItem(TAB_STORAGE_KEY)
  if (raw === null) return
  const parsed = parseSessionPreference(raw, TAB_STORAGE_KEY, () => readFirstLegacy(storage, TAB_STORAGE_KEY) !== null)
  // Closing the last tab writes a valid empty layout, also consumed by cold validation.
  if (isRecord(parsed) && Array.isArray(parsed.openTabs) && !parsed.openTabs.length && parsed.activeTabId === null) return
  const rawTabs = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.openTabs)
      ? parsed.openTabs
      : []
  const openTabs = rawTabs
    .filter(isStoredTab)
    .filter((tab) => tab.type !== 'terminal' && !String(tab.sessionId).startsWith('__terminal__'))
    .filter((tab) => !isLegacyTraceListTab(tab))
    .filter((tab) => !isLegacyTraceTab(tab) || getLegacyTraceSessionId(tab) !== null)
    .map((tab) => {
      const specialType = getPersistedSpecialTabType(tab)
      const tracedSessionId = getLegacyTraceSessionId(tab)
      return {
        ...tabExtensions(tab),
        sessionId: specialType
          ? PERSISTED_SPECIAL_TAB_IDS[specialType]
          : tracedSessionId ?? tab.sessionId as string,
        title: tab.title as string,
        type: specialType ?? 'session',
      }
    })
    .filter((tab, index, tabs) => tabs.findIndex(other => other.sessionId === tab.sessionId) === index)
  const legacyActive = isRecord(parsed) ? rawTabs.find(tab => isRecord(tab) && tab.sessionId === parsed.activeTabId) : undefined
  const activeType = isRecord(legacyActive) ? getPersistedSpecialTabType(legacyActive) : null
  const activeTracedSessionId = isRecord(parsed) && typeof parsed.activeTabId === 'string'
    ? getLegacyTraceSessionId(isRecord(legacyActive) ? legacyActive : { sessionId: parsed.activeTabId })
    : null
  const normalizedActive = activeType
    ? PERSISTED_SPECIAL_TAB_IDS[activeType]
    : activeTracedSessionId ?? (isRecord(parsed) ? parsed.activeTabId : null)
  // A phone can keep tabs open behind Home. Legacy arrays never recorded that choice.
  const explicitHome = phoneWorkspace && isRecord(parsed) && parsed.activeTabId === null
  const fallback = explicitHome ? null : openTabs[0]?.sessionId ?? null
  const activeTabId =
    isRecord(parsed) &&
    typeof normalizedActive === 'string' &&
    openTabs.some((tab) => tab.sessionId === normalizedActive)
      ? normalizedActive
      : fallback

  const layout = isRecord(parsed) ? parsed : {}
  const hasExtensions = Object.keys(layout).some(key => key !== 'openTabs' && key !== 'activeTabId')
  if (openTabs.length === 0 && !hasExtensions) {
    storage.removeItem(TAB_STORAGE_KEY)
  } else {
    const next = JSON.stringify({ ...layout, openTabs, activeTabId })
    if (raw === next) return
    storage.setItem(TAB_STORAGE_KEY, next)
  }
  report.migratedKeys.push(TAB_STORAGE_KEY)
}

function migrateActiveSettingsTab(storage: StorageLike, report: DesktopMigrationReport): void {
  // Schema 6 rewrote a persisted 'trace' Settings selection to 'general' when
  // the standalone Trace page was retired. The Trace section is restored and
  // 'trace' is a valid SettingsTab again, so leave the stored value untouched —
  // otherwise a user's chosen section is silently lost on every startup.
  // The step keeps its slot (and its key/params) for older installs.
  void storage
  void report
}

function migrateSessionRuntime(storage: StorageLike, report: DesktopMigrationReport): void {
  const raw = storage.getItem(SESSION_RUNTIME_STORAGE_KEY)
  if (raw === null) return
  const parsed = parseSessionPreference(raw, SESSION_RUNTIME_STORAGE_KEY, () => readFirstLegacy(storage, SESSION_RUNTIME_STORAGE_KEY) !== null)
  if (!isRecord(parsed)) {
    storage.removeItem(SESSION_RUNTIME_STORAGE_KEY)
    report.migratedKeys.push(SESSION_RUNTIME_STORAGE_KEY)
    return
  }

  if (Object.keys(parsed).length === 0) return
  const next = Object.fromEntries(
    Object.entries(parsed).filter(([, selection]) => isStoredSelection(selection)),
  )

  if (Object.keys(next).length === 0) {
    storage.removeItem(SESSION_RUNTIME_STORAGE_KEY)
    report.migratedKeys.push(SESSION_RUNTIME_STORAGE_KEY)
  } else {
    const serialized = JSON.stringify(next)
    if (raw !== serialized) {
      storage.setItem(SESSION_RUNTIME_STORAGE_KEY, serialized)
      report.migratedKeys.push(SESSION_RUNTIME_STORAGE_KEY)
    }
  }

}

/**
 * The 「纸 · 墨 · 印」 redesign replaced three theme keys with six.
 *
 * `light` was the warm workspace, labelled 经典暖色 in the picker, so it lands
 * on `warm-classic` — the palette carrying the same name. Without this it
 * would fail the enum check and silently reset those users to the default,
 * which reads as "the app forgot my theme" rather than as a rename.
 */
const RENAMED_THEMES: Record<string, string> = {
  light: 'warm-classic',
}

/**
 * Rename-aware normalization for any key holding a theme name. The applied
 * theme is not the only one: following the system stores a preference per
 * ground, and those hold theme names too, so a rename has to reach them or
 * the preference silently resets.
 */
function migrateThemeKey(
  storage: StorageLike,
  key: string,
  allowedValues: readonly string[],
  report: DesktopMigrationReport,
): void {
  const stored = storage.getItem(key)
  const renamed = stored === null ? null : RENAMED_THEMES[stored]
  if (renamed && allowedValues.includes(renamed)) {
    storage.setItem(key, renamed)
    report.migratedKeys.push(key)
    return
  }
  normalizeEnumKey(storage, key, [...allowedValues], report)
}

/**
 * Schema 2 introduced the unified workspace store. Schema 3 adds review viewed
 * paths and the turn checkpoint index to its descriptors. Old workspaces keep
 * their tabs, including the Files picker whose path is deliberately empty.
 *
 * Terminal descriptors are the reason this cannot be left to the hydrator
 * alone: a stale entry carrying a live-looking runtime id is exactly the shape
 * that would make a restored shell look like a running process.
 */
function migrateWorkspaceState(storage: StorageLike, report: DesktopMigrationReport): void {
  const raw = storage.getItem(WORKSPACE_STORAGE_KEY)
  if (!raw) return

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    storage.removeItem(WORKSPACE_STORAGE_KEY)
    report.migratedKeys.push(WORKSPACE_STORAGE_KEY)
    return
  }
  if (isRecord(parsed) && parsed.version !== 1 && parsed.version !== WORKSPACE_STORAGE_VERSION) {
    // A newer build wrote this. The hydrator already refuses a version it
    // does not know, so leave the entry alone — deleting it would mean that
    // downgrading once, briefly, permanently discards the workspace the newer
    // build is still using.
    report.unsupportedKeys.push(WORKSPACE_STORAGE_KEY)
    return
  }
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
    storage.removeItem(WORKSPACE_STORAGE_KEY)
    report.migratedKeys.push(WORKSPACE_STORAGE_KEY)
    return
  }

  let changed = parsed.version !== WORKSPACE_STORAGE_VERSION
  const sessions: Record<string, unknown> = {}
  for (const [sessionId, value] of Object.entries(parsed.sessions)) {
    if (!isRecord(value) || !Array.isArray(value.tabs)) {
      changed = true
      continue
    }
    const tabs = value.tabs.filter((tab) =>
      isRecord(tab) &&
      typeof tab.id === 'string' &&
      // Anything naming a host resource is stale by definition once the
      // process that owned it is gone.
      !('runtimeId' in tab) &&
      !('browserTabId' in tab) &&
      WORKSPACE_PERSISTED_TAB_KINDS.includes(tab.kind as string))
      .map((tab) => parsed.version === 1 && tab.kind === 'review'
        ? { ...tab, viewedPaths: [] }
        : tab)
    if (tabs.length !== value.tabs.length) changed = true
    if (tabs.length === 0) {
      changed = true
      continue
    }
    sessions[sessionId] = { ...value, tabs }
  }

  // Panel sizes and extensions belong to the workspace even with no saved tabs.
  if (changed) {
    writeJson(storage, WORKSPACE_STORAGE_KEY, { ...parsed, version: WORKSPACE_STORAGE_VERSION, sessions })
    report.migratedKeys.push(WORKSPACE_STORAGE_KEY)
  }

}

function normalizeEnumKey(
  storage: StorageLike,
  key: string,
  allowedValues: string[],
  report: DesktopMigrationReport,
): void {
  const value = storage.getItem(key)
  if (value !== null && !allowedValues.includes(value)) {
    storage.removeItem(key)
    report.migratedKeys.push(key)
  }
}

function normalizeAppZoomKey(storage: StorageLike, report: DesktopMigrationReport): void {
  const value = storage.getItem(APP_ZOOM_STORAGE_KEY)
  if (!isValidStoredAppZoomLevel(value)) {
    storage.removeItem(APP_ZOOM_STORAGE_KEY)
    report.migratedKeys.push(APP_ZOOM_STORAGE_KEY)
  }

  const currentValue = storage.getItem(APP_ZOOM_STORAGE_KEY)
  const legacyValue = storage.getItem(LEGACY_UI_ZOOM_STORAGE_KEY)
  if (currentValue === null && legacyValue !== null && isValidStoredAppZoomLevel(legacyValue)) {
    storage.setItem(APP_ZOOM_STORAGE_KEY, String(normalizeAppZoomLevel(legacyValue)))
    report.migratedKeys.push(APP_ZOOM_STORAGE_KEY)
  }
  if (legacyValue !== null) {
    storage.removeItem(LEGACY_UI_ZOOM_STORAGE_KEY)
    report.migratedKeys.push(LEGACY_UI_ZOOM_STORAGE_KEY)
  }
}

const schemaKeys = new Set<string>([DESKTOP_PERSISTENCE_VERSION_KEY, ...LEGACY_PERSISTENCE_VERSION_KEYS])

function schemaBlocked(report: DesktopMigrationReport): boolean {
  return report.unsupportedKeys.includes(DESKTOP_PERSISTENCE_VERSION_KEY) ||
    report.blockedKeys.includes(DESKTOP_PERSISTENCE_VERSION_KEY)
}

function guardMigrationStorage(source: StorageLike, report: DesktopMigrationReport): StorageLike {
  // Copy and theme helpers can catch a failed schema read. Keep the first failure
  // for this launch so even a transient error stops all subsequent mutations.
  function getItem(key: string): string | null {
    if (schemaBlocked(report)) throw new LegacyCopyBlockedError('Desktop schema unavailable')
    if (!schemaKeys.has(key)) return source.getItem(key)
    try {
      const version = source.getItem(key)
      if (isSupportedDesktopSchema(version)) return version
      report.unsupportedKeys.push(DESKTOP_PERSISTENCE_VERSION_KEY)
    } catch {
      report.failedKeys.push(DESKTOP_PERSISTENCE_VERSION_KEY)
      report.blockedKeys.push(DESKTOP_PERSISTENCE_VERSION_KEY)
    }
    throw new LegacyCopyBlockedError('Desktop schema unavailable')
  }

  return {
    getItem,
    setItem(key, value) {
      readDesktopPersistenceVersion({ getItem })
      source.setItem(key, value)
    },
    removeItem(key) {
      readDesktopPersistenceVersion({ getItem })
      source.removeItem(key)
    },
  }
}

function runMigrationStep(
  report: DesktopMigrationReport,
  fallbackKey: string,
  step: () => void,
): void {
  if (schemaBlocked(report)) return
  const migratedCount = report.migratedKeys.length
  const unsupportedCount = report.unsupportedKeys.length
  try {
    step()
    if (report.migratedKeys.length === migratedCount && report.unsupportedKeys.length === unsupportedCount) {
      report.unchangedKeys.push(fallbackKey)
    }
  } catch (error) {
    report.migratedKeys.splice(migratedCount)
    if (error instanceof UnsupportedSessionPreference) report.unsupportedKeys.push(fallbackKey)
    else if (error instanceof LegacyCopyBlockedError) report.blockedKeys.push(fallbackKey)
    else report.failedKeys.push(fallbackKey)
  }
}

function getDefaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

// The workspace bridge imports uiStore before main.tsx runs migrations, so
// the store also calls this step before hydrating its width.
export function migrateLegacySidebarWidth(storage: Pick<Storage, 'getItem' | 'setItem'>): boolean {
  return copyLegacyPreference(storage, SIDEBAR_WIDTH_STORAGE_KEY, () => {
    return readFirstLegacy(storage, SIDEBAR_WIDTH_STORAGE_KEY, (legacy) => (
      legacy !== null && Number.isFinite(Number(legacy)) && Number(legacy) > 0 ? legacy : null
    ))
  })
}

export function runDesktopPersistenceMigrations(
  source: StorageLike | null = getDefaultStorage(),
  { phoneWorkspace = false } = {},
): DesktopMigrationReport {
  const report: DesktopMigrationReport = {
    status: 'blocked', migratedKeys: [], unchangedKeys: [], unsupportedKeys: [], failedKeys: [], blockedKeys: [],
  }
  if (!source) {
    report.blockedKeys.push(DESKTOP_PERSISTENCE_VERSION_KEY)
    return report
  }
  const storage = guardMigrationStorage(source, report)
  if (canWriteDesktopPreferences(storage)) migrateDesktopPreferences(storage, report, phoneWorkspace)

  // A per-key copy is not a multi-key transaction; uncertain completion blocks the promise.
  const incomplete = new Set([...report.failedKeys, ...report.blockedKeys, ...report.unsupportedKeys])
  report.migratedKeys = [...new Set(report.migratedKeys)].filter(key => !incomplete.has(key))
  report.unchangedKeys = [...new Set(report.unchangedKeys)].filter(key => !incomplete.has(key) && !report.migratedKeys.includes(key))
  if (incomplete.size === 0) {
    // Another window can publish even after the last copy, including on schema-9 launches.
    const currentVersion = String(CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION)
    try {
      if (readDesktopPersistenceVersion(storage) !== currentVersion) {
        source.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, currentVersion)
      }
      report.status = 'completed'
      return report
    } catch {
      if (!schemaBlocked(report)) report.blockedKeys.push(DESKTOP_PERSISTENCE_VERSION_KEY)
    }
  }
  report.status = report.failedKeys.length || report.blockedKeys.length ? 'blocked' : 'unsupported'
  return report
}

function migrateDesktopPreferences(storage: StorageLike, report: DesktopMigrationReport, phoneWorkspace: boolean): void {
  for (const targetKey of [TAB_STORAGE_KEY, SESSION_RUNTIME_STORAGE_KEY]) {
    runMigrationStep(report, targetKey, () => {
      if (copyLegacyPreference(storage, targetKey, () => readLegacySessionPreference(storage, targetKey))) {
        report.migratedKeys.push(targetKey)
      }
      if (targetKey === TAB_STORAGE_KEY) migrateTabs(storage, report, phoneWorkspace)
      else migrateSessionRuntime(storage, report)
    })
  }
  runMigrationStep(report, 'agentmates-active-settings-tab', () => {
    if (copyLegacyPreference(storage, 'agentmates-active-settings-tab', () => readFirstLegacy(storage, 'agentmates-active-settings-tab'))) {
      report.migratedKeys.push('agentmates-active-settings-tab')
    }
    migrateActiveSettingsTab(storage, report)
  })

  // Copy legacy workspace document before normalizing it, so pre-rename workspace
  // layouts survive under the current workspace key.
  runMigrationStep(report, WORKSPACE_STORAGE_KEY, () => {
    if (copyLegacyPreference(storage, WORKSPACE_STORAGE_KEY, () => readFirstLegacy(storage, WORKSPACE_STORAGE_KEY))) {
      report.migratedKeys.push(WORKSPACE_STORAGE_KEY)
    }
    migrateWorkspaceState(storage, report)
  })

  if (schemaBlocked(report)) return
  const themeSnapshot = readThemeSnapshot(storage)
  if (schemaBlocked(report)) return
  if (themeSnapshot.persistence?.status === 'blocked') {
    const keys = themeSnapshot.recordStatus === 'unsupported' ? report.unsupportedKeys
      : themeSnapshot.recordStatus === 'unreadable' ? report.failedKeys : report.blockedKeys
    keys.push(THEME_PREFERENCES_STORAGE_KEY)
  } else if (themeSnapshot.recordStatus === 'legacy') {
    // Publish the record last so interrupted copies still read the old
    // baseline and can resume without interpreting missing mirrors as edits.
    runMigrationStep(report, THEME_PREFERENCES_STORAGE_KEY, () => {
      for (const key of THEME_MIRROR_KEYS) {
        if (copyLegacyPreference(storage, key, () => readFirstLegacy(storage, key))) {
          report.migratedKeys.push(key)
        }
        // Another window may have published a newer record or schema.
        const latest = readThemeSnapshot(storage)
        if (latest.recordStatus !== 'legacy' || latest.rawRecord !== themeSnapshot.rawRecord || latest.persistence?.status === 'blocked') {
          throw new LegacyCopyBlockedError('Theme changed during migration')
        }
      }
      if (copyLegacyPreference(storage, THEME_PREFERENCES_STORAGE_KEY, () => themeSnapshot.rawRecord)) {
        report.migratedKeys.push(THEME_PREFERENCES_STORAGE_KEY)
      }
    })
  } else if (themeSnapshot.recordStatus === 'missing') {
    runMigrationStep(report, THEME_PREFERENCES_STORAGE_KEY, () => {
      copyLegacyPreference(storage, THEME_PREFERENCES_STORAGE_KEY, () => null)
    })
    for (const [currentKey, allowed] of [
      [CURRENT_THEME_STORAGE_KEY, THEME_MODES],
      [CURRENT_FOLLOW_SYSTEM_THEME_STORAGE_KEY, ['0', '1']],
      [CURRENT_LIGHT_THEME_STORAGE_KEY, LIGHT_THEME_MODES],
      [CURRENT_DARK_THEME_STORAGE_KEY, DARK_THEME_MODES],
    ] as const) {
      runMigrationStep(report, currentKey, () => {
        if (copyLegacyPreference(storage, currentKey, () => readFirstLegacy(storage, currentKey))) {
          report.migratedKeys.push(currentKey)
        }
        migrateThemeKey(storage, currentKey, allowed, report)
      })
    }
  } else {
    runMigrationStep(report, THEME_PREFERENCES_STORAGE_KEY, () => {
      if (themeSnapshot.writable) return
      // Confirm only surviving copies. A missing pending target may have
      // been cleared after the write and must stay blocked.
      for (const key of [...THEME_MIRROR_KEYS, THEME_PREFERENCES_STORAGE_KEY]) {
        if (storage.getItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key) === 'pending') {
          copyLegacyPreference(storage, key, () => null)
        }
      }
    })
  }

  runMigrationStep(report, LOCALE_STORAGE_KEY, () => {
    if (migrateLegacyLocalePreference(storage)) report.migratedKeys.push(LOCALE_STORAGE_KEY)
    normalizeEnumKey(storage, LOCALE_STORAGE_KEY, SUPPORTED_LOCALES, report)
  })
  runMigrationStep(report, SIDEBAR_WIDTH_STORAGE_KEY, () => {
    if (migrateLegacySidebarWidth(storage)) report.migratedKeys.push(SIDEBAR_WIDTH_STORAGE_KEY)
  })
  for (const targetKey of [CHAT_APPEARANCE_STORAGE_KEY, APP_ZOOM_STORAGE_KEY, OPEN_TARGET_PREFERENCES_STORAGE_KEY]) {
    runMigrationStep(report, targetKey, () => {
      if (copyLegacyPreference(storage, targetKey, () => readFirstLegacy(storage, targetKey))) {
        report.migratedKeys.push(targetKey)
      }
      if (targetKey === APP_ZOOM_STORAGE_KEY) normalizeAppZoomKey(storage, report)
      if (targetKey === CHAT_APPEARANCE_STORAGE_KEY) {
        const raw = storage.getItem(targetKey)
        let value: unknown
        try { value = JSON.parse(raw ?? 'null') } catch { /* The domain normalizes malformed data. */ }
        if (isRecord(value) && value.version !== undefined && value.version !== CHAT_APPEARANCE_VERSION) {
          report.unsupportedKeys.push(targetKey)
        } else if (migrateChatAppearance(storage)) {
          report.migratedKeys.push(targetKey)
        }
      }
    })
  }
  runMigrationStep(report, PREVENT_SLEEP_STORAGE_KEY, () => {
    if (copyLegacyPreference(storage, PREVENT_SLEEP_STORAGE_KEY, () => readFirstLegacy(storage, PREVENT_SLEEP_STORAGE_KEY))) {
      report.migratedKeys.push(PREVENT_SLEEP_STORAGE_KEY)
    }
    const stored = storage.getItem(PREVENT_SLEEP_STORAGE_KEY)
    if (stored !== '0' && stored !== '1') {
      storage.setItem(PREVENT_SLEEP_STORAGE_KEY, '0')
      report.migratedKeys.push(PREVENT_SLEEP_STORAGE_KEY)
    }
  })
  // Remaining renamed preferences (agentmates-*): copy from legacy keys without overwriting current values.
  const handledKeys = new Set<string>([
    TAB_STORAGE_KEY, SESSION_RUNTIME_STORAGE_KEY, 'agentmates-active-settings-tab', WORKSPACE_STORAGE_KEY,
    THEME_PREFERENCES_STORAGE_KEY, CURRENT_THEME_STORAGE_KEY, CURRENT_FOLLOW_SYSTEM_THEME_STORAGE_KEY,
    CURRENT_LIGHT_THEME_STORAGE_KEY, CURRENT_DARK_THEME_STORAGE_KEY, LOCALE_STORAGE_KEY, SIDEBAR_WIDTH_STORAGE_KEY,
    CHAT_APPEARANCE_STORAGE_KEY, APP_ZOOM_STORAGE_KEY, OPEN_TARGET_PREFERENCES_STORAGE_KEY, PREVENT_SLEEP_STORAGE_KEY,
  ])
  for (const targetKey of Object.keys(LEGACY_DESKTOP_STORAGE_SOURCE_MAP)) {
    if (handledKeys.has(targetKey)) continue
    runMigrationStep(report, targetKey, () => {
      if (copyLegacyPreference(storage, targetKey, () => readFirstLegacy(storage, targetKey))) {
        report.migratedKeys.push(targetKey)
      }
    })
  }
}
