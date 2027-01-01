import { feature } from 'bun:bundle'
import { canMigrateGlobalConfig, getGlobalConfig, updateConfigForMigration } from '../utils/config.js'
import { logForDebugging } from '../utils/debug.js'
import { migrateChangelogFromConfig } from '../utils/releaseNotes.js'
import { migrateAutoUpdatesToSettings } from './migrateAutoUpdatesToSettings.js'
import { migrateBypassPermissionsAcceptedToSettings } from './migrateBypassPermissionsAcceptedToSettings.js'
import { migrateEnableAllProjectMcpServersToSettings } from './migrateEnableAllProjectMcpServersToSettings.js'
import { migrateLegacyOpusToCurrent } from './migrateLegacyOpusToCurrent.js'
import { migrateOpusToOpus1m } from './migrateOpusToOpus1m.js'
import { migrateReplBridgeEnabledToRemoteControlAtStartup } from './migrateReplBridgeEnabledToRemoteControlAtStartup.js'
import { migrateSonnet1mToSonnet45 } from './migrateSonnet1mToSonnet45.js'
import { migrateSonnet45ToSonnet46 } from './migrateSonnet45ToSonnet46.js'
import { resetAutoModeOptInForDefaultOffer } from './resetAutoModeOptInForDefaultOffer.js'
import { resetProToOpusDefault } from './resetProToOpusDefault.js'
import { hasPendingSettings } from './settingsMigration.js'

const CURRENT_MIGRATION_VERSION = 11

export function runMigrations(): void {
  const config = getGlobalConfig()
  const { migrationVersion } = config
  if (
    migrationVersion !== undefined &&
    (!Number.isSafeInteger(migrationVersion) || migrationVersion < 0 || migrationVersion > CURRENT_MIGRATION_VERSION)
  ) {
    return
  }

  if (migrationVersion === CURRENT_MIGRATION_VERSION && !config.cachedChangelog && !hasPendingSettings(config)) return
  if (!canMigrateGlobalConfig(migrationVersion)) return

  // Version 11 can still have retryable user fields or an untouched project.
  let settingsFailed = false
  for (const migrate of [
    migrateAutoUpdatesToSettings,
    migrateBypassPermissionsAcceptedToSettings,
    migrateEnableAllProjectMcpServersToSettings,
  ]) {
    const result = migrate()
    // A changed source invalidates the snapshot for subsequent migrations.
    if (result === 'conflict') return
    if (result === 'failed') settingsFailed = true
  }
  if ((migrationVersion ?? 0) < CURRENT_MIGRATION_VERSION) {
    try {
      resetProToOpusDefault()
      migrateSonnet1mToSonnet45()
      migrateLegacyOpusToCurrent()
      migrateSonnet45ToSonnet46()
      migrateOpusToOpus1m()
      migrateReplBridgeEnabledToRemoteControlAtStartup()
      if (feature('TRANSCRIPT_CLASSIFIER')) {
        resetAutoModeOptInForDefaultOffer()
      }
    } catch (error) {
      logForDebugging(`Startup migration deferred: ${error}`, { level: 'error' })
      return
    }
    if (!settingsFailed) {
      const advanced = updateConfigForMigration(migrationVersion, prev => {
        if (hasPendingSettings(prev)) return prev
        return { ...prev, migrationVersion: CURRENT_MIGRATION_VERSION }
      })
      if (!advanced) return
    }
  }
  // Async migration - fire and forget since it's non-blocking
  migrateChangelogFromConfig().catch(() => {
    // Silently ignore migration errors - will retry on next startup
  })
}
