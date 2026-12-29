import { readDesktopPreference } from './legacyPreferenceMigration'

export const PREVENT_SLEEP_STORAGE_KEY = 'agentmates-prevent-sleep-while-running'

export function readPreventSleepPreference(): boolean {
  try {
    const { current, legacy } = readDesktopPreference(localStorage, PREVENT_SLEEP_STORAGE_KEY)
    return (current ?? legacy) === '1'
  } catch {
    return false
  }
}
