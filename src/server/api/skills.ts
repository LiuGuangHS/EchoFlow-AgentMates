import { isLeanCompatibleSkill } from '../../utils/agentProfile.js'
/**
 * Skills REST API
 *
 * GET /api/skills              — List all installed skills (metadata only)
 * GET /api/skills/detail       — Full skill data (tree + files)
 *       ?source=user&name=xxx
 * GET /api/skills/commands     — Draft slash commands (?cwd=&agentProfile=lean)
 * GET /api/skills/mentions     — Composer @ candidates (?cwd=&providerId=)
 */

import * as path from 'path'
import { readSync } from 'node:fs'
import * as fs from 'fs/promises'
import { parseFrontmatter } from '../../utils/frontmatterParser.js'
import { getCwd } from '../../utils/cwd.js'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'
import {
  getProjectSkillRoots,
  getUserSkillRoots,
  outranksClaimedSkill,
  type SkillRoot,
  type SkillRootFlavor,
} from '../../skills/skillRoots.js'
import { clearInstalledPluginsCache } from '../../utils/plugins/installedPluginsManager.js'
import { clearPluginCache, loadAllPlugins, loadAllPluginsCacheOnly, loadInstalledPluginsForProject } from '../../utils/plugins/pluginLoader.js'
import { getSkillDirCommands } from '../../skills/loadSkillsDir.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { inspectLocalInstallation, readInstalledMarketMeta, recoverMarketRemovals } from '../services/market/installationIdentity.js'
import { MARKET_META_FILENAME, parseMarketMeta, type MarketMeta } from '../services/market/marketService.js'
import { sanitizeDirName } from '../services/market/types.js'
import { mobileExtensionScope, readMobilePlugins, type MobileExtensionScope } from '../services/mobileExtensions.js'

// ─── Types ───────────────────────────────────────────────────────────────────

type SkillMeta = {
  name: string
  displayName?: string
  description: string
  source: 'user' | 'project' | 'plugin'
  /**
   * Which directory convention the skill was found in — `.claude/skills` or the
   * cross-client `.agents/skills`. Absent for plugin skills.
   */
  rootFlavor?: SkillRootFlavor
  context?: string
  userInvocable: boolean
  /** Whether a lean session can run it (`isLeanCompatibleSkill`): a skill that forks a subagent cannot. */
  leanCompatible?: boolean
  version?: string
  /** A market release distinct from the version declared in SKILL.md. */
  installedVersion?: string | null
  contentLength: number
  hasDirectory: boolean
  pluginName?: string
}

type SkillSource = SkillMeta['source']

type FileTreeNode = {
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileTreeNode[]
}

type SkillFile = {
  path: string
  content: string
  language: string
  frontmatter?: Record<string, unknown>
  body?: string
  isEntry?: boolean
}

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_FILES = 50
const MAX_FILE_SIZE = 100 * 1024 // 100 KB
const SKIP_ENTRIES = new Set(['node_modules', '.git', '__pycache__', '.DS_Store'])

const LANG_MAP: Record<string, string> = {
  md: 'markdown', ts: 'typescript', tsx: 'typescript',
  js: 'javascript', jsx: 'javascript', json: 'json',
  yaml: 'yaml', yml: 'yaml', sh: 'bash', bash: 'bash',
  py: 'python', toml: 'toml', css: 'css', html: 'html',
  txt: 'text', xml: 'xml', sql: 'sql', rs: 'rust', go: 'go',
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function detectLanguage(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  return LANG_MAP[ext] || 'text'
}

function normalizeFrontmatter(content: string, sourcePath?: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  const parsed = parseFrontmatter(content, sourcePath)
  return {
    frontmatter: parsed.frontmatter as Record<string, unknown>,
    body: parsed.content,
  }
}

type SkillReadScope = { cwd?: string; mobile?: MobileExtensionScope; browserList?: boolean }

async function getSkillReadScope(url: URL, requireProject = true): Promise<SkillReadScope> {
  const cwd = url.searchParams.get('cwd') || undefined
  if (!isMobileSidecar()) return { cwd }
  if ((requireProject && !cwd) || url.searchParams.getAll('cwd').length > 1) {
    throw ApiError.badRequest('Expected one mobile project cwd')
  }
  const mobile = await mobileExtensionScope(cwd)
  return { cwd: mobile.cwd, mobile }
}

// Follow valid aliases for I/O, keeping their original names and paths in the API.
async function skillReadPath(candidate: string, mobile?: MobileExtensionScope) {
  return mobile ? mobile.readPath(candidate) : candidate
}

async function skillEntryFile(skillDir: string, mobile?: MobileExtensionScope): Promise<string | null> {
  const dir = await skillReadPath(skillDir, mobile)
  if (!dir) return null
  const file = await skillReadPath(path.join(dir, 'SKILL.md'), mobile)
  if (!file || !(await fs.stat(file).catch(() => null))?.isFile()) return null
  return file
}

// The browser needs just the YAML header and a size estimate. Stop at the
// closing fence and keep a missing or unterminated header out of the preview.
async function readSkillHeader(file: string) {
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Expected a skill file')
    const empty = { raw: '', contentLength: stat.size, truncated: false }
    const bytes = Buffer.allocUnsafe(Math.min(stat.size, MAX_FILE_SIZE))
    let offset = 0
    let lineStart = 0
    let reads = 0
    while (offset < bytes.length) {
      // The shortest closing line is "---\n". Never read past its newline,
      // even for a small file whose entire body would fit in a single buffer.
      const lineLength = offset - lineStart
      const possibleFence = lineLength > 0 && bytes[lineStart] === 45 &&
        (lineLength < 3 || bytes.toString('utf8', lineStart, lineStart + 3) === '---')
      const window = possibleFence ? Math.max(1, 4 - lineLength) : 4
      const length = Math.min(offset < 3 ? 3 - offset : window, bytes.length - offset)
      // Start asynchronously and yield again at least every 512 bytes without
      // scheduling a separate worker-pool job for each four-byte probe.
      const bytesRead = reads++ % 128 === 0
        ? (await handle.read(bytes, offset, length, offset)).bytesRead
        : readSync(handle.fd, bytes, offset, length, offset)
      if (!bytesRead) break
      const end = offset + bytesRead
      if (end === 3 && bytes.toString('utf8', 0, end) !== '---') return empty
      for (let i = offset; i < end; i++) {
        // A Markdown rule or a heading starting with dashes isn't a YAML header.
        if (!lineStart && i >= 3 && ![9, 10, 13, 32].includes(bytes[i]!)) return empty
        if (bytes[i] !== 10 && i + 1 !== stat.size) continue
        const fence = /^---[\t ]*\r?\n?$/.test(bytes.toString('utf8', lineStart, i + 1))
        if (!lineStart && !fence) return empty
        if (lineStart && fence) return { ...empty, raw: bytes.toString('utf8', 0, i + 1) }
        lineStart = i + 1
      }
      offset = end
    }
    // Truncated YAML could hide a restrictive user-invocable or context field.
    return { ...empty, truncated: stat.size > offset }
  } finally {
    await handle.close()
  }
}

async function hasMarketMarker(skillDir: string) {
  const marker = await fs.lstat(path.join(skillDir, MARKET_META_FILENAME)).catch(() => null)
  return marker?.isFile()
}

function recordedVersion(record: MarketMeta | null, inspected?: MarketMeta) {
  if (!record || (record.source === 'clawhub' && !record.owner)) return null
  if (inspected && (record.id !== inspected.id || record.owner !== inspected.owner ||
      record.installedAt !== inspected.installedAt || record.version !== inspected.version)) return null
  return record.version?.trim() || null
}

// A phone may browse aliases within its workspace. Only the original user
// directory can supply a market record, without opening the host's receipt store.
async function applyMobileMarketMeta(mobile: MobileExtensionScope, skillDir: string, meta: SkillMeta) {
  if (meta.source !== 'user' || meta.rootFlavor !== 'claude') return
  const root = mobile.user.find(item => item.flavor === 'claude')
  if (root?.path !== path.dirname(skillDir)) return
  const marker = path.join(skillDir, MARKET_META_FILENAME)
  if (await mobile.readPath(marker) !== marker) return
  try {
    const file = await fs.lstat(marker)
    if (!file.isFile() || file.nlink !== 1 || file.size > 64 * 1024) return
    const record = parseMarketMeta(JSON.parse(await fs.readFile(marker, 'utf8')))
    if (!record || sanitizeDirName(record.slug) !== meta.name) return
    const entry = await fs.lstat(path.join(skillDir, 'SKILL.md'))
    meta.installedVersion = entry.isFile() && entry.nlink === 1 ? recordedVersion(record) : null
    return record
  } catch {
    // Missing or invalid metadata must not hide a readable custom skill.
    return
  }
}

async function loadSkillMeta(
  skillDir: string,
  skillName: string,
  source: SkillSource,
  pluginName?: string,
  rootFlavor?: SkillRootFlavor,
  { mobile, browserList }: SkillReadScope = {},
): Promise<SkillMeta | null> {
  const skillFile = mobile ? await skillEntryFile(skillDir, mobile) : path.join(skillDir, 'SKILL.md')
  if (!skillFile) return null
  try {
    const header = browserList && !mobile ? await readSkillHeader(skillFile) : undefined
    const raw = header?.raw ?? await fs.readFile(skillFile, 'utf-8')
    const { frontmatter, body } = normalizeFrontmatter(raw, skillFile)

    const description =
      (frontmatter.description as string) ||
      body
        .split('\n')
        .find((l) => l.trim().length > 0)
        ?.trim() ||
      'No description'

    const context = typeof frontmatter.context === 'string' ? frontmatter.context : undefined
    return {
      name: skillName,
      displayName: (frontmatter.name as string) || undefined,
      description,
      source,
      rootFlavor,
      context,
      userInvocable: !header?.truncated && frontmatter['user-invocable'] !== false,
      leanCompatible: !header?.truncated && isLeanCompatibleSkill({ type: 'prompt', context, source }),
      version: frontmatter.version != null ? String(frontmatter.version) : undefined,
      contentLength: header?.contentLength ?? raw.length,
      hasDirectory: true,
      pluginName,
    }
  } catch {
    return null
  }
}

async function buildFileTree(
  dirPath: string,
  mobile?: MobileExtensionScope,
): Promise<{ tree: FileTreeNode[]; files: SkillFile[] }> {
  const tree: FileTreeNode[] = []
  const files: SkillFile[] = []
  let fileCount = 0

  async function walk(currentPath: string, nodes: FileTreeNode[], prefix = '') {
    if (fileCount >= MAX_FILES) return

    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(currentPath, { withFileTypes: true })
    } catch {
      return
    }

    // directories first, then alphabetical
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    for (const entry of entries) {
      if (fileCount >= MAX_FILES) break
      if (SKIP_ENTRIES.has(entry.name) || entry.name.startsWith('.')) continue

      const relPath = path.join(prefix, entry.name)
      // The entry point may itself be a link. Keep the existing tree policy
      // for other links so a skill cannot pull in unrelated directory trees.
      const linkedEntry = mobile && entry.isSymbolicLink() && relPath === 'SKILL.md'
      if (!entry.isDirectory() && !entry.isFile() && !linkedEntry) continue
      const fullPath = await skillReadPath(path.join(currentPath, entry.name), mobile)
      if (!fullPath) continue

      if (entry.isDirectory()) {
        const node: FileTreeNode = {
          name: entry.name,
          path: relPath,
          type: 'directory',
          children: [],
        }
        nodes.push(node)
        await walk(fullPath, node.children!, relPath)
        if (node.children!.length === 0) delete node.children
      } else {
        nodes.push({ name: entry.name, path: relPath, type: 'file' })

        try {
          const stat = await fs.stat(fullPath)
          if (stat.isFile() && stat.size <= MAX_FILE_SIZE) {
            const content = await fs.readFile(fullPath, 'utf-8')
            const language = detectLanguage(entry.name)
            const isEntry = relPath === 'SKILL.md'

            if (isEntry && language === 'markdown') {
              const { frontmatter, body } = normalizeFrontmatter(content, fullPath)
              files.push({
                path: relPath,
                content: body,
                body,
                frontmatter,
                language,
                isEntry: true,
              })
            } else {
              files.push({
                path: relPath,
                content,
                language,
                isEntry: false,
              })
            }
            fileCount++
          }
        } catch {
          // skip unreadable files
        }
      }
    }
  }

  const root = await skillReadPath(dirPath, mobile)
  if (root) await walk(root, tree)
  return { tree, files }
}

async function collectSkillsFromRoots(
  skillRoots: SkillRoot[],
  source: SkillSource,
  scope: SkillReadScope = {},
): Promise<SkillMeta[]> {
  const skills: SkillMeta[] = []
  const seenNames = new Set<string>()

  for (const root of skillRoots) {
    const dir = await skillReadPath(root.path, scope.mobile)
    if (!dir) continue
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (
        (!entry.isDirectory() && !entry.isSymbolicLink()) ||
        entry.name.startsWith('.') ||
        // First root wins. Roots are ordered `.claude` before `.agents`, so a
        // skill present in both conventions is reported once, as `.claude`.
        seenNames.has(entry.name)
      ) {
        continue
      }

      const skillDir = path.join(dir, entry.name)
      const meta = await loadSkillMeta(
        skillDir,
        entry.name,
        source,
        undefined,
        root.flavor,
        scope,
      )
      if (!meta) continue

      if (scope.browserList && source === 'user' && root.flavor === 'claude') {
        if (scope.mobile) {
          await applyMobileMarketMeta(scope.mobile, skillDir, meta)
        } else if (await hasMarketMarker(skillDir)) {
          const file = await fs.lstat(path.join(skillDir, 'SKILL.md')).catch(() => null)
          meta.installedVersion = entry.isDirectory() && file?.isFile() && file.nlink === 1
            ? recordedVersion(await readInstalledMarketMeta(entry.name))
            : null
        }
      }
      seenNames.add(entry.name)
      skills.push(meta)
    }
  }

  return skills
}

function skillRoots(source: 'user' | 'project', { cwd, mobile }: SkillReadScope): SkillRoot[] {
  if (mobile) return mobile[source]
  return source === 'user' ? getUserSkillRoots() : getProjectSkillRoots(cwd ?? getCwd())
}

type SkillLocation = {
  skillDir: string
  pluginName?: string
  rootFlavor?: SkillRootFlavor
  meta?: SkillMeta
}

async function resolveSkillDir(
  source: SkillSource,
  name: string,
  scope: SkillReadScope,
): Promise<SkillLocation | null> {
  if (source === 'plugin') {
    return (await collectPluginSkillDirectories(scope)).get(name) ?? null
  }

  for (const root of skillRoots(source, scope)) {
    const skillDir = path.join(root.path, name)
    if (scope.mobile) {
      // Skip the same invalid or out-of-scope copies as the listing.
      const dir = await skillReadPath(root.path, scope.mobile)
      if (!dir) continue
      const meta = await loadSkillMeta(path.join(dir, name), name, source, undefined, root.flavor, scope)
      if (meta) return { skillDir, rootFlavor: root.flavor, meta }
    } else if ((await fs.stat(skillDir).catch(() => null))?.isDirectory()) {
      return { skillDir, rootFlavor: root.flavor }
    }
  }
  return null
}

type PluginSkillLocation = {
  skillDir: string
  pluginName: string
}

export type SkillSlashCommand = {
  name: string
  description: string
  argumentHint?: string
  kind: 'command' | 'skill'
  source?: SkillSource
}

async function collectLegacySlashCommands(cwd: string, lean = false): Promise<SkillSlashCommand[]> {
  const commands = await getSkillDirCommands(cwd)
  return commands
    .filter((command) =>
      (!lean || isLeanCompatibleSkill(command)) &&
      command.type === 'prompt' &&
      command.loadedFrom === 'commands_DEPRECATED' &&
      command.userInvocable !== false &&
      !command.isHidden)
    .map((command) => ({
      name: command.name,
      description: command.description || '',
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      kind: 'command' as const,
    }))
}

function buildPluginSkillName(pluginName: string, skillDir: string): string {
  return `${pluginName}:${path.basename(skillDir)}`
}

async function collectPluginSkillDirectories({ cwd, mobile }: SkillReadScope): Promise<Map<string, PluginSkillLocation>> {
  const locations = new Map<string, PluginSkillLocation>()

  let enabledPlugins: LoadedPlugin[]
  try {
    resetSettingsCache()
    clearInstalledPluginsCache()
    if (cwd) {
      // Match capability mentions on the very first request. A cache miss
      // in this project must never fall back to another project's plugins.
      enabledPlugins = mobile
        ? (await readMobilePlugins(mobile))?.enabled ?? []
        : (await loadInstalledPluginsForProject(cwd)).enabled
    } else {
      clearPluginCache('skills-api-external-plugin-state')
      const result = await loadAllPluginsCacheOnly()
      enabledPlugins = result.errors.some(error => error.type === 'plugin-cache-miss')
        ? (await loadAllPlugins()).enabled : result.enabled
    }
  } catch {
    return locations
  }

  async function register(pluginName: string, skillDir: string): Promise<boolean> {
    if (!await skillEntryFile(skillDir, mobile)) return false
    const name = buildPluginSkillName(pluginName, skillDir)
    if (!locations.has(name)) locations.set(name, { skillDir, pluginName })
    return true
  }

  for (const plugin of enabledPlugins) {
    const candidateRoots = [plugin.skillsPath, ...(plugin.skillsPaths ?? [])]

    for (const root of candidateRoots) {
      if (!root) continue

      const dir = await skillReadPath(root, mobile)
      if (!dir || await register(plugin.name, root)) continue

      let entries: import('fs').Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

        await register(plugin.name, path.join(root, entry.name))
      }
    }
  }

  return locations
}

async function collectPluginSkills(scope: SkillReadScope): Promise<SkillMeta[]> {
  const locations = await collectPluginSkillDirectories(scope)
  const skills: SkillMeta[] = []

  for (const [name, location] of locations) {
    const meta = await loadSkillMeta(
      location.skillDir,
      name,
      'plugin',
      location.pluginName,
      undefined,
      scope,
    )
    if (meta) {
      skills.push(meta)
    }
  }

  return skills
}

async function collectAllSkills(scope: SkillReadScope): Promise<SkillMeta[]> {
  const [userSkills, projectSkills, pluginSkills] = await Promise.all([
    collectSkillsFromRoots(skillRoots('user', scope), 'user', scope),
    collectSkillsFromRoots(skillRoots('project', scope), 'project', scope),
    collectPluginSkills(scope),
  ])

  const skills = [...userSkills, ...projectSkills, ...pluginSkills]
  skills.sort((a, b) => a.name.localeCompare(b.name))
  return skills
}

export async function collectUserSkillNames(): Promise<Set<string>> {
  const skills = await collectSkillsFromRoots(getUserSkillRoots(), 'user')
  return new Set(skills.map((skill) => skill.name))
}

/**
 * Built-ins and bundled skills, shaped like the slash-command list.
 *
 * These exist only inside the binary, so no amount of directory scanning finds
 * them. Loaded on first use rather than at module scope: pulling in the command
 * graph costs a few hundred milliseconds, and a server that never serves a
 * slash-command request should not pay it.
 */
async function collectCompiledInSlashCommands(lean: boolean): Promise<SkillSlashCommand[]> {
  try {
    const [{ getCompiledInCommands }, { supportsHeadlessSlashCommand }] =
      await Promise.all([
        import('../../commands.js'),
        import('../../commands/headless.js'),
      ])
    return getCompiledInCommands()
      .filter(
        command =>
          command.userInvocable !== false &&
          // The session this list stands in for runs the CLI headlessly, so a
          // command it could not execute must not be offered.
          supportsHeadlessSlashCommand(command) &&
          // The desktop runs whatever a lean list offers. This process cannot
          // apply the runtime's local-command table to another session's
          // profile, so lean keeps compatible skills only; the desktop offers
          // the local built-ins lean keeps from its mirror of that table.
          (!lean || isLeanCompatibleSkill(command)),
      )
      .map(command => ({
        name: command.name,
        description: command.description || '',
        kind: command.type === 'prompt' && command.source === 'bundled' ? 'skill' : 'command',
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      }))
  } catch (error) {
    // A fallback that throws would blank the whole slash menu, so degrade to
    // disk-only skills — the behaviour this function was added to improve on.
    // It must be loud, though: the failure mode is a menu that is quietly
    // missing entries, which reads as "that command does not exist".
    console.warn(
      `[skills] built-in slash commands unavailable, listing disk skills only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return []
  }
}

export async function listSkillSlashCommands(
  cwd?: string,
  options: {
    /**
     * Include the commands compiled into the binary. Only correct while no CLI
     * has spoken for the session: this process evaluates each command's
     * availability against its own state, which is close to the CLI's but not
     * identical, so once the real list arrives it must win outright rather than
     * be topped up with guesses.
     */
    includeCompiledIn?: boolean
    agentProfile?: 'lean'
  } = {},
): Promise<SkillSlashCommand[]> {
  const mobile = isMobileSidecar() ? await mobileExtensionScope(cwd) : undefined
  const requestedCwd = mobile?.cwd ?? (cwd || getCwd())
  const [skills, legacyCommands, compiledInCommands] = await Promise.all([
    collectAllSkills({ cwd: mobile?.cwd ?? cwd, mobile }),
    collectLegacySlashCommands(requestedCwd, options.agentProfile === 'lean'),
    options.includeCompiledIn === false
      ? Promise.resolve([])
      : collectCompiledInSlashCommands(options.agentProfile === 'lean'),
  ])

  // Same precedence the CLI loader applies, so the composer menu and the
  // command it runs always come from one file. See outranksClaimedSkill.
  const byName = new Map<
    string,
    { command: SkillSlashCommand; flavor: SkillRootFlavor | undefined; leanCompatible?: boolean }
  >()

  for (const skill of skills) {
    if (!skill.userInvocable) continue
    const claimed = byName.get(skill.name)
    if (
      claimed !== undefined &&
      !outranksClaimedSkill(claimed.flavor, skill.rootFlavor)
    ) {
      continue
    }
    byName.set(skill.name, {
      command: {
        name: skill.name,
        description: skill.description || '',
        kind: 'skill',
        source: skill.source,
      },
      flavor: skill.rootFlavor,
      leanCompatible: isLeanCompatibleSkill({ type: 'prompt', context: skill.context, source: skill.source }),
    })
  }

  for (const command of legacyCommands) {
    if (!byName.has(command.name)) {
      byName.set(command.name, { command, flavor: undefined })
    }
  }

  // Last, and only to fill gaps: a same-named skill on disk is what the CLI
  // would actually run, so it keeps the entry.
  for (const command of compiledInCommands) {
    if (!byName.has(command.name)) {
      byName.set(command.name, { command, flavor: undefined })
    }
  }

  return [...byName.values()]
    .filter(claim => options.agentProfile !== 'lean' || claim.leanCompatible !== false)
    .map(claim => claim.command)
    .sort((a, b) => a.name.localeCompare(b.name))
}

// ─── Router ──────────────────────────────────────────────────────────────────

export async function handleSkillsApi(
  req: Request,
  url: URL,
  segments: string[],
): Promise<Response> {
  try {
    if (req.method !== 'GET') {
      throw new ApiError(405, `Method ${req.method} not allowed`, 'METHOD_NOT_ALLOWED')
    }

    const sub = segments[2]

    switch (sub) {
      case undefined:
        return await listSkills(url)
      case 'commands': {
        const directories = url.searchParams.getAll('cwd')
        const mobile = isMobileSidecar()
        const cwd = directories[0] || (mobile ? undefined : getCwd())
        if (mobile) {
          // listSkillSlashCommands validates the same project for every caller.
          if (directories.length > 1) throw ApiError.badRequest('Ambiguous mobile project cwd')
        } else {
          if (!cwd || !path.isAbsolute(cwd) || cwd.includes('\0')) throw ApiError.badRequest('cwd must be an absolute directory path')
          const directory = await fs.stat(cwd).catch(() => null)
          if (!directory?.isDirectory()) throw ApiError.badRequest('cwd must be an existing directory')
        }
        const lean = url.searchParams.get('agentProfile') === 'lean'
        return Response.json({ commands: await listSkillSlashCommands(cwd, {
          includeCompiledIn: !lean,
          agentProfile: lean ? 'lean' : undefined,
        }) })
      }
      case 'mentions': {
        const scope = await getSkillReadScope(url, false)
        const cwd = scope.cwd ?? getCwd()
        if (url.searchParams.get('engine') === 'antigravity') {
          if (scope.mobile) throw ApiError.notFound('Unavailable mobile engine')
          if (!path.isAbsolute(cwd) || cwd.includes('\0')) throw ApiError.badRequest('Invalid skill directory')
          const { listAntigravitySkills } = await import('../services/antigravityTurnTools.js')
          return Response.json(await listAntigravitySkills(cwd))
        }
        const { listCapabilityMentions } = await import('../services/capabilityMentionService.js')
        const mentions = await listCapabilityMentions(cwd, {
          mobile: scope.mobile,
          providerId: url.searchParams.get('providerId') || undefined,
          agentProfile: url.searchParams.get('agentProfile') === 'lean' ? 'lean' : undefined,
        })
        if (scope.mobile) {
          // The command loader follows aliases. Match the entry check used by mobile detail.
          const visible: typeof mentions.skills = []
          for (const skill of mentions.skills) {
            if (skill.path && skill.source !== 'bundled' && !await skillEntryFile(skill.path, scope.mobile)) continue
            visible.push(skill)
          }
          mentions.skills = visible
        }
        return Response.json(mentions)
      }
      case 'detail':
        return await getSkillDetail(url)
      default:
        throw ApiError.notFound(`Unknown skills endpoint: ${sub}`)
    }
  } catch (error) {
    return errorResponse(error)
  }
}

// ─── Handlers ────────────────────────────────────────────────────────────────

async function listSkills(url: URL): Promise<Response> {
  const scope = await getSkillReadScope(url)
  if (!scope.mobile) await recoverMarketRemovals()
  const skills = await collectAllSkills({ ...scope, browserList: true })
  return Response.json({ skills })
}

async function getSkillDetail(url: URL): Promise<Response> {
  const source = url.searchParams.get('source')
  const name = url.searchParams.get('name')

  if (!source || !name) {
    throw ApiError.badRequest('Missing required query parameters: source, name')
  }

  const scope = await getSkillReadScope(url)
  // Mobile skill names are single directory entries, including custom names
  // with consecutive dots. Hidden folders are never listed.
  if (name.includes('/') || name.includes('\\') ||
    (scope.mobile ? name.startsWith('.') || name.includes('\0') : name.includes('..'))) {
    throw ApiError.badRequest('Invalid skill name')
  }

  if (source !== 'user' && source !== 'project' && source !== 'plugin') {
    throw ApiError.badRequest(`Unsupported source: ${source}`)
  }

  if (!scope.mobile && source === 'user') await recoverMarketRemovals(name)
  const resolved = await resolveSkillDir(source, name, scope)

  if (!resolved) {
    throw ApiError.notFound(`Skill not found: ${name}`)
  }

  const { skillDir, rootFlavor } = resolved
  const userInstall = source === 'user' && rootFlavor === 'claude'
  const install = userInstall && !scope.mobile ? await inspectLocalInstallation(name) : undefined
  const meta = resolved.meta ?? await loadSkillMeta(
    skillDir,
    name,
    source,
    resolved.pluginName,
    rootFlavor,
    scope,
  )
  if (!meta) {
    throw ApiError.notFound(`Skill missing SKILL.md: ${name}`)
  }

  const { tree, files } = await buildFileTree(skillDir, scope.mobile)
  if (scope.mobile) {
    const marketMeta = await applyMobileMarketMeta(scope.mobile, skillDir, meta)
    return Response.json({ detail: { meta, tree, files, skillRoot: skillDir, marketMeta } })
  }
  if (install) {
    meta.installedVersion = recordedVersion(await readInstalledMarketMeta(name), install.marketMeta)
    const current = await inspectLocalInstallation(name)
    if (install.skillRoot !== skillDir || current?.marketUninstallToken !== install.marketUninstallToken ||
        current.localUninstall.instanceId !== install.localUninstall.instanceId) {
      throw ApiError.conflict('Local skill changed while loading its files')
    }
  } else if (userInstall && await hasMarketMarker(skillDir)) {
    meta.installedVersion = null
  }

  return Response.json({
    detail: { meta, tree, files, skillRoot: skillDir, ...install },
  })
}
