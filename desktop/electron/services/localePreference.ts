import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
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

// These native preferences predate schema versions. Only a missing file
// permits initialization. Readers can fall back, but writers must see errors.
export function readUnversionedPreference<T extends Record<string, unknown>>(
  target: string,
  accepts: (value: Record<string, unknown>) => value is T,
): T | undefined {
  const stats = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!stats) return undefined
  if (!stats.isFile() || stats.nlink !== 1) throw new Error(`Invalid preference file: ${target}`)
  const value: unknown = JSON.parse(fs.readFileSync(target, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || 'version' in value || 'schemaVersion' in value) {
    throw new Error(`Unsupported preference format: ${target}`)
  }
  const record = value as Record<string, unknown>
  if (!accepts(record)) throw new Error(`Invalid preference data: ${target}`)
  return record
}

export function writeUnversionedPreference<T extends Record<string, unknown>>(
  target: string,
  accepts: (value: Record<string, unknown>) => value is T,
  fields: T,
): void {
  const preference = { ...readUnversionedPreference(target, accepts), ...fields }
  const configDir = path.dirname(target)
  const temporary = path.join(configDir, `.${path.basename(target)}.${randomUUID()}.tmp`)
  fs.mkdirSync(configDir, { recursive: true })
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(preference, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, target)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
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
