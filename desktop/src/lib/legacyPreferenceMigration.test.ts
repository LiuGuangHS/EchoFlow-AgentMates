import { beforeEach, expect, test, vi } from 'vitest'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_PERSISTENCE_VERSION_KEYS } from '../../../src/shared/brandCompatibility'
import {
  copyLegacyPreference, DESKTOP_PERSISTENCE_VERSION_KEY, LegacyCopyBlockedError,
  migrateRenamedStorageKey, readDesktopPersistenceVersion,
} from './legacyPreferenceMigration'

const target = 'agentmates-locale'
const marker = `${CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix}${target}`
const legacy = () => 'zh'

beforeEach(() => localStorage.clear())

test.each(['1', 'future-state'])('preserves an existing completion marker %s', (value) => {
  localStorage.setItem(marker, value)
  const before = { ...localStorage }
  const read = vi.fn(legacy)
  if (value === '1') expect(copyLegacyPreference(localStorage, target, read)).toBe(false)
  else expect(() => copyLegacyPreference(localStorage, target, read)).toThrow(LegacyCopyBlockedError)
  expect(read).not.toHaveBeenCalled()
  expect({ ...localStorage }).toEqual(before)
})

test('finishes a pending copy with a surviving current value without reading or replacing legacy data', () => {
  localStorage.setItem(marker, 'pending')
  localStorage.setItem(target, 'kr')
  const read = vi.fn(legacy)
  expect(copyLegacyPreference(localStorage, target, read)).toBe(false)
  expect(localStorage.getItem(target)).toBe('kr')
  expect(localStorage.getItem(marker)).toBe('1')
  expect(read).not.toHaveBeenCalled()
})

test('retains an uncertain intent if a write took effect before throwing, and never undoes a later clear', () => {
  const storage = {
    getItem: localStorage.getItem.bind(localStorage),
    setItem: (key: string, value: string) => {
      localStorage.setItem(key, value)
      if (key === target) throw new Error('uncertain write')
    },
  }
  expect(() => copyLegacyPreference(storage, target, legacy)).toThrow('uncertain write')
  expect(localStorage.getItem(target)).toBe('zh')
  expect(localStorage.getItem(marker)).toBe('pending')
  localStorage.removeItem(target)
  expect(() => copyLegacyPreference(localStorage, target, legacy)).toThrow(LegacyCopyBlockedError)
  expect(localStorage.getItem(target)).toBeNull()
})

test('records a confirmed failed copy for retry, then completes without copying a second time', () => {
  expect(() => copyLegacyPreference({
    getItem: localStorage.getItem.bind(localStorage),
    setItem: (key, value) => {
      if (key === target) throw new Error('quota')
      localStorage.setItem(key, value)
    },
  }, target, legacy)).toThrow('quota')
  expect(localStorage.getItem(marker)).toBe('retry')
  expect(copyLegacyPreference(localStorage, target, legacy)).toBe(true)
  expect(localStorage.getItem(marker)).toBe('1')
  localStorage.removeItem(target)
  expect(copyLegacyPreference(localStorage, target, legacy)).toBe(false)
  expect(localStorage.getItem(target)).toBeNull()
})

test('a later user choice supersedes a confirmed retry even when the schema has advanced', () => {
  localStorage.setItem(marker, 'retry')
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '9')
  localStorage.setItem(target, 'kr')
  const read = vi.fn(legacy)
  expect(copyLegacyPreference(localStorage, target, read)).toBe(false)
  expect(localStorage.getItem(target)).toBe('kr')
  expect(localStorage.getItem(marker)).toBe('1')
  expect(read).not.toHaveBeenCalled()
})

test('future global schemas block even pending-marker recovery without any writes', () => {
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, ' 10\n')
  localStorage.setItem(marker, 'pending')
  localStorage.setItem(target, 'kr')
  const before = { ...localStorage }
  const read = vi.fn(legacy)
  expect(copyLegacyPreference(localStorage, target, read)).toBe(false)
  expect(read).not.toHaveBeenCalled()
  expect({ ...localStorage }).toEqual(before)
})

test.each([
  [target, '{"version":2,"extra":true}'],
  [marker, '1'],
  [marker, 'future-state'],
])('preserves a concurrent change to %s (%s) after recording intent', (changedKey, value) => {
  const storage = {
    getItem: localStorage.getItem.bind(localStorage),
    setItem(key: string, next: string) {
      localStorage.setItem(key, next)
      if (key === marker && next === 'pending') localStorage.setItem(changedKey, value)
    },
  }
  expect(() => copyLegacyPreference(storage, target, legacy)).toThrow(LegacyCopyBlockedError)
  expect(localStorage.getItem(target)).toBe(changedKey === target ? value : null)
  expect(localStorage.getItem(marker)).toBe(changedKey === marker ? value : 'pending')
})

test('keeps a newer choice made while reading the old preference', () => {
  expect(() => copyLegacyPreference(localStorage, target, () => {
    localStorage.setItem(target, 'kr')
    return 'zh'
  })).toThrow(LegacyCopyBlockedError)
  expect(localStorage.getItem(target)).toBe('kr')
  expect(localStorage.getItem(marker)).toBeNull()
})

test('does not publish a retry after a schema upgrade during a failed write', () => {
  expect(() => copyLegacyPreference({
    getItem: localStorage.getItem.bind(localStorage),
    setItem(key, value) {
      if (key === target) {
        localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
        throw new Error('quota')
      }
      localStorage.setItem(key, value)
    },
  }, target, legacy)).toThrow('quota')
  expect(localStorage.getItem(marker)).toBe('pending')
  expect(localStorage.getItem(target)).toBeNull()
})

test('the synchronous rename entry protects future profiles and their source keys', () => {
  const source = 'old-locale'
  localStorage.setItem(source, 'zh')
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
  expect(migrateRenamedStorageKey(localStorage, target, [source], { removeSourceKeys: [source] })).toBe(false)
  expect(localStorage.getItem(source)).toBe('zh')
  expect(localStorage.getItem(target)).toBeNull()
  expect(localStorage.getItem(marker)).toBeNull()
})

test('the synchronous rename entry recovers an interrupted completion and respects a later clear', () => {
  const source = 'old-locale'
  localStorage.setItem(source, 'zh')
  const storage = {
    getItem: localStorage.getItem.bind(localStorage),
    setItem(key: string, value: string) {
      if (key === marker && value === '1') throw new Error('quota')
      localStorage.setItem(key, value)
    },
  }
  expect(migrateRenamedStorageKey(storage, target, [source])).toBe(false)
  expect(localStorage.getItem(target)).toBe('zh')
  expect(migrateRenamedStorageKey(localStorage, target, [source])).toBe(false)
  expect(localStorage.getItem(marker)).toBe('1')
  localStorage.removeItem(target)
  expect(migrateRenamedStorageKey(localStorage, target, [source])).toBe(false)
  expect(localStorage.getItem(target)).toBeNull()
  expect(localStorage.getItem(source)).toBe('zh')
})

test('an unreadable schema causes exactly one read and no marker or data writes', () => {
  const getItem = vi.fn(() => { throw new Error('schema unavailable') })
  const setItem = vi.fn()
  const read = vi.fn(legacy)
  expect(() => copyLegacyPreference({ getItem, setItem }, target, read)).toThrow('schema unavailable')
  expect(getItem.mock.calls).toEqual([[DESKTOP_PERSISTENCE_VERSION_KEY]])
  expect(setItem).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

test('legacy global schema keys gate eager copies when the current key is absent', () => {
  const legacyVersionKey = LEGACY_PERSISTENCE_VERSION_KEYS[0]
  localStorage.setItem(legacyVersionKey, ' 10\n')
  localStorage.setItem('echoflow-code-locale', 'zh')
  const before = { ...localStorage }
  expect(readDesktopPersistenceVersion(localStorage)).toBe(' 10\n')
  const read = vi.fn(legacy)
  expect(copyLegacyPreference(localStorage, target, read)).toBe(false)
  expect(read).not.toHaveBeenCalled()
  expect({ ...localStorage }).toEqual(before)

  localStorage.setItem(legacyVersionKey, '8')
  expect(copyLegacyPreference(localStorage, target, read)).toBe(true)
  expect(localStorage.getItem(target)).toBe('zh')
})
