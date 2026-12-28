import { isSupportedDesktopSchema, readDesktopPersistenceVersion } from './legacyPreferenceMigration'

export const TAB_BEHAVIOR_STORAGE_KEY = 'agentmates-tab-behavior'
export const TAB_BEHAVIOR_VERSION = 1

// Open tabs have only shipped as an array or an unversioned object.
export function unsupportedTabLayout(value: unknown): boolean {
  return value !== null && typeof value === 'object' && ('version' in value || 'schemaVersion' in value)
}

export function tabExtensions(tab: Record<string, unknown>): Record<string, unknown> {
  const fields = { ...tab }
  for (const key of ['sessionId', 'title', 'type', 'traceSessionId', 'status', 'terminalRuntimeId', 'runtimeId', 'browserTabId']) {
    delete fields[key]
  }
  return fields
}

/** Presets rather than a free number: each is a count people actually keep. */
export const SESSION_TAB_LIMIT_OPTIONS = [5, 8, 12, 20] as const
export type SessionTabLimit = (typeof SESSION_TAB_LIMIT_OPTIONS)[number]

export type TabBehavior = {
  /** Most chat tabs kept open; `null` keeps every tab until it is closed by hand. */
  sessionTabLimit: SessionTabLimit | null
  restoreOnLaunch: boolean
}

/** Today's behavior, so nobody's tab strip changes until they opt in. */
export const DEFAULT_TAB_BEHAVIOR: TabBehavior = { sessionTabLimit: null, restoreOnLaunch: true }

type TabBehaviorStorage = Pick<Storage, 'getItem' | 'setItem'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSessionTabLimit(value: unknown): value is SessionTabLimit {
  return SESSION_TAB_LIMIT_OPTIONS.includes(value as SessionTabLimit)
}

export function normalizeTabBehavior(value: unknown): TabBehavior {
  const record = isRecord(value) ? value : {}
  return {
    sessionTabLimit: isSessionTabLimit(record.sessionTabLimit) ? record.sessionTabLimit : null,
    restoreOnLaunch: record.restoreOnLaunch !== false,
  }
}

function getStorage(): TabBehaviorStorage | null {
  try { return globalThis.localStorage ?? null } catch { return null }
}

function parseStored(storage: TabBehaviorStorage | null): Record<string, unknown> | null {
  if (!storage) return null
  try {
    if (!isSupportedDesktopSchema(readDesktopPersistenceVersion(storage))) return null
    const raw = storage.getItem(TAB_BEHAVIOR_STORAGE_KEY)
    if (raw === null) return { ...DEFAULT_TAB_BEHAVIOR }
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || 'schemaVersion' in value) return null
    if (value.version !== undefined && value.version !== TAB_BEHAVIOR_VERSION) return null
    return value
  } catch { return null }
}

/**
 * A missing or unreadable record is the default. A record from a newer build
 * is read as the default and left in place, so a downgrade cannot rewrite it.
 */
export function readTabBehavior(storage: TabBehaviorStorage | null = getStorage()): TabBehavior {
  return normalizeTabBehavior(parseStored(storage))
}

export function persistTabBehavior(patch: Partial<TabBehavior>, storage: TabBehaviorStorage | null = getStorage()): TabBehavior | null {
  const value = parseStored(storage)
  if (!storage || !value) return null
  if (value.sessionTabLimit != null && !isSessionTabLimit(value.sessionTabLimit)) return null
  if (value.restoreOnLaunch !== undefined && typeof value.restoreOnLaunch !== 'boolean') return null
  if (patch.sessionTabLimit !== undefined) value.sessionTabLimit = patch.sessionTabLimit
  if (patch.restoreOnLaunch !== undefined) value.restoreOnLaunch = patch.restoreOnLaunch
  try {
    storage.setItem(TAB_BEHAVIOR_STORAGE_KEY, JSON.stringify({ ...value, version: TAB_BEHAVIOR_VERSION }))
    return normalizeTabBehavior(value)
  } catch { return null }
}
