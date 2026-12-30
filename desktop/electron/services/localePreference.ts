import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from '../../../src/utils/jsonRead'
import {
  isLocale,
  type Locale,
} from '../../src/i18n/locale'

export const LOCALE_PREFERENCE_FILE = 'locale-preference.json'

export type LocalePreferenceAppLike = {
  getPath(name: 'userData'): string
}

type StoredLocalePreference = {
  locale: Locale
}

export type PreferenceFile = { dev: bigint; ino: bigint; bytes: Buffer }

export function readPreferenceFile(target: string): PreferenceFile | undefined {
  const stats = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (!stats) return undefined
  if (!stats.isFile() || stats.nlink !== 1n) throw new Error(`Invalid preference file: ${target}`)
  return { dev: stats.dev, ino: stats.ino, bytes: fs.readFileSync(target) }
}

export function samePreferenceFile(before: PreferenceFile | undefined, after: PreferenceFile | undefined): boolean {
  if (!before || !after) return before === after
  return before.dev === after.dev && before.ino === after.ino && before.bytes.equals(after.bytes)
}

export function replacePreferenceFile(
  target: string, expected: PreferenceFile | undefined, text: string, { flush = false } = {},
): PreferenceFile {
  const configDir = path.dirname(target)
  const temporary = path.join(configDir, `.${path.basename(target)}.${randomUUID()}.tmp`)
  const bytes = Buffer.from(text)
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, bytes)
      if (flush) fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.chmodSync(temporary, 0o600)
    const { dev, ino } = fs.lstatSync(temporary, { bigint: true })
    // A different writer can replace, edit or clear the original during staging.
    if (!samePreferenceFile(expected, readPreferenceFile(target))) throw new Error('Preference configuration changed')
    fs.renameSync(temporary, target)
    return { dev, ino, bytes }
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

// These native preferences predate schema versions. Only a missing file
// permits initialization. Readers can fall back, but writers must see errors.
function parseUnversionedPreference<T extends Record<string, unknown>>(
  target: string,
  file: PreferenceFile | undefined,
  accepts: (value: Record<string, unknown>) => value is T,
): T | undefined {
  if (!file) return undefined
  const value = parseStoredJson(decodeJsonText(file.bytes))
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || 'version' in value || 'schemaVersion' in value) {
    throw new Error(`Unsupported preference format: ${target}`)
  }
  const record = value as Record<string, unknown>
  if (!accepts(record)) throw new Error(`Invalid preference data: ${target}`)
  return record
}

export function readUnversionedPreference<T extends Record<string, unknown>>(
  target: string,
  accepts: (value: Record<string, unknown>) => value is T,
): T | undefined {
  return parseUnversionedPreference(target, readPreferenceFile(target), accepts)
}

export function writeUnversionedPreference<T extends Record<string, unknown>>(
  target: string,
  accepts: (value: Record<string, unknown>) => value is T,
  fields: T,
): void {
  const original = readPreferenceFile(target)
  const preference = { ...parseUnversionedPreference(target, original, accepts), ...fields }
  replacePreferenceFile(target, original, `${stringifyJsonUpdate(preference, original?.bytes)}\n`)
}

function isStoredLocalePreference(value: Record<string, unknown>): value is StoredLocalePreference {
  return Object.keys(value).length === 1 && Object.hasOwn(value, 'locale') && isLocale(value.locale)
}

export function localePreferencePath(app: LocalePreferenceAppLike): string {
  return path.join(app.getPath('userData'), LOCALE_PREFERENCE_FILE)
}

export function readLocalePreference(app: LocalePreferenceAppLike): Locale | null {
  try {
    return readUnversionedPreference(localePreferencePath(app), isStoredLocalePreference)?.locale ?? null
  } catch {
    return null
  }
}

export function writeLocalePreference(
  app: LocalePreferenceAppLike,
  locale: Locale,
): void {
  if (!isLocale(locale)) {
    throw new Error(`Unsupported locale preference: ${String(locale)}`)
  }

  writeUnversionedPreference(localePreferencePath(app), isStoredLocalePreference, { locale })
}
