import { stat } from 'fs/promises'
import type { LoadedPlugin } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { loadAllPluginsCacheOnly } from '../plugins/pluginLoader.js'
import { loadWorkflowFromFile, loadWorkflowsFromDir } from './discovery.js'
import type { WorkflowDefinition } from './types.js'

/**
 * Dynamic workflows shipped by enabled plugins.
 *
 * Names are namespaced `plugin:workflow` — two plugins can both ship a
 * `release-audit` and neither has to lose. Reads the plugin cache rather than
 * re-scanning: this runs on every `/` autocomplete.
 */
export async function loadPluginWorkflows(): Promise<WorkflowDefinition[]> {
  let plugins: LoadedPlugin[]
  try {
    plugins = (await loadAllPluginsCacheOnly()).enabled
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
      const info = await stat(path).catch(() => undefined)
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
