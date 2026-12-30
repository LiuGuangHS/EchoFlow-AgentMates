import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getProjectSkillRoots } from '../skills/skillRoots.js'
import * as bundledCli from './desktopBundledCli.js'
import { getProjectDirsUpToHome, loadMarkdownFilesForSubdir, walkProjectDirsUpToHome } from './markdownConfigLoader.js'
import { parseAgentFromMarkdown } from '../tools/AgentTool/loadAgentsDir.js'

test('the mobile default project and a named session only discover their own project configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-mobile-project-'))
  const mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(false)
  const project = join(root, 'project')
  const workDir = join(project, 'named')
  try {
    await mkdir(join(root, '.git'))
    for (const dir of [root, project, workDir]) {
      for (const subdir of ['skills', 'commands', 'workflows']) {
        await mkdir(join(dir, '.claude', subdir), { recursive: true })
      }
    }
    expect(walkProjectDirsUpToHome(workDir)).toEqual([workDir, project, root])
    mobile.mockReturnValue(true)
    for (const dir of [project, workDir]) {
      expect(walkProjectDirsUpToHome(dir + '/.')).toEqual([dir])
      expect(getProjectSkillRoots(dir).map(item => item.path)).toEqual([join(dir, '.claude', 'skills')])
      for (const subdir of ['commands', 'workflows'] as const) {
        expect(getProjectDirsUpToHome(subdir, dir)).toEqual([join(dir, '.claude', subdir)])
      }
    }
  } finally {
    mobile.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('mobile worktree discovery keeps user commands and skips the desktop main checkout fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-mobile-worktree-'))
  const main = join(root, 'main')
  const worktree = join(root, 'project', 'named')
  const entry = join(main, '.git', 'worktrees', 'named')
  const user = join(root, 'user')
  const oldConfig = process.env.CLAUDE_CONFIG_DIR
  const oldNative = process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
  const mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(false)
  try {
    process.env.CLAUDE_CONFIG_DIR = user
    process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = '1'
    await mkdir(entry, { recursive: true })
    await mkdir(worktree, { recursive: true })
    await writeFile(join(worktree, '.git'), 'gitdir: ' + entry + '\n')
    await writeFile(join(entry, 'commondir'), '../..\n')
    await writeFile(join(entry, 'gitdir'), join(worktree, '.git') + '\n')
    for (const base of [user, join(main, '.claude')]) {
      await mkdir(join(base, 'commands'), { recursive: true })
      await writeFile(join(base, 'commands', 'fixture.md'), 'Fixture command')
    }
    const commandSources = async () => {
      loadMarkdownFilesForSubdir.cache.clear?.()
      const commands = await loadMarkdownFilesForSubdir('commands', worktree)
      return commands.filter(item => item.content === 'Fixture command').map(item => item.source)
    }
    expect(await commandSources()).toEqual(['userSettings', 'projectSettings'])
    mobile.mockReturnValue(true)
    expect(await commandSources()).toEqual(['userSettings'])
  } finally {
    mobile.mockRestore()
    loadMarkdownFilesForSubdir.cache.clear?.()
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    if (oldNative === undefined) delete process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
    else process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = oldNative
    await rm(root, { recursive: true, force: true })
  }
})

async function withMobileAgents(run: (dirs: {
  user: string
  project: string
  other: string
  load: (mobile?: boolean, cwd?: string) => Promise<string[]>
}) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'markdown-mobile-agents-')))
  const cwd = join(root, 'project', 'named')
  const user = join(root, '.claude', 'agents')
  const project = join(cwd, '.claude', 'agents')
  const other = join(root, 'project', 'other', '.claude', 'agents')
  const env = {
    CLAUDE_APP_ROOT: root,
    CLAUDE_CONFIG_DIR: join(root, '.claude'),
    CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: '1',
  }
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
  const sidecar = spyOn(bundledCli, 'isMobileSidecar')
  try {
    Object.assign(process.env, env)
    for (const dir of [user, cwd, other]) await mkdir(dir, { recursive: true })
    await mkdir(join(cwd, '.git'))
    await run({
      user, project, other,
      async load(mobile = true, workDir = cwd) {
        sidecar.mockReturnValue(mobile)
        loadMarkdownFilesForSubdir.cache.clear?.()
        const files = await loadMarkdownFilesForSubdir('agents', workDir)
        return files.filter(file => file.source !== 'policySettings').map(file => file.filePath)
      },
    })
  } finally {
    sidecar.mockRestore()
    loadMarkdownFilesForSubdir.cache.clear?.()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
}

test('mobile agents exclude cross-project file, directory and hard links while desktop follows links', () =>
  withMobileAgents(async ({ user, project, other, load }) => {
    await mkdir(project, { recursive: true })
    const personal = join(user, 'personal.md')
    const external = join(other, 'external.md')
    await writeFile(personal, 'Personal')
    await writeFile(external, 'Other project')
    await symlink(external, join(user, 'file.md'))
    await symlink(other, join(project, 'folder'), 'dir')
    await link(external, join(project, 'hard.md'))
    expect(await load(false)).toContain(join(user, 'file.md'))
    expect(await load()).toEqual([personal])
  }))

test('mobile agents keep the real project target before a user alias can claim its inode', () =>
  withMobileAgents(async ({ user, project, load }) => {
    const team = join(project, 'team')
    const target = join(team, 'review.md')
    await mkdir(team, { recursive: true })
    await writeFile(target, '---\nname: review\ndescription: Reviewer\n---\nReview.')
    await symlink(team, join(user, 'alias'), 'dir')
    await symlink(team, join(project, 'alias'), 'dir')
    expect(await load()).toEqual([target])
  }))

test('mobile agents reject a linked config root and an out-of-scope cwd', () =>
  withMobileAgents(async ({ project, other, load }) => {
    await writeFile(join(other, 'external.md'), 'Other project')
    await symlink(join(other, '..'), join(project, '..'), 'dir')
    expect(await load()).toEqual([])
    await expect(load(true, other)).rejects.toMatchObject({ statusCode: 400 })
  }))

test('discovers project commands without a system ripgrep or a file-search override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-native-fallback-'))
  try {
    const project = join(root, 'project')
    const user = join(root, 'user')
    for (const base of [join(project, '.claude'), user]) {
      const dir = join(base, 'commands', 'nested')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'example.md'), 'Run a local check.')
    }
    // Bun.which can retain the process startup PATH. Probe in a fresh process.
    const child = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '--no-install', '-e', `
        import { getRipgrepStatus } from './ripgrep.ts'
        import { loadMarkdownFilesForSubdir } from './markdownConfigLoader.ts'
        const commands = await loadMarkdownFilesForSubdir('commands', process.env.PROJECT_DIR)
        console.log(JSON.stringify({
          mode: getRipgrepStatus().mode,
          paths: commands.filter(item => item.content === 'Run a local check.').map(item => item.filePath).sort(),
        }))
      `],
      cwd: import.meta.dir,
      env: {
        ...process.env, HOME: root, PATH: root, PROJECT_DIR: project, CLAUDE_CONFIG_DIR: user,
        USE_BUILTIN_RIPGREP: '0', CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: '0',
      },
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!)).toEqual({
      mode: 'unavailable',
      paths: [
        join(project, '.claude', 'commands', 'nested', 'example.md'),
        join(user, 'commands', 'nested', 'example.md'),
      ].sort(),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('markdown agent hash follows the parsed bytes through the common loader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-agent-source-'))
  const oldConfig = process.env.CLAUDE_CONFIG_DIR, oldHome = process.env.HOME, oldNative = process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = join(root, 'user')
  process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = '1'
  const project = join(root, 'project'), dir = join(project, '.claude', 'agents')
  const content = '---\nname: fixture\ndescription: Fixture agent\n---\nOriginal instructions.\n'
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'fixture.md'), content)
    loadMarkdownFilesForSubdir.cache.clear?.()
    const file = (await loadMarkdownFilesForSubdir('agents', project)).find(item => item.filePath === join(dir, 'fixture.md'))
    expect(file?.sourceContentHash).toBe(createHash('sha256').update(content).digest('hex'))
    const parsed = parseAgentFromMarkdown(file!.filePath, file!.baseDir, file!.frontmatter, file!.content, file!.source, file!.sourceContentHash)
    expect(parsed?.sourceContentHash).toBe(file!.sourceContentHash)
    expect(parsed?.rawSystemPrompt).toBe('Original instructions.')
  } finally {
    loadMarkdownFilesForSubdir.cache.clear?.()
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldNative === undefined) delete process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
    else process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = oldNative
    await rm(root, { recursive: true, force: true })
  }
})
