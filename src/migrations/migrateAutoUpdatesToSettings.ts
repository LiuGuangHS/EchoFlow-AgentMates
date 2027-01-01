import { logEvent } from 'src/services/analytics/index.js'
import { getGlobalConfig, updateConfigForMigration } from '../utils/config.js'
import { logError } from '../utils/log.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import {
  hasLegacyAutoUpdates,
  type LegacyConfig,
  type SettingsMigrationResult,
} from './settingsMigration.js'

/**
 * Migration: Move user-set autoUpdates preference to settings.json env var
 * Only migrates if user explicitly disabled auto-updates (not for protection)
 * This preserves user intent while allowing native installations to auto-update
 */
export function migrateAutoUpdatesToSettings(): SettingsMigrationResult {
  const config: LegacyConfig = getGlobalConfig()
  const { autoUpdaterStatus, autoUpdatesProtectedForNative, migrationVersion } = config

  if (!hasLegacyAutoUpdates(config)) return 'skipped'

  try {
    const existing = getSettingsForSource('userSettings')?.env?.DISABLE_AUTOUPDATER

    // The explicit legacy opt-out wins. Patch only its key in the latest file.
    const { error } = updateSettingsForSource('userSettings', {
      env: { DISABLE_AUTOUPDATER: '1' },
    })
    if (error) throw error

    const removed = updateConfigForMigration(migrationVersion, (current: LegacyConfig) => {
      if (
        !hasLegacyAutoUpdates(current) ||
        current.autoUpdaterStatus !== autoUpdaterStatus ||
        current.autoUpdatesProtectedForNative !== autoUpdatesProtectedForNative
      ) {
        return current
      }
      const updated = { ...current }
      delete updated.autoUpdates
      delete updated.autoUpdatesProtectedForNative
      if (current.installMethod === undefined && autoUpdaterStatus === 'disabled') {
        delete updated.autoUpdaterStatus
      }
      return updated
    })
    if (!removed) return 'conflict'

    process.env.DISABLE_AUTOUPDATER = '1'
    logEvent('tengu_migrate_autoupdates_to_settings', {
      was_user_preference: true,
      already_had_env_var: !!existing,
    })
    return 'migrated'
  } catch (error) {
    logError(new Error(`Failed to migrate auto-updates: ${error}`))
    logEvent('tengu_migrate_autoupdates_error', {
      has_error: true,
    })
    return 'failed'
  }
}
