import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { getProjectRoot, setProjectRoot } from '../bootstrap/state.js'
import { getProjectDir } from '../utils/sessionStoragePortable.js'
import { scanMemoryFiles } from './memoryScan.js'
import { getAutoMemDailyLogPath, getAutoMemEntrypoint, getAutoMemPath, isAutoMemPath } from './paths.js'
import { resolveProjectMemory } from './projectMemory.js'
import { getTeamMemEntrypoint } from './teamMemPaths.js'

let home: string
let originalConfig: string | undefined
let originalProject: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-project-'))
  originalConfig = process.env.CLAUDE_CONFIG_DIR
  originalProject = getProjectRoot()
  process.env.CLAUDE_CONFIG_DIR = join(home, 'data')
  getAutoMemPath.cache.clear?.()
})

afterEach(async () => {
  setProjectRoot(originalProject)
  getAutoMemPath.cache.clear?.()
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  await rm(home, { recursive: true, force: true })
})

async function project(name: string) {
  const root = join(home, name)
  await mkdir(join(root, '.git'), { recursive: true })
  return root
}

async function legacyMemory(root: string) {
  const directory = join(getProjectDir(root), 'memory')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'MEMORY.md'), 'legacy')
  return directory + sep
}

test.each([
  ['demo-a', 'demo_a'],
  ['甲方', '乙方'],
])('auto-memory for %s and %s stays separate across project changes and cache resets', async (first, second) => {
  const a = await project(first)
  const b = await project(second)
  setProjectRoot(a)
  await mkdir(getAutoMemPath(), { recursive: true })
  const original = getAutoMemEntrypoint()
  await writeFile(original, 'first project')

  setProjectRoot(b)
  expect(isAutoMemPath(original)).toBe(false)
  await mkdir(getAutoMemPath(), { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'second project', { flag: 'wx' })

  getAutoMemPath.cache.clear?.()
  setProjectRoot(a)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('first project')
  setProjectRoot(b)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('second project')
})

test('a different cwd in the middle of a real transcript never grants either project the old memory', async () => {
  // Exercise a full memory ID beginning with a digit, even on a random temp root.
  const physical = await realpath(home)
  const name = Array.from({ length: 100 }, (_, index) => 'demo_' + index)
    .find(dir => /^\d/.test(createHash('sha256').update(join(physical, dir)).digest('hex')))
  if (!name) throw new Error('Missing fixture with a numeric memory ID')
  const a = await project(name.replace('_', '-'))
  const b = await project(name)
  const legacy = await legacyMemory(a)
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import path from 'node:path'
    import { spyOn } from 'bun:test'
    globalThis.MACRO = { VERSION: 'test' }
    globalThis.fetch = async () => { throw new Error('Unexpected network request') }
    const src = ${JSON.stringify(dirname(import.meta.dir))}
    const load = file => import(path.join(src, file + '.ts'))
    const b = process.cwd()
    const a = ${JSON.stringify(a)}
    const oldFile = ${JSON.stringify(join(legacy, 'MEMORY.md'))}
    const config = await load('utils/config')
    config.enableConfigs()
    spyOn(await load('utils/git'), 'getBranch').mockResolvedValue('fixture')
    const { setCwd } = await load('utils/Shell')
    const { recordTranscript, flushSessionStorage, getTranscriptPath } = await load('utils/sessionStorage')
    let previous
    const large = 'x'.repeat(96 * 1024)
    for (const [cwd, content] of [[b, 'first'], [b, large], [a, 'other project'], [b, large], [b, 'last']]) {
      setCwd(cwd)
      previous = await recordTranscript([{
        type: 'user', uuid: crypto.randomUUID(), timestamp: '2024-04-01T00:00:00Z',
        message: { role: 'user', content },
      }], undefined, previous)
    }
    await flushSessionStorage()
    const file = fs.readFileSync(getTranscriptPath(), 'utf8')
    assert.ok(file.indexOf(a) > 65536 && file.length - file.indexOf(a) > 4096)
    const { isAutoMemPath, getAutoMemEntrypoint } = await load('memdir/paths')
    const projects = path.dirname(path.dirname(getTranscriptPath()))
    const before = fs.readdirSync(projects)
    assert.equal(isAutoMemPath(path.join(b, 'other.ts')), false)
    assert.deepEqual(fs.readdirSync(projects), before)
    assert.notEqual(getAutoMemEntrypoint(), oldFile)
    assert.equal(isAutoMemPath(oldFile), false)
    const { getEmptyToolPermissionContext } = await load('Tool')
    const { FileReadTool } = await load('tools/FileReadTool/FileReadTool')
    const { FileWriteTool } = await load('tools/FileWriteTool/FileWriteTool')
    const { GrepTool } = await load('tools/GrepTool/GrepTool')
    const { GlobTool } = await load('tools/GlobTool/GlobTool')
    const permissions = getEmptyToolPermissionContext()
    const context = { getAppState: () => ({ toolPermissionContext: permissions }) }
    const read = async file_path => (await FileReadTool.checkPermissions({ file_path }, context)).behavior
    const project = path.dirname(getTranscriptPath())
    assert.equal(await read(getTranscriptPath()), 'allow')
    const history = path.relative(b, getTranscriptPath())
    assert.equal((await GrepTool.checkPermissions({ path: history, pattern: 'first' }, context)).behavior, 'allow')
    assert.equal(await read(oldFile), 'ask')
    assert.equal(await read(path.join(project, 'agent-memory-local', 'tester', 'MEMORY.md')), 'ask')
    assert.equal(await read(path.join(project, 'MEMORY', 'topic.md')), 'ask')
    assert.equal(await read(path.join(project, 'session-one', 'tool-results', 'data.txt')), 'allow')
    assert.equal((await GrepTool.checkPermissions({ path: project, pattern: 'legacy' }, context)).behavior, 'ask')
    assert.equal((await GlobTool.checkPermissions({ path: project, pattern: '**/*.md' }, context)).behavior, 'ask')
    const alias = path.join(project, 'previous')
    fs.symlinkSync(path.dirname(oldFile), alias, 'junction')
    assert.equal(await read(path.join(alias, 'MEMORY.md')), 'ask')
    const result = await FileWriteTool.checkPermissions({ file_path: oldFile, content: 'B' }, context)
    assert.notEqual(result.behavior, 'allow')
    const current = getAutoMemEntrypoint()
    assert.match(path.basename(path.dirname(path.dirname(current))), /^memory~[0-9]/)
    assert.equal(await read(current), 'allow')
    assert.equal(await read(path.join(path.dirname(current), 'GIT~1', 'config')), 'ask')
    assert.equal(await read(path.join(b, 'memory~1', 'MEMORY.md')), 'ask')
    assert.equal(await read(path.join(b, path.basename(path.dirname(path.dirname(current))), 'memory', 'test.md')), 'ask')
    permissions.alwaysDenyRules = { localSettings: ['Read(~/data/**/MEMORY.md)'] }
    assert.equal(await read(current), 'deny')
    permissions.alwaysDenyRules = {}
    permissions.additionalWorkingDirectories = new Map([[path.dirname(oldFile), { path: path.dirname(oldFile), source: 'session' }]])
    assert.equal(await read(oldFile), 'allow')
    assert.deepEqual(fs.readdirSync(projects), before)
  `], {
    cwd: b,
    env: createSandboxedTestEnvironment(home, {
      CLAUDE_CONFIG_DIR: join(home, 'data'), TEST_ENABLE_SESSION_PERSISTENCE: '1',
      USER_TYPE: 'ant', CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'managed'),
    }),
    stdout: 'pipe', stderr: 'pipe', timeout: 15000,
  })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect({ stderr, code }).toEqual({ stderr: '', code: 0 })
  setProjectRoot(a)
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
}, 20000)

test('a colliding empty desktop session cannot claim memory written from a Git subdirectory', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const child = join(a, 'src')
  await mkdir(child)
  await mkdir(getProjectDir(child), { recursive: true })
  await writeFile(join(getProjectDir(child), 'a.jsonl'), JSON.stringify({ type: 'user', cwd: child }))
  const legacy = await legacyMemory(a)
  await writeFile(join(getProjectDir(b), 'b.jsonl'), JSON.stringify({
    type: 'session-meta', isMeta: true, workDir: b, timestamp: '2024-01-01T00:00:00Z',
  }))
  for (const root of [child, b]) {
    setProjectRoot(root)
    expect(getAutoMemPath()).not.toBe(legacy)
    expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
  }
  expect((await readdir(dirname(getProjectDir(a)))).sort()).toEqual(
    [basename(getProjectDir(child)), basename(getProjectDir(a))].sort(),
  )
})

test('a new Git repository at the same path does not inherit active project memory', async () => {
  const root = await project('replaced')
  setProjectRoot(root)
  const before = getAutoMemPath()
  await mkdir(before, { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'first checkout')
  await rename(join(root, '.git'), join(home, 'old-git'))
  await mkdir(join(root, '.git'))
  expect(isAutoMemPath(join(before, 'MEMORY.md'))).toBe(false)
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).not.toBe(before)
  expect(await readFile(join(before, 'MEMORY.md'), 'utf8')).toBe('first checkout')
})

test.each(['removed', 'replaced'])('memory recovery does not label a legacy folder current after its checkout is %s', async change => {
  const root = await realpath(await project('sample'))
  const legacy = await legacyMemory(root)
  const projects = dirname(getProjectDir(root))
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  try {
    process.env[homeKey] = dirname(root)
    setProjectRoot(root)
    const index = getAutoMemEntrypoint()
    if (change === 'replaced') {
      await mkdir(dirname(index), { recursive: true })
      await writeFile(index, 'previous checkout', { flag: 'wx' })
    }
    await rename(root, join(home, 'retired'))
    if (change === 'replaced') await project('sample')
    getAutoMemPath.cache.clear?.()
    const before = await readdir(projects)
    const current = resolveProjectMemory(root, projects)
    expect(current.id).not.toBe(basename(getProjectDir(root)))
    expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
    expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
    if (change === 'replaced') expect(await readFile(index, 'utf8')).toBe('previous checkout')
    expect(await readdir(projects)).toEqual(before)
  } finally {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
  }
})

test('even a single recorded cwd cannot identify who wrote a shared legacy directory', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const session = join(getProjectDir(a), 'history.jsonl')
  const record = JSON.stringify({ type: 'user', cwd: a, message: { content: 'fixture' } }) + '\n'
  await writeFile(session, record)
  expect(getProjectDir(a)).toBe(getProjectDir(b))
  setProjectRoot(a)
  expect(getAutoMemPath()).not.toBe(legacy)
  setProjectRoot(b)
  expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(session, 'utf8')).toBe(record)
  expect((await readdir(getProjectDir(a))).sort()).toEqual(['history.jsonl', 'memory'])
})

test.each(['bytes', 'count', 'other project'])('keeps the same dedicated memory after restart when history grows by %s', async reason => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const projectDir = getProjectDir(a)
  const record = JSON.stringify({ type: 'user', cwd: a }) + '\n'
  const first = join(projectDir, 'first.jsonl')
  await writeFile(first, record)
  setProjectRoot(a)
  const dedicated = getAutoMemPath()
  expect(dedicated).not.toBe(legacy)
  await mkdir(dedicated, { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'only A', { flag: 'wx' })
  if (reason === 'bytes') {
    await appendFile(first, JSON.stringify({ type: 'assistant', content: 'x'.repeat(2 * 1024 * 1024) }) + '\n')
  } else if (reason === 'count') {
    for (let i = 0; i < 65; i++) await writeFile(join(projectDir, i + '.jsonl'), record)
  } else {
    setProjectRoot(b)
    await mkdir(getAutoMemPath(), { recursive: true })
    await writeFile(getAutoMemEntrypoint(), 'B', { flag: 'wx' })
    await writeFile(join(projectDir, 'other.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
  }
  getAutoMemPath.cache.clear?.()
  setProjectRoot(a)
  expect(getAutoMemPath()).toBe(dedicated)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('only A')
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
  setProjectRoot(b)
  expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
})

test('a large single-project history still requires explicit recovery on first use', async () => {
  const root = await project('large-project')
  const legacy = await legacyMemory(root)
  const directory = getProjectDir(root)
  const header = JSON.stringify({ type: 'user', cwd: root }) + '\n'
  for (let i = 0; i < 70; i++) await writeFile(join(directory, i + '.jsonl'), header)
  await writeFile(join(directory, 'large.jsonl'), header + JSON.stringify({
    type: 'assistant', content: 'x'.repeat(2 * 1024 * 1024),
  }) + '\n')
  setProjectRoot(root)
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
})

test('conflicting metadata at the end of a large unclaimed transcript prevents automatic reuse', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const sessions = getProjectDir(a)
  await writeFile(join(sessions, 'old.jsonl'), [
    JSON.stringify({ type: 'user', cwd: a }),
    JSON.stringify({ type: 'assistant', content: 'x'.repeat(2 * 1024 * 1024) }),
    JSON.stringify({ type: 'user', cwd: b }),
  ].join('\n') + '\n')
  for (const root of [a, b]) {
    setProjectRoot(root)
    expect(getAutoMemPath()).not.toBe(legacy)
  }
  expect(await readdir(dirname(sessions))).toEqual([basename(sessions)])
})

test('opening the colliding project first leaves the original available for manual selection', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const sessions = getProjectDir(a)
  await writeFile(join(sessions, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
  setProjectRoot(b)
  await mkdir(getAutoMemPath(), { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'only B', { flag: 'wx' })
  await writeFile(join(sessions, 'b.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
  getAutoMemPath.cache.clear?.()
  setProjectRoot(a)
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
  setProjectRoot(b)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('only B')
})

async function launch(cwd: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', `
    globalThis.fetch = async () => { throw new Error('Unexpected network request') }
    const { getAutoMemPath } = await import(${JSON.stringify(join(import.meta.dir, 'paths.ts'))})
    console.log(getAutoMemPath())
  `], { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 15000 })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  return { out: out.trimEnd(), err, code }
}

test('concurrent cold starts agree without writing ownership records across a mixed-history restart', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const sessions = getProjectDir(a)
  await writeFile(join(sessions, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
  const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: join(home, 'data') })
  setProjectRoot(a)
  const original = { code: 0, out: getAutoMemPath(), err: '' }
  expect(original.out).not.toBe(legacy)
  const results = await Promise.all([launch(a, env), launch(a, env), launch(b, env)])
  expect(results.slice(0, 2)).toEqual([original, original])
  expect(results[2]).toMatchObject({ code: 0, err: '' })
  expect(results[2]?.out).not.toBe(legacy)
  expect(results[2]?.out).not.toBe(original.out)
  await writeFile(join(sessions, 'b.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
  expect(await Promise.all([launch(a, env), launch(b, env)])).toEqual([original, results[2]])
  expect(await readdir(dirname(sessions))).toEqual([basename(sessions)])
  expect(await readdir(legacy)).toEqual(['MEMORY.md'])
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
}, 35000)

test('a replacement directory does not inherit the previous directory’s ownership', async () => {
  const a = await project('demo-a')
  const legacy = await legacyMemory(a)
  await writeFile(join(getProjectDir(a), 'a.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
  setProjectRoot(a)
  expect(getAutoMemPath()).not.toBe(legacy)
  await rename(legacy, join(home, 'previous-memory'))
  await mkdir(legacy)
  await writeFile(join(legacy, 'MEMORY.md'), 'unknown')
  expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('unknown')
})

test.each(['automatic', 'future', 'malformed', 'linked'])('ignores %s memory owner records without replacing them or the old memory', async kind => {
  const root = await project('demo-a')
  const legacy = await legacyMemory(root)
  const projectDir = getProjectDir(root)
  const marker = join(dirname(projectDir), '.memory-owner-' + basename(projectDir) + '.json')
  const info = await stat(legacy, { bigint: true })
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 32)
  const label = Buffer.from(root).toString('base64url')
  const projectId = 'memory~' + digest + (label.length <= 180 ? '~' + label : '')
  const bytes = kind === 'automatic'
    ? JSON.stringify({ version: 1, directory: `${info.dev}:${info.ino}`, projectId })
    : kind === 'malformed' ? '{' : JSON.stringify({ version: 2, future: true })
  await writeFile(join(projectDir, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: root }))
  if (kind === 'linked') {
    const outside = join(home, 'outside')
    await writeFile(outside, bytes)
    await symlink(outside, marker, 'file')
  } else {
    await writeFile(marker, bytes)
  }
  setProjectRoot(root)
  expect(getAutoMemPath()).not.toBe(legacy)
  expect(await readFile(marker, 'utf8')).toBe(bytes)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
})

test.each(['missing', 'conflicting', 'malformed', 'nested'])('keeps legacy memory manual with %s ownership evidence', async kind => {
  const a = await project('甲方')
  const b = await project('乙方')
  const legacy = await legacyMemory(a)
  const record = JSON.stringify({ type: 'user', cwd: a }) + '\n'
  if (kind === 'conflicting') {
    await writeFile(join(getProjectDir(a), 'a.jsonl'), record)
    await writeFile(join(getProjectDir(a), 'b.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
  } else if (kind === 'malformed') {
    await writeFile(join(getProjectDir(a), 'a.jsonl'), record + '{"cwd":')
  } else if (kind === 'nested') {
    await writeFile(join(getProjectDir(a), 'a.jsonl'), JSON.stringify({ message: { cwd: a } }))
  }
  for (const root of [a, b]) {
    setProjectRoot(root)
    expect(getAutoMemPath()).not.toBe(legacy)
    expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
  }
  expect(await readdir(join(home, 'data', 'projects'))).toEqual([basename(getProjectDir(a))])
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('legacy')
})

test('an existing dedicated memory wins over later history in the shared session directory', async () => {
  const root = await project('demo_a')
  const legacy = await legacyMemory(root)
  setProjectRoot(root)
  const current = getAutoMemPath()
  expect(current).not.toBe(legacy)
  await mkdir(current, { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'new')
  await writeFile(join(getProjectDir(root), 'later.jsonl'), JSON.stringify({ type: 'user', cwd: root }))
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).toBe(current)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('new')
})

test('starting a new session cannot claim an older colliding memory before the first memory write', async () => {
  const a = await project('demo-a')
  const b = await project('demo_a')
  const legacy = await legacyMemory(a)
  const previous = new Date('2024-01-05T00:00:00Z')
  await utimes(join(legacy, 'MEMORY.md'), previous, previous)
  await utimes(legacy, previous, previous)
  setProjectRoot(b)
  const dedicated = getAutoMemPath()
  expect(dedicated).not.toBe(legacy)
  await writeFile(join(getProjectDir(b), 'session.jsonl'), JSON.stringify({
    type: 'user', cwd: b, timestamp: '2026-01-07T00:00:00Z',
  }))
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).toBe(dedicated)
  expect(isAutoMemPath(join(legacy, 'MEMORY.md'))).toBe(false)
})

test('unreadable ownership evidence and a link into another repository keep the old directory manual', async () => {
  const a = await project('demo-a')
  const legacy = await legacyMemory(a)
  setProjectRoot(a)
  const file = join(getProjectDir(a), 'session.jsonl')
  await writeFile(file, JSON.stringify({ cwd: a, message: 'x'.repeat(1024 * 1024) }))
  expect(getAutoMemPath()).not.toBe(legacy)
  await rm(file)
  const foreign = join(home, 'foreign-session.jsonl')
  await writeFile(foreign, JSON.stringify({ cwd: a }))
  await symlink(foreign, file, 'file')
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).not.toBe(legacy)
})

test('does not confirm an old directory whose index links to another project', async () => {
  const a = await project('demo-a')
  const directory = getProjectDir(a)
  const legacy = join(directory, 'memory')
  const outside = join(home, 'foreign.md')
  await mkdir(legacy, { recursive: true })
  await writeFile(join(directory, 'old.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
  await writeFile(outside, 'foreign')
  await symlink(outside, join(legacy, 'MEMORY.md'), 'file')
  setProjectRoot(a)
  expect(getAutoMemPath()).not.toBe(legacy + sep)
  expect(await readdir(dirname(directory))).toEqual([basename(directory)])
  expect(await readFile(outside, 'utf8')).toBe('foreign')
})

test('validated worktrees and subdirectories use the same memory as their main repository', async () => {
  const main = await project('main')
  const worktree = join(home, 'sibling')
  const gitDir = join(main, '.git', 'worktrees', 'sibling')
  await mkdir(gitDir, { recursive: true })
  await mkdir(join(worktree, 'subdir'), { recursive: true })
  await writeFile(join(worktree, '.git'), 'gitdir: ' + gitDir)
  await writeFile(join(gitDir, 'commondir'), '../..')
  await writeFile(join(gitDir, 'gitdir'), join(worktree, '.git'))
  setProjectRoot(main)
  const current = getAutoMemPath()
  setProjectRoot(join(worktree, 'subdir'))
  expect(getAutoMemPath()).toBe(current)

  // The old main repository still exists, but the worktree has been replaced.
  await rename(join(worktree, '.git'), join(home, 'previous-link'))
  await mkdir(join(worktree, '.git'))
  expect(isAutoMemPath(join(current, 'MEMORY.md'))).toBe(false)
  getAutoMemPath.cache.clear?.()
  expect(getAutoMemPath()).not.toBe(current)
})

test('long roots stay within filesystem limits and distinct case-sensitive paths have distinct folded ids', async () => {
  const a = await project(join('a'.repeat(150), 'Demo' + '项'.repeat(70)))
  const b = await project(join('a'.repeat(150), 'demo' + '项'.repeat(70)))
  setProjectRoot(a)
  const first = getAutoMemPath()
  await mkdir(first, { recursive: true })
  expect(Buffer.byteLength(basename(dirname(first)))).toBeLessThanOrEqual(255)
  setProjectRoot(b)
  const second = getAutoMemPath()
  await mkdir(second, { recursive: true })
  if (process.platform === 'linux') expect(first.toLowerCase()).not.toBe(second.toLowerCase())
})

test('project links and nested links cannot grant access to another project’s files', async () => {
  const a = await project('one')
  const b = await project('two')
  setProjectRoot(a)
  const source = getAutoMemPath()
  await mkdir(source, { recursive: true })
  await writeFile(getAutoMemEntrypoint(), 'only A')
  setProjectRoot(b)
  const target = getAutoMemPath()
  await symlink(dirname(source), dirname(target), 'dir')
  expect(isAutoMemPath(join(target, 'MEMORY.md'))).toBe(false)
  expect(() => getAutoMemPath()).toThrow()
  getAutoMemPath.cache.clear?.()
  expect(() => getAutoMemPath()).toThrow()
  await rm(dirname(target))
  await mkdir(dirname(target))
  await symlink(source, target.slice(0, -sep.length), 'dir')
  expect(() => getAutoMemPath()).toThrow()
  await rm(target.slice(0, -sep.length))
  await mkdir(target, { recursive: true })
  await symlink(source, join(target, 'linked'), 'dir')
  expect(isAutoMemPath(join(target, 'linked', 'MEMORY.md'))).toBe(false)
  await symlink(join(source, 'MEMORY.md'), join(target, 'MEMORY.md'), 'file')
  expect(() => getAutoMemEntrypoint()).toThrow()
  expect(await readFile(join(source, 'MEMORY.md'), 'utf8')).toBe('only A')
})

test.skipIf(process.platform !== 'linux')('a recovered local setting never transfers to a Unicode-equivalent checkout', async () => {
  const a = await project('café')
  const b = await project('cafe\u0301')
  const chosen = await legacyMemory(a)
  await mkdir(join(a, '.claude'))
  await writeFile(join(a, '.claude', 'settings.local.json'), JSON.stringify({ autoMemoryDirectory: chosen }))
  const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: join(home, 'data') })
  for (const cwd of [a, b]) {
    const { out, err, code } = await launch(cwd, env)
    expect({ code, err }).toEqual({ code: 0, err: '' })
    expect(out === chosen).toBe(cwd === a)
  }
}, 35000)

test('a cached desktop slug from a former worktree is not an explicit SDK override', async () => {
  const former = await project('previous-main')
  const current = await project('replaced-worktree')
  const old = await legacyMemory(former)
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CONFIG_DIR: join(home, 'data'), CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: old,
  })
  setProjectRoot(current)
  const dedicated = getAutoMemPath()
  for (const entry of ['claude-desktop', 'claude-desktop-team-worker', 'sdk-cli']) {
    const result = await launch(current, {
      ...env, CALLER_DIR: current, ECHOFLOW_TRANSCRIPT_ENTRYPOINT: entry,
    })
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toBe(entry === 'sdk-cli' ? old : dedicated)
  }
}, 50000)

test('a trusted override in a desktop process keeps precedence when it is a custom path', async () => {
  const cwd = await project('custom')
  const override = join(home, 'data', 'cowork-space')
  const values = {
    CALLER_DIR: cwd,
    ECHOFLOW_TRANSCRIPT_ENTRYPOINT: 'claude-desktop',
    CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: override,
    CLAUDE_CODE_REMOTE_MEMORY_DIR: join(home, 'unavailable-remote-base'),
  }
  const old = Object.keys(values).map(key => [key, process.env[key]] as const)
  try {
    setProjectRoot(cwd)
    Object.assign(process.env, values)
    expect(getAutoMemPath()).toBe(override + sep)
    expect(getAutoMemEntrypoint()).toBe(join(override, 'MEMORY.md'))
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('recall, daily logs and team entrypoints exclude links into a sibling project', async () => {
  setProjectRoot(await project('topics'))
  const directory = getAutoMemPath()
  setProjectRoot(await project('other'))
  const other = getAutoMemPath()
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'foreign.md'), '---\ndescription: foreign\n---\nprivate')
  setProjectRoot(join(home, 'topics'))
  await mkdir(join(directory, 'notes'), { recursive: true })
  await writeFile(join(directory, 'notes', 'local.md'), '---\ndescription: local\n---\npublic')
  await symlink(join(other, 'foreign.md'), join(directory, 'foreign.md'), 'file')
  await symlink(other, join(directory, 'logs'), 'dir')
  await symlink(other, join(directory, 'team'), 'dir')
  const headers = await scanMemoryFiles(directory, new AbortController().signal)
  expect(headers.map(header => header.description)).toEqual(['local'])
  expect(() => getAutoMemDailyLogPath()).toThrow()
  expect(() => getTeamMemEntrypoint()).toThrow()
})

test.each([
  ['demo-a', 'demo_a'],
  ['甲方', '乙方'],
  ...(process.platform === 'linux' ? [['café', 'cafe\u0301']] : []),
])('desktop CLI launches %s and %s in parallel and fresh CLI processes reuse each project after restart', async (a, b) => {
  const roots = [await project(a), await project(b)]
  const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: join(home, 'data') })
  async function launch(cwd: string, desktop: boolean) {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', `
      import assert from 'node:assert/strict'
      import fs from 'node:fs/promises'
      import path from 'node:path'
      globalThis.fetch = async () => { throw new Error('Unexpected network request') }
      const { getAutoMemPath, getAutoMemEntrypoint, hasAutoMemPathOverride } = await import(${JSON.stringify(join(import.meta.dir, 'paths.ts'))})
      const filename = getAutoMemEntrypoint()
      const project = path.basename(process.cwd())
      assert.equal(hasAutoMemPathOverride(), ${desktop})
      if (${desktop}) {
        await fs.mkdir(getAutoMemPath(), { recursive: true })
        await fs.writeFile(filename, project, { flag: 'wx' })
      }
      assert.equal(await fs.readFile(filename, 'utf8'), project)
      console.log(filename)
    `], {
      cwd,
      env: desktop ? {
        ...env, CALLER_DIR: cwd, PWD: cwd, ECHOFLOW_TRANSCRIPT_ENTRYPOINT: 'claude-desktop',
        CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: join(getProjectDir(cwd.normalize('NFC')), 'memory') + sep,
      } : env,
      stdout: 'pipe', stderr: 'pipe', timeout: 15000,
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    return { out, err, code }
  }
  const first = await Promise.all(roots.map(root => launch(root, true)))
  for (const result of first) expect(result).toMatchObject({ err: '', code: 0 })
  expect(first[0]?.out).not.toBe(first[1]?.out)
  expect(await Promise.all(roots.map(root => launch(root, false)))).toEqual(first)
}, 35000)
