import {
  canMigrateGlobalConfig,
  getGlobalConfig,
  getProjectPathForConfig,
  type GlobalConfig,
  type ProjectConfig,
  updateConfigForMigration,
} from '../utils/config.js'
import { updateSettingsForSource } from '../utils/settings/settings.js'

export type SettingsMigrationResult = 'skipped' | 'migrated' | 'failed' | 'conflict'
export type LegacyConfig = GlobalConfig & { autoUpdaterStatus?: unknown }

// Unlike normal saves, startup markers must never drop project history or
// retry without the config lock. Stop this pass when the source has moved.
export function saveMigrationProgress(update: (current: GlobalConfig) => GlobalConfig): void {
  if (!updateConfigForMigration(getGlobalConfig().migrationVersion, update)) {
    throw new Error('Could not commit migration progress')
  }
}

export function migrateUserModel(previous: string, next: string | undefined): void {
  const { migrationVersion } = getGlobalConfig()
  const { error } = updateSettingsForSource('userSettings', settings => {
    if (settings.model !== previous || !canMigrateGlobalConfig(migrationVersion)) {
      throw new Error('Configuration changed during model migration')
    }
    if (next === undefined) delete settings.model
    else settings.model = next
    return true
  })
  if (error) throw error
}

// Reads can derive autoUpdates=false, while the locked writer sees the raw
// status. Recognize the same preference in either representation.
export function hasLegacyAutoUpdates(config: LegacyConfig): boolean {
  if (config.autoUpdatesProtectedForNative === true) return false
  if (config.autoUpdates !== undefined) return config.autoUpdates === false
  return config.installMethod === undefined && config.autoUpdaterStatus === 'disabled'
}

export function hasLegacyProjectApprovals(project?: ProjectConfig): boolean {
  return (
    project?.enableAllProjectMcpServers !== undefined ||
    !!project?.enabledMcpjsonServers?.length ||
    !!project?.disabledMcpjsonServers?.length
  )
}

// Recheck only this project's fields when publishing the global version.
// Other projects are visited independently on their own startup.
export function hasPendingSettings(config: GlobalConfig): boolean {
  return (
    hasLegacyAutoUpdates(config) ||
    config.bypassPermissionsModeAccepted === true ||
    hasLegacyProjectApprovals(config.projects?.[getProjectPathForConfig()])
  )
}
