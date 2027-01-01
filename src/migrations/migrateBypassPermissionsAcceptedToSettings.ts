import { logEvent } from 'src/services/analytics/index.js'
import { getGlobalConfig, updateConfigForMigration } from '../utils/config.js'
import { logError } from '../utils/log.js'
import {
  hasSkipDangerousModePermissionPrompt,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import type { SettingsMigrationResult } from './settingsMigration.js'

/**
 * Migration: Move bypassPermissionsModeAccepted from global config to settings.json
 * as skipDangerousModePermissionPrompt. This is a better home since settings.json
 * is the user-configurable settings file.
 */
export function migrateBypassPermissionsAcceptedToSettings(): SettingsMigrationResult {
  const { bypassPermissionsModeAccepted, migrationVersion } = getGlobalConfig()

  if (bypassPermissionsModeAccepted !== true) {
    return 'skipped'
  }

  try {
    if (!hasSkipDangerousModePermissionPrompt()) {
      const { error } = updateSettingsForSource('userSettings', settings => {
        // A later, explicit choice to show the prompt supersedes legacy consent.
        if (typeof settings.skipDangerousModePermissionPrompt === 'boolean') return false
        if (settings.skipDangerousModePermissionPrompt !== undefined) {
          throw new Error('Invalid stored permission prompt preference')
        }
        settings.skipDangerousModePermissionPrompt = true
        return true
      })
      if (error) throw error
    }

    const removed = updateConfigForMigration(migrationVersion, current => {
      if (current.bypassPermissionsModeAccepted !== bypassPermissionsModeAccepted) return current
      const { bypassPermissionsModeAccepted: _, ...updatedConfig } = current
      return updatedConfig
    })
    if (!removed) return 'conflict'

    logEvent('tengu_migrate_bypass_permissions_accepted', {})
    return 'migrated'
  } catch (error) {
    logError(
      new Error(`Failed to migrate bypass permissions accepted: ${error}`),
    )
    return 'failed'
  }
}
