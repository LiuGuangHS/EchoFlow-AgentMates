import { dirname, isAbsolute, join, resolve } from 'node:path'
import { getAddDirSkillRoots, getUserSkillRoots } from '../../skills/skillRoots.js'
import type { PluginLoadResult } from '../../types/plugin.js'
import {
  getInstalledPluginsFilePath,
  getInstalledPluginsV2FilePath,
  loadInstalledPluginsFromDisk,
} from '../../utils/plugins/installedPluginsManager.js'
import { loadInstalledPluginsForProject } from '../../utils/plugins/pluginLoader.js'
import type { InstalledPluginsFileV2 } from '../../utils/plugins/schemas.js'
import { isPluginZipCacheEnabled } from '../../utils/plugins/zipCache.js'
import { getSettingsFilePathForSource } from '../../utils/settings/settings.js'
import { canonicalizeExistingFilesystemPath } from './filesystemPathSecurity.js'
import { resolveMobileProject } from './mobileProject.js'
import { isSameOrInsidePathForPlatform } from './windowsDrivePath.js'

/** Keep settings, slash commands and composer mentions on the same phone project. */
export async function mobileExtensionScope(workDir?: string) {
  const cwd = await resolveMobileProject(workDir)
  const user = getUserSkillRoots()
  const project = getAddDirSkillRoots(cwd)
  const roots = user.map(root => dirname(root.path))
  // The default project also contains all named projects. Only its config
  // directories belong to its own extensions.
  if (cwd === join(process.env.CLAUDE_APP_ROOT!, 'project')) roots.push(...project.map(root => dirname(root.path)))
  else roots.push(cwd)
  const contains = (file: string) => roots.some(root => isSameOrInsidePathForPlatform(file, root))
  const readPath = async (file: string) => {
    const real = await canonicalizeExistingFilesystemPath(file)
    return real && contains(real) ? real : null
  }
  return { cwd, user, project, contains, readPath }
}

export type MobileExtensionScope = Awaited<ReturnType<typeof mobileExtensionScope>>

/** The cache-only loader extracts ZIPs. Browsing a project must not prepare a plugin. */
export async function readMobilePlugins(scope: MobileExtensionScope): Promise<
  (PluginLoadResult & { installed: InstalledPluginsFileV2 }) | null
> {
  if (isPluginZipCacheEnabled()) return null
  const { cwd } = scope
  const receipt = getInstalledPluginsFilePath()
  const inputs = [
    receipt,
    getInstalledPluginsV2FilePath(),
    join(dirname(receipt), 'known_marketplaces.json'),
    getSettingsFilePathForSource('userSettings', cwd),
    getSettingsFilePathForSource('projectSettings', cwd),
    getSettingsFilePathForSource('localSettings', cwd),
  ]
  for (const input of inputs) {
    if (!input) continue
    const real = await canonicalizeExistingFilesystemPath(input)
    if (real && !scope.contains(real)) {
      return { installed: { version: 2, plugins: {} }, enabled: [], disabled: [], errors: [] }
    }
  }
  const installed = loadInstalledPluginsFromDisk({ allowLegacyRead: true })
  for (const entries of Object.values(installed.plugins)) {
    for (const entry of entries) {
      const shared = entry.scope === 'user' || entry.scope === 'managed'
      const current = entry.projectPath && isAbsolute(entry.projectPath) && resolve(entry.projectPath) === cwd
      if ((shared || current) && isAbsolute(entry.installPath) && await scope.readPath(entry.installPath)) continue
      // Keep an out-of-scope receipt in this request-local snapshot. Deleting
      // it would let the loader fall back to an unowned local checkout.
      entry.scope = 'project'
      delete entry.projectPath
    }
  }
  const state = await loadInstalledPluginsForProject(cwd, installed)
  for (const key of ['enabled', 'disabled'] as const) {
    const visible: PluginLoadResult[typeof key] = []
    for (const plugin of state[key]) {
      if (await scope.readPath(plugin.path)) visible.push(plugin)
    }
    state[key] = visible
  }
  return { ...state, installed }
}
