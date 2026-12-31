import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import {
  getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot,
} from '../../bootstrap/state.js'
import { getAutoMemPath } from '../../memdir/paths.js'
import { projectMemoryIdentity } from '../../memdir/projectMemory.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { sanitizePath } from '../../utils/path.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { getAgentMemoryDir, getAgentMemoryEntrypoint, isAgentMemoryPath } from './agentMemory.js'
import { parseAgentFromJson } from './loadAgentsDir.js'

let home: string
let remote: string
let original: { env: NodeJS.ProcessEnv; cwd: string; project: string }

function restart(root: string) {
  setOriginalCwd(root)
  setProjectRoot(root)
  resetSettingsCache()
  getAutoMemPath.cache.clear?.()
}

beforeEach(async () => {
  original = { env: { ...process.env }, cwd: getOriginalCwd(), project: getProjectRoot() }
  home = await mkdtemp(join(tmpdir(), 'remote-agent-memory-'))
  const data = join(home, 'data')
  remote = join(data, 'remote')
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CONFIG_DIR: data,
    CLAUDE_CODE_REMOTE_MEMORY_DIR: remote,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
})

afterEach(async () => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, original.env)
  setOriginalCwd(original.cwd)
  setProjectRoot(original.project)
  resetSettingsCache()
  getAutoMemPath.cache.clear?.()
  await rm(home, { recursive: true, force: true })
})

async function project(name: string) {
  const root = join(home, name)
  await mkdir(join(root, '.git'), { recursive: true })
  return root
}

async function put(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text, { flag: 'wx' })
}

function localFile() {
  return getAgentMemoryEntrypoint('reviewer', 'local')
}

function prompt(memory: 'local' | 'user' = 'local') {
  // The prompt reads the real index synchronously but schedules an unawaited mkdir.
  const mkdirSpy = spyOn(getFsImplementation(), 'mkdir').mockResolvedValue(undefined)
  try {
    const agent = parseAgentFromJson('reviewer', {
      description: 'Review changes', prompt: 'Check the patch.', memory,
    })
    if (!agent) throw new Error('Missing test agent')
    return agent.getSystemPrompt()
  } finally {
    mkdirSpy.mockRestore()
  }
}

async function writePermission(file: string) {
  const context = {
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
  } as unknown as ToolUseContext
  const input = { file_path: file, content: 'new notes' }
  const decision = await runWithCwdOverride(getProjectRoot(), () => FileWriteTool.checkPermissions(input, context))
  return decision.behavior
}

test.each([['demo-a', 'demo_a'], ['甲方', '乙方']])(
  'remote local agent prompts and writes stay with each project across restarts for %s and %s',
  async (first, second) => {
    const a = await project(first)
    const b = await project(second)
    restart(a)
    const file = localFile()
    await put(file, 'ONLY_FIRST_PROJECT')
    expect(prompt()).toContain('ONLY_FIRST_PROJECT')
    expect(await writePermission(file)).toBe('allow')

    restart(b)
    expect(prompt()).not.toContain('ONLY_FIRST_PROJECT')
    expect(localFile()).not.toBe(file)
    expect(isAgentMemoryPath(file)).toBe(false)
    expect(await writePermission(file)).not.toBe('allow')
    await put(localFile(), 'ONLY_SECOND_PROJECT')
    expect(prompt()).toContain('ONLY_SECOND_PROJECT')
    restart(a)
    expect(localFile()).toBe(file)
    expect(prompt()).toContain('ONLY_FIRST_PROJECT')
    expect(prompt()).not.toContain('ONLY_SECOND_PROJECT')
  },
)

test('remote local agent recognition excludes unrelated projects and lookalike directories', async () => {
  restart(await project('other'))
  const other = localFile()
  restart(await project('current'))
  const current = localFile()
  expect(isAgentMemoryPath(current)).toBe(true)
  expect(isAgentMemoryPath(other)).toBe(false)
  expect(await writePermission(other)).not.toBe('allow')
  const projectDir = dirname(getAutoMemPath())
  expect(isAgentMemoryPath(join(projectDir, 'archive', 'agent-memory-local', 'notes.md'))).toBe(false)
  expect(isAgentMemoryPath(join(projectDir, 'agent-memory-local-copy', 'notes.md'))).toBe(false)
  expect(() => getAgentMemoryDir('../other', 'local')).toThrow()
  expect(getAgentMemoryDir('plugin:reviewer', 'user')).toBe(join(remote, 'agent-memory', 'plugin-reviewer') + sep)
  runWithCwdOverride(getProjectRoot(), () => {
    expect(getAgentMemoryDir('reviewer', 'project')).toBe(join(getProjectRoot(), '.claude', 'agent-memory', 'reviewer') + sep)
    delete process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
    expect(getAgentMemoryDir('reviewer', 'local')).toBe(join(getProjectRoot(), '.claude', 'agent-memory-local', 'reviewer') + sep)
    expect(isAgentMemoryPath(current)).toBe(false)
  })
})

test('only an active project-local recovery selects the matching old remote agent directory', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = join(remote, 'projects', sanitizePath(await realpath(a)))
  const old = join(legacy, 'agent-memory-local', 'reviewer', 'MEMORY.md')
  const memory = join(legacy, 'memory')
  await put(old, 'ONLY_LEGACY')
  await put(join(memory, 'MEMORY.md'), 'old project notes')
  restart(a)
  const current = localFile()
  expect(current).not.toBe(old)
  await put(current, 'ONLY_NEW')
  expect(isAgentMemoryPath(old)).toBe(false)
  expect(prompt()).not.toContain('ONLY_LEGACY')

  // /memory recover writes this setting only in the chosen launch directory.
  const local = join(a, '.claude', 'settings.local.json')
  await put(local, JSON.stringify({ autoMemoryDirectory: memory }))
  restart(a)
  expect(getAutoMemPath()).toBe(memory + sep)
  expect(localFile()).toBe(old)
  expect(isAgentMemoryPath(old)).toBe(true)
  expect(await writePermission(old)).toBe('allow')
  expect(isAgentMemoryPath(current)).toBe(false)
  expect(prompt()).toContain('ONLY_LEGACY')
  await put(join(b, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: memory }))
  restart(b)
  expect(isAgentMemoryPath(old)).toBe(false)
  expect(prompt()).not.toContain('ONLY_LEGACY')
  expect(await writePermission(old)).not.toBe('allow')

  await writeFile(local, '{}')
  restart(a)
  expect(localFile()).toBe(current)
  expect(prompt()).toContain('ONLY_NEW')
  process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = memory
  restart(a)
  expect(getAutoMemPath()).toBe(memory + sep)
  expect(localFile()).toBe(current)
  expect(isAgentMemoryPath(old)).toBe(false)
  expect(await readFile(old, 'utf8')).toBe('ONLY_LEGACY')
})

test('a local auto-memory override with a mismatched project label cannot also select remote agent notes', async () => {
  const current = await project('current')
  const other = await project('other')
  const { prefix } = projectMemoryIdentity(current)
  const directory = join(remote, 'projects', prefix + '~' + Buffer.from(other).toString('base64url'))
  const foreign = join(directory, 'agent-memory-local', 'reviewer', 'MEMORY.md')
  await put(foreign, 'OTHER_PROJECT')
  restart(current)
  const own = localFile()
  await put(own, 'CURRENT_PROJECT')
  const memory = join(directory, 'memory')
  await put(join(current, '.claude', 'settings.local.json'), JSON.stringify({ autoMemoryDirectory: memory }))
  restart(current)
  expect(getAutoMemPath()).toBe(memory + sep)
  expect(localFile()).toBe(own)
  expect(prompt()).toContain('CURRENT_PROJECT')
  expect(isAgentMemoryPath(foreign)).toBe(false)
  expect(await writePermission(foreign)).not.toBe('allow')
  expect(await readFile(foreign, 'utf8')).toBe('OTHER_PROJECT')
})

test.each(['agent-memory', 'reviewer', 'topics'])('remote user memory cannot follow %s into another project', async part => {
  restart(await project('other'))
  const foreign = localFile()
  await put(foreign, 'OTHER_PROJECT')
  restart(await project('current'))
  const user = getAgentMemoryEntrypoint('reviewer', 'user')
  const link = part === 'agent-memory' ? dirname(dirname(user))
    : part === 'reviewer' ? dirname(user) : join(dirname(user), 'topics')
  const target = part === 'agent-memory' ? dirname(dirname(foreign)) : dirname(foreign)
  await mkdir(dirname(link), { recursive: true })
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  const file = part === 'topics' ? join(link, 'MEMORY.md') : user
  expect(isAgentMemoryPath(file)).toBe(false)
  expect(await writePermission(file)).not.toBe('allow')
  if (part !== 'topics') expect(() => prompt('user')).toThrow()
  expect(() => getAgentMemoryDir('../projects', 'user')).toThrow()
  expect(await readFile(foreign, 'utf8')).toBe('OTHER_PROJECT')
})

test.skipIf(process.platform === 'win32')('a user agent checks its index before building a prompt, including after restart', async () => {
  const current = await project('current')
  restart(current)
  const user = getAgentMemoryEntrypoint('reviewer', 'user')
  const notes = join(dirname(user), 'notes.md')
  await put(notes, 'USER_NOTES')
  await symlink(notes, user)
  expect(prompt('user')).toContain('USER_NOTES')
  expect(isAgentMemoryPath(user)).toBe(true)
  await unlink(user)
  const outside = join(home, 'independent', 'MEMORY.md')
  await put(outside, 'OUTSIDE_NOTES')
  await symlink(outside, user)
  restart(current)
  expect(() => prompt('user')).toThrow()
  expect(isAgentMemoryPath(user)).toBe(false)
  expect(await readFile(outside, 'utf8')).toBe('OUTSIDE_NOTES')
})

test('remote local agents share a verified worktree until its checkout changes', async () => {
  const main = await project('main')
  const worktree = join(home, 'sibling')
  const gitDir = join(main, '.git', 'worktrees', 'sibling')
  await put(join(worktree, '.git'), 'gitdir: ' + gitDir)
  await put(join(gitDir, 'commondir'), '../..')
  await put(join(gitDir, 'gitdir'), join(worktree, '.git'))
  const subdir = join(worktree, 'src')
  await mkdir(subdir)
  restart(main)
  const first = localFile()
  await put(first, 'MAIN_CHECKOUT')
  restart(subdir)
  expect(localFile()).toBe(first)
  expect(prompt()).toContain('MAIN_CHECKOUT')
  await rename(join(worktree, '.git'), join(home, 'old-backlink'))
  await mkdir(join(worktree, '.git'))
  expect(isAgentMemoryPath(first)).toBe(false)
  restart(subdir)
  expect(localFile()).not.toBe(first)
  expect(prompt()).not.toContain('MAIN_CHECKOUT')
})

test('remote local agent directories and nested links cannot borrow another project’s notes', async () => {
  restart(await project('foreign'))
  const foreign = localFile()
  await put(foreign, 'foreign notes')
  restart(await project('current'))
  const current = localFile()
  const directory = dirname(current)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(dirname(directory), { recursive: true })
  await symlink(dirname(foreign), directory, linkType)
  expect(isAgentMemoryPath(current)).toBe(false)
  expect(() => prompt()).toThrow()
  await unlink(directory)
  await mkdir(directory)
  await symlink(dirname(foreign), join(directory, 'topics'), linkType)
  expect(isAgentMemoryPath(join(directory, 'topics', 'new.md'))).toBe(false)
  if (process.platform !== 'win32') {
    await symlink(foreign, current, 'file')
    expect(isAgentMemoryPath(current)).toBe(false)
    expect(() => prompt()).toThrow()
  }
  expect(await readFile(foreign, 'utf8')).toBe('foreign notes')
})
