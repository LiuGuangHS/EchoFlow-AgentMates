import { describe, expect, it, vi } from 'vitest'
import { LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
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
    raw: (key: string) => values.get(key),
  }
}

describe('tab behavior preference', () => {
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
