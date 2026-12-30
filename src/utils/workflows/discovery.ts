import { constants, type BigIntStats, type Dirent } from 'fs'
import { lstat, open, readdir, readFile, realpath, stat } from 'fs/promises'
import { join } from 'path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { mobileExtensionScope } from '../../server/services/mobileExtensions.js'
import { logForDebugging } from '../debug.js'
import { isMobileSidecar } from '../desktopBundledCli.js'
import { getProjectDirsUpToHome } from '../markdownConfigLoader.js'
import { getBundledWorkflows } from './bundled/index.js'
import { loadPluginWorkflows } from './pluginWorkflows.js'
import { WORKFLOW_SCRIPT_MAX_BYTES } from './constants.js'
import { parseWorkflowScript } from './meta.js'
import { getUserWorkflowsDir } from './paths.js'
import type { WorkflowDefinition, WorkflowSource } from './types.js'

// Match the transcript version returned by streamBoundedHistory.
function fileVersion(info: BigIntStats): string | null {
  if (!info.isFile() || info.nlink !== 1n) return null
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`
}

/** A phone artifact must belong to a single path, including its ancestors. */
export async function workflowFileVersion(file: string): Promise<string | null> {
  if (await realpath(file).catch(() => null) !== file) return null
  const info = await lstat(file, { bigint: true }).catch(() => null)
  return info && fileVersion(info)
}

export async function canReadWorkflowFile(file: string): Promise<boolean> {
  return !isMobileSidecar() || await workflowFileVersion(file) !== null
}

async function readWorkflowScript(file: string): Promise<string | null> {
  if (!isMobileSidecar()) {
    const info = await stat(file)
    if (!info.isFile()) return null
    if (info.size > WORKFLOW_SCRIPT_MAX_BYTES) {
      logForDebugging(`Workflow ${file} exceeds ${WORKFLOW_SCRIPT_MAX_BYTES} bytes — skipping`)
      return null
    }
    return readFile(file, 'utf8')
  }

  const version = await workflowFileVersion(file)
  if (!version) return null
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    if (fileVersion(info) !== version || info.size > WORKFLOW_SCRIPT_MAX_BYTES) return null
    const script = await handle.readFile('utf8')
    return await workflowFileVersion(file) === version ? script : null
  } finally {
    await handle.close()
  }
}

/**
 * Every workflow runnable as a `/` command, most specific definition winning.
 *
 * Precedence, lowest to highest: bundled → plugin → personal
 * (`~/.claude/workflows`) → project, and within project the directory closest
 * to the working directory.
 * A project workflow shadowing a personal one is deliberate — it is how a repo
 * pins the version of a review its contributors run.
 */
export async function loadWorkflows(
  cwd: string = getOriginalCwd(),
): Promise<WorkflowDefinition[]> {
  const mobile = isMobileSidecar() ? await mobileExtensionScope(cwd) : undefined
  // Named phone projects live inside a separate default project.
  const projectDirs = mobile ? [join(mobile.cwd, '.claude', 'workflows')] : safeProjectDirs(cwd)

  const [plugins, personal, ...projectResults] = await Promise.all([
    loadPluginWorkflows(mobile),
    loadWorkflowsFromDir(getUserWorkflowsDir(), 'userSettings'),
    ...projectDirs.map(dir => loadWorkflowsFromDir(dir, 'projectSettings')),
  ])

  const byName = new Map<string, WorkflowDefinition>()
  for (const workflow of getBundledWorkflows()) byName.set(workflow.name, workflow)
  // Plugin workflows are namespaced `plugin:name`, so they never collide with
  // a personal or project workflow and never need to lose a precedence fight.
  for (const workflow of plugins) byName.set(workflow.name, workflow)
  for (const workflow of personal ?? []) byName.set(workflow.name, workflow)
  // projectDirs is ordered most-specific first, so apply in reverse and let
  // the closest directory overwrite the ones above it.
  for (let i = projectResults.length - 1; i >= 0; i--) {
    for (const workflow of projectResults[i] ?? []) {
      byName.set(workflow.name, workflow)
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function findWorkflowByName(
  name: string,
  cwd?: string,
): Promise<WorkflowDefinition | undefined> {
  return (await loadWorkflows(cwd)).find(workflow => workflow.name === name)
}

/**
 * Read every `.js` workflow in one directory.
 *
 * Files are validated by parsing their `meta` literal, so a malformed script
 * is skipped with a log line rather than breaking `/` autocomplete for the
 * rest of the directory. Nothing here executes the script.
 */
export async function loadWorkflowsFromDir(
  dir: string,
  source: WorkflowSource,
  namePrefix?: string,
): Promise<WorkflowDefinition[]> {
  let entries: Dirent[]
  try {
    if (isMobileSidecar() && await realpath(dir) !== dir) return []
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const loaded = await Promise.all(
    entries
      .filter(entry => entry.isFile() || entry.isSymbolicLink())
      .map(entry => loadWorkflowFromFile(join(dir, entry.name), source, namePrefix)),
  )
  return loaded.filter((entry): entry is WorkflowDefinition => entry !== null)
}

export async function loadWorkflowFromFile(
  filePath: string,
  source: WorkflowSource,
  namePrefix?: string,
): Promise<WorkflowDefinition | null> {
  if (!filePath.endsWith('.js')) return null
  try {
    const script = await readWorkflowScript(filePath)
    if (script === null) return null
    const parsed = parseWorkflowScript(script)
    if ('error' in parsed) {
      logForDebugging(
        `Workflow ${filePath} has invalid meta: ${parsed.error} — skipping`,
      )
      return null
    }
    return {
      source,
      name: namePrefix ? `${namePrefix}:${parsed.meta.name}` : parsed.meta.name,
      description: parsed.meta.description,
      whenToUse: parsed.meta.whenToUse,
      phases: parsed.meta.phases,
      script,
      filePath,
    }
  } catch (error) {
    logForDebugging(
      `Workflow ${filePath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

function safeProjectDirs(cwd: string): string[] {
  try {
    return getProjectDirsUpToHome('workflows', cwd)
  } catch (error) {
    logForDebugging(
      `loadWorkflows: project-dir walk failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return []
  }
}
