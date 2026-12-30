import { describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_DESKTOP_KEYS_BY_SUFFIX, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import { runDesktopPersistenceMigrations } from './persistenceMigrations'
import { DESKTOP_PERSISTENCE_VERSION_KEY } from './legacyPreferenceMigration'
import {
  DEFAULT_TAB_BEHAVIOR,
  TAB_BEHAVIOR_STORAGE_KEY,
  persistTabBehavior,
  readTabBehavior,
} from './tabBehavior'

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    raw: (key: string) => values.get(key),
  }
}

describe('tab behavior preference', () => {
  const previousKey = LEGACY_DESKTOP_KEYS_BY_SUFFIX['tab-behavior']!
  const marker = CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + TAB_BEHAVIOR_STORAGE_KEY

  it.each([
    ['legacy read', null, false],
    ['pending marker', 'pending', false],
    ['target write', 'pending', true],
    ['completion marker', '1', true],
  ] as const)('stops startup writes if another window upgrades during the %s', (phase, expectedMarker, copied) => {
    const previous = '{"version":1,"sessionTabLimit":8}'
    const storage = memoryStorage({ [previousKey]: previous })
    const writesAfterUpgrade: string[] = []
    const report = runDesktopPersistenceMigrations({
      ...storage,
      getItem(key) {
        const raw = storage.getItem(key)
        if (phase === 'legacy read' && key === previousKey) storage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
        return raw
      },
      setItem(key, value) {
        if (storage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY) === '10') writesAfterUpgrade.push(key)
        storage.setItem(key, value)
        if ((phase === 'pending marker' && key === marker && value === 'pending') ||
            (phase === 'completion marker' && key === marker && value === '1') ||
            (phase === 'target write' && key === TAB_BEHAVIOR_STORAGE_KEY)) {
          storage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
        }
      },
    })
    expect(writesAfterUpgrade).toEqual([])
    expect(report.blockedKeys).toContain(TAB_BEHAVIOR_STORAGE_KEY)
    expect(storage.getItem(DESKTOP_PERSISTENCE_VERSION_KEY)).toBe('10')
    expect(storage.getItem(marker)).toBe(expectedMarker)
    expect(storage.getItem(TAB_BEHAVIOR_STORAGE_KEY)).toBe(copied ? previous : null)
    expect(storage.getItem(previousKey)).toBe(previous)
  })

  it.each([null, '{"version":2,"groups":true}'])('rejects a stale synchronous edit if another writer replaces the record with %s', replacement => {
    const storage = memoryStorage({ [marker]: '1', [TAB_BEHAVIOR_STORAGE_KEY]: '{"version":1,"sessionTabLimit":8}' })
    const setItem = vi.fn(storage.setItem)
    const saved = persistTabBehavior({ restoreOnLaunch: false }, {
      getItem(key) {
        const raw = storage.getItem(key)
        if (key === TAB_BEHAVIOR_STORAGE_KEY) {
          if (replacement === null) storage.removeItem(key)
          else storage.setItem(key, replacement)
        }
        return raw
      },
      setItem,
    })
    expect(saved).toBeNull()
    expect(setItem).not.toHaveBeenCalled()
    expect(storage.getItem(TAB_BEHAVIOR_STORAGE_KEY)).toBe(replacement)
  })

  it('merges the switch edit into the old limit and extensions after a confirmed failed copy', () => {
    const previous = { version: 1, sessionTabLimit: 8, restoreOnLaunch: true, extra: { pin: true } }
    const storage = memoryStorage({ [previousKey]: JSON.stringify(previous) })
    const report = runDesktopPersistenceMigrations({
      ...storage,
      setItem(key, value) {
        if (key === TAB_BEHAVIOR_STORAGE_KEY) throw new Error('quota')
        storage.setItem(key, value)
      },
    })
    expect(report.failedKeys).toContain(TAB_BEHAVIOR_STORAGE_KEY)
    expect(storage.raw(marker)).toBe('retry')
    expect(readTabBehavior(storage)).toEqual({ sessionTabLimit: 8, restoreOnLaunch: true })
    persistTabBehavior({ restoreOnLaunch: false }, storage)
    expect(JSON.parse(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)!)).toEqual({ ...previous, restoreOnLaunch: false })
    runDesktopPersistenceMigrations(storage)
    expect(readTabBehavior(storage)).toEqual({ sessionTabLimit: 8, restoreOnLaunch: false })
    expect(storage.raw(previousKey)).toBe(JSON.stringify(previous))
  })

  it.each([
    ['pending', '{"version":1,"sessionTabLimit":8}'],
    ['unknown', '{"version":1}'],
    ['retry', '{"version":2,"groups":true}'],
    ['retry', '{broken'],
  ])('refuses to shadow an unresolved %s source %s', (state, raw) => {
    const storage = memoryStorage({ [marker]: state, [previousKey]: raw })
    expect(persistTabBehavior({ restoreOnLaunch: false }, storage)).toBeNull()
    expect(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)).toBeUndefined()
    expect(storage.raw(previousKey)).toBe(raw)
  })

  it('honors a clear after a completed copy even with the old value still present', () => {
    const storage = memoryStorage({ [marker]: '1', [previousKey]: '{"version":1,"sessionTabLimit":8}' })
    expect(readTabBehavior(storage)).toEqual(DEFAULT_TAB_BEHAVIOR)
    expect(persistTabBehavior({ restoreOnLaunch: false }, storage)?.sessionTabLimit).toBeNull()
  })

  it('reads storage written before the setting existed as today\'s behavior', () => {
    // A pre-feature profile: open tabs saved, no tab behavior record.
    const storage = memoryStorage({
      'agentmates-open-tabs': JSON.stringify({ openTabs: [{ sessionId: 's1', title: 'A', type: 'session' }], activeTabId: 's1' }),
    })
    expect(readTabBehavior(storage)).toEqual({ sessionTabLimit: null, restoreOnLaunch: true })
    expect(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)).toBeUndefined()
  })

  it('round-trips a saved choice', () => {
    const storage = memoryStorage()
    persistTabBehavior({ sessionTabLimit: 8, restoreOnLaunch: false }, storage)
    expect(JSON.parse(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)!)).toEqual({ version: 1, sessionTabLimit: 8, restoreOnLaunch: false })
    expect(readTabBehavior(storage)).toEqual({ sessionTabLimit: 8, restoreOnLaunch: false })
  })

  it.each([
    ['unparseable JSON', '{nope'],
    ['an array', '[]'],
    ['a limit that is not one of the presets', JSON.stringify({ version: 1, sessionTabLimit: 3, restoreOnLaunch: 'no' })],
  ])('falls back to the default for %s', (_label, raw) => {
    expect(readTabBehavior(memoryStorage({ [TAB_BEHAVIOR_STORAGE_KEY]: raw }))).toEqual(DEFAULT_TAB_BEHAVIOR)
  })

  it('reads a record from a newer build as the default without rewriting it', () => {
    const raw = JSON.stringify({ version: 2, sessionTabLimit: 5, restoreOnLaunch: false, groups: true })
    const storage = memoryStorage({ [TAB_BEHAVIOR_STORAGE_KEY]: raw })
    expect(readTabBehavior(storage)).toEqual(DEFAULT_TAB_BEHAVIOR)
    expect(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)).toBe(raw)
  })

  it.each([
    ['future version', '{ "version": 2, "sessionTabLimit": 8, "groups": true }'],
    ['unknown schema', '{"schemaVersion":2,"extra":true}'],
    ['invalid syntax', '{broken'],
    ['empty value', ''],
    ['wrong shape', '[]'],
    ['invalid limit', '{"version":1,"sessionTabLimit":-1}'],
    ['invalid restore flag', '{"version":1,"restoreOnLaunch":"no"}'],
  ])('refuses to edit a record with %s', (_label, raw) => {
    const storage = memoryStorage({ [TAB_BEHAVIOR_STORAGE_KEY]: raw })
    const write = vi.spyOn(storage, 'setItem')
    persistTabBehavior({ restoreOnLaunch: false }, storage)
    expect(write).not.toHaveBeenCalled()
    expect(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)).toBe(raw)
  })

  it.each([
    [DESKTOP_PERSISTENCE_VERSION_KEY, ' 10\n'],
    [LEGACY_STORAGE_KEY_MAP.persistenceVersion, '10'],
    [DESKTOP_PERSISTENCE_VERSION_KEY, 'broken'],
  ])('rechecks %s (%s) before creating a new record', (key, version) => {
    const storage = memoryStorage({ [key]: version })
    const write = vi.spyOn(storage, 'setItem')
    persistTabBehavior({ sessionTabLimit: 5 }, storage)
    expect(write).not.toHaveBeenCalled()
  })

  it.each([DESKTOP_PERSISTENCE_VERSION_KEY, TAB_BEHAVIOR_STORAGE_KEY])('never interprets unreadable %s as missing', (failedKey) => {
    const setItem = vi.fn()
    persistTabBehavior({ restoreOnLaunch: false }, {
      getItem: key => {
        if (key === failedKey) throw new Error('unavailable')
        return null
      },
      setItem,
    })
    expect(setItem).not.toHaveBeenCalled()
  })

  it.each([{}, { version: 1 }])('merges only the edit into a compatible record %j', (version) => {
    const original = { ...version, sessionTabLimit: 8, extensions: { colors: ['ink'] } }
    const storage = memoryStorage({ [TAB_BEHAVIOR_STORAGE_KEY]: JSON.stringify(original) })
    const saved = persistTabBehavior({ restoreOnLaunch: false }, storage)
    expect(JSON.parse(storage.raw(TAB_BEHAVIOR_STORAGE_KEY)!)).toEqual({ ...original, version: 1, restoreOnLaunch: false })
    expect(saved).toEqual({ sessionTabLimit: 8, restoreOnLaunch: false })
    expect(readTabBehavior(storage)).toEqual(saved)
  })
})
