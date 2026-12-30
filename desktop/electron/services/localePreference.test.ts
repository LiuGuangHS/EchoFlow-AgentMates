import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LOCALE_PREFERENCE_FILE,
  localePreferencePath,
  readLocalePreference,
  writeLocalePreference,
} from './localePreference'

describe('locale preference persistence', () => {
  let root: string
  let app: { getPath(name: 'userData'): string }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmates-locale-preference-'))
    app = { getPath: () => root }
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('treats a missing preference as follow-system mode', () => {
    expect(readLocalePreference(app)).toBeNull()
  })

  it('persists a valid manual locale across service instances', () => {
    writeLocalePreference(app, 'jp')

    expect(readLocalePreference(app)).toBe('jp')
    expect(JSON.parse(fs.readFileSync(localePreferencePath(app), 'utf8'))).toEqual({
      locale: 'jp',
    })
  })

  it('ignores malformed, unsupported, and extra persisted fields', () => {
    fs.writeFileSync(localePreferencePath(app), '{ broken')
    expect(readLocalePreference(app)).toBeNull()

    fs.writeFileSync(localePreferencePath(app), JSON.stringify({ locale: 'fr' }))
    expect(readLocalePreference(app)).toBeNull()

    fs.writeFileSync(localePreferencePath(app), JSON.stringify({ locale: 'en', extra: true }))
    expect(readLocalePreference(app)).toBeNull()
  })

  it('stores the preference in the app-owned userData directory', () => {
    expect(localePreferencePath(app)).toBe(path.join(root, LOCALE_PREFERENCE_FILE))
  })

  it.each(['utf8', 'utf16le'] as const)('reads a %s BOM and saves a private locale file', encoding => {
    const file = localePreferencePath(app)
    fs.writeFileSync(file, '\uFEFF{"locale":"jp"}', encoding)
    expect(readLocalePreference(app)).toBe('jp')
    writeLocalePreference(app, 'en')
    expect(readLocalePreference(app)).toBe('en')
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it.each(['created', 'upgraded', 'cleared', 'replaced', 'BOM added'])(
    'protects a locale file %s while staging a sync',
    change => {
      const file = localePreferencePath(app)
      const original = '{"locale":"jp"}'
      const future = '{"schemaVersion":9,"locale":"zh","extra":true}'
      if (change !== 'created') fs.writeFileSync(file, original)
      const write = fs.writeFileSync
      const staging = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
        write(target, data, options)
        if (change === 'cleared') fs.unlinkSync(file)
        else if (change === 'replaced') {
          const other = path.join(root, 'other.json')
          write(other, original)
          fs.renameSync(other, file)
        } else if (change === 'BOM added') write(file, '\uFEFF' + original)
        else write(file, future)
      })
      try {
        expect(() => writeLocalePreference(app, 'en')).toThrow()
      } finally {
        staging.mockRestore()
      }
      expect(fs.readdirSync(root)).toEqual(change === 'cleared' ? [] : [LOCALE_PREFERENCE_FILE])
      if (change === 'cleared') return
      if (change === 'replaced') expect(fs.readFileSync(file, 'utf8')).toBe(original)
      else if (change === 'BOM added') expect(fs.readFileSync(file, 'utf8')).toBe('\uFEFF' + original)
      else expect(fs.readFileSync(file, 'utf8')).toBe(future)
    },
  )

  it.each([
    '{"locale":"zh","loc\\u0061le":"en"}',
    '{"locale":"en","extension":{"keep":true}}',
    '{"locale":"zh","schemaVersion":999}',
    '{"locale":"jp","version":999}',
    '{"locale":"fr"}',
    '{broken',
    '[]',
  ])('protects the native preference during locale sync for %s', original => {
    const file = localePreferencePath(app)
    fs.writeFileSync(file, original)
    expect(readLocalePreference(app)).toBeNull()
    expect(() => writeLocalePreference(app, 'kr')).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('protects the native preference when a locale sync cannot read the file and allows a later retry', () => {
    const file = localePreferencePath(app)
    writeLocalePreference(app, 'zh-TW')
    const original = fs.readFileSync(file, 'utf8')
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    })
    try {
      expect(() => writeLocalePreference(app, 'en')).toThrow('fixture read failure')
    } finally {
      failure.mockRestore()
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    writeLocalePreference(app, 'en')
    expect(readLocalePreference(app)).toBe('en')
  })
})
