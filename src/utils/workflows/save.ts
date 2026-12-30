import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, realpath, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { resolveMobileProject } from '../../server/services/mobileProject.js'
import { isSameOrInsidePathForPlatform } from '../../server/services/windowsDrivePath.js'
import { isMobileSidecar } from '../desktopBundledCli.js'
import { findGitRoot } from '../git.js'
import { getProjectDirsUpToHome } from '../markdownConfigLoader.js'
import { sequential } from '../sequential.js'
import { loadWorkflows } from './discovery.js'
import { parseWorkflowScript } from './meta.js'
import { getUserWorkflowsDir } from './paths.js'

export type WorkflowSaveScope = 'user' | 'project'

export type WorkflowSaveResult =
  | { name: string; filePath: string }
  | { error: string; conflict?: boolean }

// Project and personal writes compete for the same command name. Serialize
// discovery and publication, then use link() to avoid overwriting another writer.
const saveMobileWorkflow = sequential(async (
  cwd: string,
  dir: string,
  name: string,
  script: string,
  beforePublish?: () => Promise<boolean>,
): Promise<WorkflowSaveResult> => {
  const key = name.toLowerCase()
  const conflict = { error: 'Workflow name already exists', conflict: true }
  const filePath = join(dir, `${name}.js`)
  const temp = join(dir, `.${randomUUID()}.tmp`)
  try {
    const projects = await resolveMobileProject()
    const user = dirname(getUserWorkflowsDir())
    if (
      isSameOrInsidePathForPlatform(user, projects) ||
      isSameOrInsidePathForPlatform(projects, user) ||
      await realpath(dirname(user)) !== dirname(user)
    ) {
      return { error: 'Invalid workflow roots' }
    }
    // Discovery validates the selected project before either scope can write.
    const existing = await loadWorkflows(cwd)
    if (existing.some(item => item.name.toLowerCase() === key)) return conflict
    for (const directory of [dirname(dir), dir]) {
      await mkdir(directory, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) {
        return { error: 'Invalid workflow directory' }
      }
    }
    // A malformed script will be absent from discovery but still owns its path.
    if ((await readdir(dir)).some(entry => entry.toLowerCase() === `${key}.js`)) return conflict
    const handle = await open(temp, 'wx', 0o600)
    const ownedTemp = async () => {
      if (await realpath(temp).catch(() => null) !== temp) return null
      const original = await handle.stat({ bigint: true })
      const current = await lstat(temp, { bigint: true }).catch(() => null)
      return current?.dev === original.dev && current.ino === original.ino ? current : null
    }
    try {
      await handle.writeFile(script)
      const staged = await handle.stat({ bigint: true })
      if (beforePublish && !(await beforePublish())) {
        return { error: 'Workflow changed', conflict: true }
      }
      const current = await ownedTemp()
      if (!current || current.nlink !== 1n || current.size !== staged.size || current.mtimeNs !== staged.mtimeNs) {
        return { error: 'Workflow file changed' }
      }
      await link(temp, filePath)
    } finally {
      if (await ownedTemp().catch(() => null)) await unlink(temp).catch(() => {})
      await handle.close()
    }
    return { name, filePath }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return conflict
    return { error: 'Unable to save this workflow' }
  }
})

/**
 * Save a run's script as a `/name` command.
 *
 * Phone saves create new commands in private directories only.
 * Desktop saves refuse to write through a symlink. For the project scope the check is
 * wider than for the personal one: `.claude` there is repo-controlled, so a
 * symlinked `.claude` or `.claude/workflows` could redirect the write out of
 * the repository entirely. A `~/.claude` managed by a dotfiles tool is a
 * normal setup, so only the target file itself is checked there.
 */
export async function saveWorkflowScript(params: {
  script: string
  scope: WorkflowSaveScope
  cwd?: string
  beforePublish?: () => Promise<boolean>
}): Promise<WorkflowSaveResult> {
  const parsed = parseWorkflowScript(params.script)
  if ('error' in parsed) return { error: parsed.error }

  const cwd = params.cwd ?? getOriginalCwd()
  const dir =
    params.scope === 'project'
      ? resolveProjectWorkflowsDir(cwd)
      : getUserWorkflowsDir()

  if (isMobileSidecar()) {
    return saveMobileWorkflow(cwd, dir, parsed.meta.name, params.script, params.beforePublish)
  }

  if (params.scope === 'project') {
    for (const candidate of [
      join(dirOf(dir), '.claude'),
      dir,
      join(dir, `${parsed.meta.name}.js`),
    ]) {
      const link = await isSymlink(candidate)
      if (link) return { error: `Refusing to write through a symlink: ${candidate}` }
    }
  } else if (await isSymlink(join(dir, `${parsed.meta.name}.js`))) {
    return {
      error: `Refusing to write through a symlink: ${join(dir, `${parsed.meta.name}.js`)}`,
    }
  }

  const filePath = join(dir, `${parsed.meta.name}.js`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(filePath, params.script, 'utf8')
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    }
  }
  return { name: parsed.meta.name, filePath }
}

/**
 * Where a project save lands in a monorepo.
 *
 * The closest existing `.claude/workflows` between cwd and the repo root wins,
 * so a workflow saved while working in `packages/api` stays with that package
 * instead of being hoisted to the root and shown to every other package.
 */
export function resolveProjectWorkflowsDir(cwd: string): string {
  if (isMobileSidecar()) return join(cwd, '.claude', 'workflows')
  const existing = safeProjectDirs(cwd)
  if (existing.length > 0) return existing[0]!
  const root = findGitRoot(cwd) ?? cwd
  return join(root, '.claude', 'workflows')
}

function safeProjectDirs(cwd: string): string[] {
  try {
    return getProjectDirsUpToHome('workflows', cwd)
  } catch {
    return []
  }
}

function dirOf(workflowsDir: string): string {
  // `<x>/.claude/workflows` → `<x>`; the caller re-appends `.claude`.
  return join(workflowsDir, '..', '..')
}

async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch {
    return false
  }
}
