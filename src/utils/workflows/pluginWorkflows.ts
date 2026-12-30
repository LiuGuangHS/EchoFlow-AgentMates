import { lstat, stat } from 'fs/promises'
import { type MobileExtensionScope, readMobilePlugins } from '../../server/services/mobileExtensions.js'
import { isSameOrInsidePathForPlatform } from '../../server/services/windowsDrivePath.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { loadAllPluginsCacheOnly } from '../plugins/pluginLoader.js'
import { loadWorkflowFromFile, loadWorkflowsFromDir } from './discovery.js'
import type { WorkflowDefinition } from './types.js'

/**
 * Dynamic workflows shipped by enabled plugins.
 *
 * Names are namespaced `plugin:workflow` — two plugins can both ship a
 * `release-audit` and neither has to lose. Phone sessions need the selected
 * project's installed plugins, while desktop autocomplete uses its shared cache.
 */
export async function loadPluginWorkflows(mobile?: MobileExtensionScope): Promise<WorkflowDefinition[]> {
  let plugins: LoadedPlugin[]
  try {
    const state = mobile ? await readMobilePlugins(mobile) : await loadAllPluginsCacheOnly()
    plugins = state?.enabled ?? []
  } catch (error) {
    logForDebugging(
      `loadPluginWorkflows: plugin cache unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return []
  }

  const found: WorkflowDefinition[] = []
  for (const plugin of plugins) {
    if (plugin.enabled === false) continue
    const paths = [
      ...(plugin.workflowsPath ? [plugin.workflowsPath] : []),
      ...(plugin.workflowsPaths ?? []),
    ]
    for (const path of paths) {
      if (mobile && !isSameOrInsidePathForPlatform(path, plugin.path)) continue
      const info = await (mobile ? lstat(path) : stat(path)).catch(() => undefined)
      if (info?.isDirectory()) {
        found.push(...(await loadWorkflowsFromDir(path, 'plugin', plugin.manifest.name)))
      } else if (info?.isFile()) {
        // A single manifest entry must not expose its undeclared siblings.
        const workflow = await loadWorkflowFromFile(path, 'plugin', plugin.manifest.name)
        if (workflow) found.push(workflow)
      }
    }
  }
  return found
}
