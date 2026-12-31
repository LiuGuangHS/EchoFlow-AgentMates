import { lstatSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, sep } from 'path'
import {
  buildMemoryPrompt,
  ENTRYPOINT_NAME,
  ensureMemoryDirExists,
} from '../../memdir/memdir.js'
import { getAutoMemPath, getMemoryBaseDir, getMemoryLaunchOptions } from '../../memdir/paths.js'
import {
  checkMemoryLink,
  checkProjectMemoryDirectory,
  matchesMemoryProject,
  projectMemoryIdentity,
} from '../../memdir/projectMemory.js'
import { getCwd } from '../../utils/cwd.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { getSettingsForSource } from '../../utils/settings/settings.js'

// Persistent agent memory scope: 'user' (~/.claude/agent-memory/), 'project' (.claude/agent-memory/), or 'local' (.claude/agent-memory-local/)
export type AgentMemoryScope = 'user' | 'project' | 'local'

/**
 * Sanitize an agent type name for use as a directory name.
 * Replaces colons (invalid on Windows, used in plugin-namespaced agent
 * types like "my-plugin:my-agent") with dashes.
 */
function sanitizeAgentTypeForPath(agentType: string): string {
  return agentType.replace(/:/g, '-')
}

function remoteAgentProject(base: string): string {
  const projects = join(base, 'projects')
  const active = getAutoMemPath()
  const { cwd } = getMemoryLaunchOptions()
  const project = projectMemoryIdentity(cwd)
  const current = join(projects, project.id)
  if (active === join(current, 'memory') + sep) return current

  // /memory recover records an absolute choice for this launch directory.
  // A shared or SDK auto-memory override cannot select a sibling agent tree.
  const selected = dirname(active)
  if (dirname(selected) === projects && active === join(selected, 'memory') + sep &&
      matchesMemoryProject(project, basename(selected))) {
    const local = getSettingsForSource('localSettings', cwd)?.autoMemoryDirectory
    if (local && isAbsolute(local) && resolveManagedStoragePath(local, 'local memory directory') + sep === active) {
      return selected
    }
  }

  checkProjectMemoryDirectory(current)
  return current
}

function checkManagedAgentPath(parent: string, scope: 'user' | 'local', file: string): void {
  const root = join(parent, scope === 'user' ? 'agent-memory' : 'agent-memory-local')
  if (!file.startsWith(root + sep)) throw new Error('Path outside agent memory')
  resolveManagedStoragePath(file, 'agent memory path')
  if (scope === 'local') {
    checkMemoryLink(parent, root)
  } else if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // The user scope shares its parent with projects and other product state.
    throw new Error('Linked user agent memory directory')
  }
  let child = root
  for (const part of file.slice(root.length + 1).split(sep)) {
    child = join(child, part)
    checkMemoryLink(root, child)
  }
}

/**
 * Returns the local agent memory directory, which is project-specific and not checked into VCS.
 * When CLAUDE_CODE_REMOTE_MEMORY_DIR is set, persists to the mount with project namespacing.
 * Otherwise, uses <cwd>/.claude/agent-memory-local/<agentType>/.
 */
function getLocalAgentMemoryDir(dirName: string): string {
  if (process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR) {
    const project = remoteAgentProject(getMemoryBaseDir())
    const directory = join(project, 'agent-memory-local', dirName)
    // buildMemoryPrompt reads the index directly, before any tool permission checks.
    checkManagedAgentPath(project, 'local', join(directory, ENTRYPOINT_NAME))
    return directory + sep
  }
  return join(getCwd(), '.claude', 'agent-memory-local', dirName) + sep
}

/**
 * Returns the agent memory directory for a given agent type and scope.
 * - 'user' scope: <memoryBase>/agent-memory/<agentType>/
 * - 'project' scope: <cwd>/.claude/agent-memory/<agentType>/
 * - 'local' scope: see getLocalAgentMemoryDir()
 */
export function getAgentMemoryDir(
  agentType: string,
  scope: AgentMemoryScope,
): string {
  const dirName = sanitizeAgentTypeForPath(agentType)
  switch (scope) {
    case 'project':
      return join(getCwd(), '.claude', 'agent-memory', dirName) + sep
    case 'local':
      return getLocalAgentMemoryDir(dirName)
    case 'user': {
      const base = getMemoryBaseDir()
      const directory = join(base, 'agent-memory', dirName)
      checkManagedAgentPath(base, 'user', join(directory, ENTRYPOINT_NAME))
      return directory + sep
    }
  }
}

// Check if file is within an agent memory directory (any scope).
export function isAgentMemoryPath(absolutePath: string): boolean {
  // SECURITY: Normalize to prevent path traversal bypasses via .. segments
  const normalizedPath = normalize(absolutePath)
  const memoryBase = getMemoryBaseDir()

  // Product memory needs physical containment, including appended descendants.
  try {
    if (normalizedPath.startsWith(join(memoryBase, 'agent-memory') + sep)) {
      checkManagedAgentPath(memoryBase, 'user', normalizedPath)
      return true
    }
    if (
      process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR &&
      normalizedPath.includes(sep + 'agent-memory-local' + sep) &&
      normalizedPath.startsWith(join(memoryBase, 'projects') + sep)
    ) {
      checkManagedAgentPath(remoteAgentProject(memoryBase), 'local', normalizedPath)
      return true
    }
  } catch {
    return false
  }

  // Project scope: always cwd-based (not redirected)
  if (
    normalizedPath.startsWith(join(getCwd(), '.claude', 'agent-memory') + sep)
  ) {
    return true
  }

  // Non-remote local memory remains workspace-owned.
  if (
    !process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR &&
    normalizedPath.startsWith(
      join(getCwd(), '.claude', 'agent-memory-local') + sep,
    )
  ) {
    return true
  }

  return false
}

/**
 * Returns the agent memory file path for a given agent type and scope.
 */
export function getAgentMemoryEntrypoint(
  agentType: string,
  scope: AgentMemoryScope,
): string {
  return join(getAgentMemoryDir(agentType, scope), ENTRYPOINT_NAME)
}

export function getMemoryScopeDisplay(
  memory: AgentMemoryScope | undefined,
): string {
  switch (memory) {
    case 'user':
      return `User (${join(getMemoryBaseDir(), 'agent-memory')}/)`
    case 'project':
      return 'Project (.claude/agent-memory/)'
    case 'local':
      return `Local (${getLocalAgentMemoryDir('...')})`
    default:
      return 'None'
  }
}

/**
 * Load persistent memory for an agent with memory enabled.
 * Creates the memory directory if needed and returns a prompt with memory contents.
 *
 * @param agentType The agent's type name (used as directory name)
 * @param scope 'user' for ~/.claude/agent-memory/ or 'project' for .claude/agent-memory/
 */
export function loadAgentMemoryPrompt(
  agentType: string,
  scope: AgentMemoryScope,
): string {
  let scopeNote: string
  switch (scope) {
    case 'user':
      scopeNote =
        '- Since this memory is user-scope, keep learnings general since they apply across all projects'
      break
    case 'project':
      scopeNote =
        '- Since this memory is project-scope and shared with your team via version control, tailor your memories to this project'
      break
    case 'local':
      scopeNote =
        '- Since this memory is local-scope (not checked into version control), tailor your memories to this project and machine'
      break
  }

  const memoryDir = getAgentMemoryDir(agentType, scope)

  // Fire-and-forget: this runs at agent-spawn time inside a sync
  // getSystemPrompt() callback (called from React render in AgentDetail.tsx,
  // so it cannot be async). The spawned agent won't try to Write until after
  // a full API round-trip, by which time mkdir will have completed. Even if
  // it hasn't, FileWriteTool does its own mkdir of the parent directory.
  void ensureMemoryDirExists(memoryDir)

  const coworkExtraGuidelines =
    process.env.CLAUDE_COWORK_MEMORY_EXTRA_GUIDELINES
  return buildMemoryPrompt({
    displayName: 'Persistent Agent Memory',
    memoryDir,
    extraGuidelines:
      coworkExtraGuidelines && coworkExtraGuidelines.trim().length > 0
        ? [scopeNote, coworkExtraGuidelines]
        : [scopeNote],
  })
}
