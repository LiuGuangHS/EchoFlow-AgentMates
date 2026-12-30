import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_PERSISTENCE_VERSION_KEYS, getLegacyDesktopStorageKeys } from '../../../src/shared/brandCompatibility'

export const CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION = 9
export const DESKTOP_PERSISTENCE_VERSION_KEY = CURRENT_DESKTOP_PERSISTENCE.versionKey

type CopyStorage = Pick<Storage, 'getItem' | 'setItem'>

export class LegacyCopyBlockedError extends Error {}

export function readDesktopPersistenceVersion(storage: Pick<Storage, 'getItem'>): string | null {
  const current = storage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY)
  if (current !== null) return current
  for (const legacyKey of LEGACY_PERSISTENCE_VERSION_KEYS) {
    const value = storage.getItem(legacyKey)
    if (value !== null) return value
  }
  return null
}

export function isSupportedDesktopSchema(version: string | null): boolean {
  return version === null || (/^\d+$/.test(version.trim()) && Number(version) <= CURRENT_DESKTOP_PERSISTENCE_SCHEMA_VERSION)
}

/** Recheck at write time: another window may have upgraded since hydration. */
export function canWriteDesktopPreferences(storage: Pick<Storage, 'getItem'>): boolean {
  try {
    return isSupportedDesktopSchema(readDesktopPersistenceVersion(storage))
  } catch {
    return false
  }
}

export function readFirstLegacy(storage: Pick<Storage, 'getItem'>, targetKey: string, validate?: (value: string | null) => string | null): string | null {
  for (const key of getLegacyDesktopStorageKeys(targetKey)) {
    const value = storage.getItem(key)
    const checked = validate ? validate(value) : value
    if (checked !== null) return checked
  }
  return null
}

/** Preview an eligible old value before startup or after a failed copy, without advancing the marker. */
export function readDesktopPreference(
  storage: Pick<Storage, 'getItem'>,
  targetKey: string,
  readLegacy: (storage: Pick<Storage, 'getItem'>, key: string) => string | null = readFirstLegacy,
) {
  const current = storage.getItem(targetKey)
  const marker = storage.getItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + targetKey)
  const writable = canWriteDesktopPreferences(storage) &&
    (marker === null || marker === 'retry' || marker === '1')
  const legacy = current === null && writable && marker !== '1' ? readLegacy(storage, targetKey) : null
  return { current, legacy, writable }
}

/**
 * Idempotent prefix-rename copy (legacy storage keys -> agentmates-*).
 * Also runs on the current schema so already-upgraded installs still
 * receive renamed preferences; never overwrites an existing current
 * value and keeps legacy keys intact for downgrade. A completion marker stops
 * a later user clear from resurrecting the legacy value.
 */
export function migrateRenamedStorageKey(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  targetKey: string,
  sourceKeys: readonly string[] = getLegacyDesktopStorageKeys(targetKey),
  options: { removeSourceKeys?: readonly string[] } = {},
): boolean {
  try {
    const completionKey = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + targetKey
    if (storage.getItem(targetKey) !== null && storage.getItem(completionKey) !== 'pending') return false
    const copied = copyLegacyPreference(storage, targetKey, () => {
      for (const sourceKey of sourceKeys) {
        const value = storage.getItem(sourceKey)
        if (value !== null) return value
      }
      return null
    })
    if (!copied) return false
    for (const removeKey of options.removeSourceKeys ?? []) {
      if (!canWriteDesktopPreferences(storage)) break
      if ('removeItem' in storage && typeof (storage as Pick<Storage, 'removeItem'>).removeItem === 'function') {
        try { (storage as Pick<Storage, 'removeItem'>).removeItem(removeKey) } catch { /* keep legacy key */ }
      }
    }
    return true
  } catch {
    return false
  }
}

/** Shared by startup and eager locale/sidebar imports, without importing their consumers. */
export function copyLegacyPreference(
  storage: CopyStorage,
  targetKey: string,
  readLegacy: (schemaVersion: number) => string | null,
): boolean {
  const version = readDesktopPersistenceVersion(storage)
  if (!isSupportedDesktopSchema(version)) return false
  const completionKey = `${CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix}${targetKey}`
  const completion = storage.getItem(completionKey)
  if (completion === '1') return false
  if (completion !== null && completion !== 'pending' && completion !== 'retry') {
    throw new LegacyCopyBlockedError(`Unsupported completion state for ${targetKey}`)
  }
  // Startup is synchronous. Revalidate each transition against concurrent edits,
  // completed clears and profile upgrades before issuing the next write.
  const matches = (expectedMarker: string | null, expectedTarget: string | null) =>
    storage.getItem(completionKey) === expectedMarker &&
    storage.getItem(targetKey) === expectedTarget &&
    canWriteDesktopPreferences(storage)
  const requireState = (expectedMarker: string | null, expectedTarget: string | null) => {
    if (!matches(expectedMarker, expectedTarget)) {
      throw new LegacyCopyBlockedError(`Preference changed during migration for ${targetKey}`)
    }
  }
  const mark = (value: 'pending' | 'retry' | '1', expectedTarget: string | null) => {
    try {
      storage.setItem(completionKey, value)
    } catch {
      throw new LegacyCopyBlockedError(`Completion unavailable for ${targetKey}`)
    }
    requireState(value, expectedTarget)
  }
  const current = storage.getItem(targetKey)
  if (completion === 'pending' && current === null) {
    // A crash or failed completion write followed by a user clear is indistinguishable.
    throw new LegacyCopyBlockedError(`Uncertain legacy copy for ${targetKey}`)
  }
  // A confirmed failed copy remains eligible even if another startup advanced the schema.
  const legacy = current === null ? readLegacy(completion === 'retry' ? 0 : Number(version ?? 0)) : null
  requireState(completion, current)
  if (legacy === null) {
    mark('1', current)
    return false
  }
  mark('pending', null)
  try {
    storage.setItem(targetKey, legacy)
  } catch (error) {
    // Only a confirmed absent target is safe to retry; otherwise retain the intent.
    if (matches('pending', null)) mark('retry', null)
    throw error
  }
  requireState('pending', legacy)
  mark('1', legacy)
  return true
}
