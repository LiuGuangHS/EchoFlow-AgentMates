import { isDeepStrictEqual } from 'node:util'
import { logEvent } from 'src/services/analytics/index.js'
import {
  getGlobalConfig,
  getProjectPathForConfig,
  updateConfigForMigration,
} from '../utils/config.js'
import { logError } from '../utils/log.js'
import { updateSettingsForSource } from '../utils/settings/settings.js'
import { SettingsSchema } from '../utils/settings/types.js'
import { hasLegacyProjectApprovals, type SettingsMigrationResult } from './settingsMigration.js'

const serverLists = ['enabledMcpjsonServers', 'disabledMcpjsonServers'] as const

/** Move this project's legacy MCP approvals into its local settings. */
export function migrateEnableAllProjectMcpServersToSettings(): SettingsMigrationResult {
  const { migrationVersion, projects } = getGlobalConfig()
  const key = getProjectPathForConfig()
  const project = projects?.[key]
  if (!hasLegacyProjectApprovals(project)) return 'skipped'

  try {
    const approvals = SettingsSchema()
      .pick({
        enableAllProjectMcpServers: true,
        enabledMcpjsonServers: true,
        disabledMcpjsonServers: true,
      })
      .strip()
    const source = approvals.parse(project)
    const lists = serverLists.filter(field => source[field]?.length)
    const hasEnableAll = source.enableAllProjectMcpServers !== undefined

    // Merge against the latest settings under the writer lease. Existing local
    // choices win and retries after an interrupted cleanup add no duplicates.
    const { error } = updateSettingsForSource('localSettings', settings => {
      const existing = approvals.parse(settings)
      const merged = { ...existing }
      if (hasEnableAll && merged.enableAllProjectMcpServers === undefined) {
        merged.enableAllProjectMcpServers = source.enableAllProjectMcpServers
      }
      for (const field of lists) {
        merged[field] = [...new Set([...(existing[field] ?? []), ...source[field]!])]
      }
      if (isDeepStrictEqual(merged, existing)) return false
      Object.assign(settings, merged)
      return true
    })
    if (error) throw error

    const removed = updateConfigForMigration(migrationVersion, current => {
      const latest = current.projects?.[key]
      if (!latest || !isDeepStrictEqual(approvals.parse(latest), source)) return current
      const updated = { ...latest }
      if (hasEnableAll) delete updated.enableAllProjectMcpServers
      for (const field of lists) delete updated[field]
      return { ...current, projects: { ...current.projects, [key]: updated } }
    })
    if (!removed) return 'conflict'

    logEvent('tengu_migrate_mcp_approval_fields_success', {
      migratedCount: lists.length + Number(hasEnableAll),
    })
    return 'migrated'
  } catch (e: unknown) {
    // Log migration failure but don't throw to avoid breaking startup
    logError(e)
    logEvent('tengu_migrate_mcp_approval_fields_error', {})
    return 'failed'
  }
}
