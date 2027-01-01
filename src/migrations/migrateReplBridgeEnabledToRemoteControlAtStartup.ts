import { getGlobalConfig } from '../utils/config.js'
import { saveMigrationProgress } from './settingsMigration.js'

/**
 * Migrate the `replBridgeEnabled` config key to `remoteControlAtStartup`.
 *
 * The old key was an implementation detail that leaked into user-facing config.
 * This migration copies the value to the new key and removes the old one.
 * Idempotent — only acts when the old key exists and the new one doesn't.
 */
export function migrateReplBridgeEnabledToRemoteControlAtStartup(): void {
  const config = getGlobalConfig()
  const oldValue = (config as Record<string, unknown>)['replBridgeEnabled']
  if (oldValue === undefined || config.remoteControlAtStartup !== undefined) return
  saveMigrationProgress(prev => {
    if ((prev as Record<string, unknown>)['replBridgeEnabled'] !== oldValue) return prev
    if (prev.remoteControlAtStartup !== undefined) return prev
    const next = { ...prev, remoteControlAtStartup: Boolean(oldValue) }
    delete (next as Record<string, unknown>)['replBridgeEnabled']
    return next
  })
}
