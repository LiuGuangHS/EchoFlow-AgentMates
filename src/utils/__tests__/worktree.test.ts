import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getCwdState,
  getOriginalCwd,
  setCwdState,
  setOriginalCwd,
} from '../../bootstrap/state.js'
import { runWithCwdOverride } from '../cwd.js'
import * as exec from '../execFileNoThrow.js'
import * as git from '../git.js'
import { resetGitFileWatcher } from '../git/gitFilesystem.js'
import * as hooks from '../hooks.js'
import * as settings from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import {
  agentWorktreeUnavailableReason,
  assertSafeWorktreeLocation,
  cleanupStaleAgentWorktrees,
  createAgentWorktree,
  createAgentWorktreeIfSupported,
  execIntoTmuxWorktree,
  removeAgentWorktree,
  worktreeBranchName,
} from '../worktree.js'

let tempDir: string
let repoDir: string
let originalCwdState: string
let originalCwd: string
let originalConfigDir: string | undefined

function runGit(cwd: string, args: string[], allowFailure = false): {
  exitCode: number
  stdout: string
  stderr: string
} {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = new TextDecoder().decode(result.stdout)
  const stderr = new TextDecoder().decode(result.stderr)
  if (!allowFailure && result.exitCode !== 0) {
    throw new Error(stderr || stdout)
  }
  return { exitCode: result.exitCode, stdout, stderr }
}

function writeRepoFile(relativePath: string, content: string): void {
  const filePath = join(repoDir, relativePath)
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content)
}

function commit(message: string): void {
  runGit(repoDir, ['add', '.'])
  runGit(repoDir, ['commit', '-m', message])
}

function commitExternalWorktreesSymlink(): string {
  const externalDir = join(tempDir, 'external-worktrees')
  mkdirSync(externalDir)
  mkdirSync(join(repoDir, '.claude'), { recursive: true })
  writeRepoFile('.claude/README.md', 'worktree configuration\n')
  symlinkSync(
    externalDir,
    join(repoDir, '.claude', 'worktrees'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  commit('add external worktrees symlink')
  runGit(repoDir, ['push', 'origin', 'main'])
  return externalDir
}

test.skipIf(process.platform === 'win32')('tmux only sets up a nested worktree on first creation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tmux-worktree-'))
  const path = join(root, '.claude', 'worktrees', 'team+example')
  const local = join('.claude', 'settings.local.json')
  const sha = 'a'.repeat(40)
  try {
    mkdirSync(join(root, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(join(root, '.git', 'refs', 'remotes', 'origin', 'main'), sha)
    mkdirSync(join(root, '.claude'))
    writeFileSync(join(root, local), '{"model":"initial"}')
    using tmux = spyOn(childProcess, 'spawnSync').mockReturnValue({
      pid: 1, output: [], stdout: '', stderr: '', status: 0, signal: null,
    })
    using hook = spyOn(hooks, 'hasWorktreeCreateHook').mockReturnValue(false)
    using preferences = spyOn(settings, 'getInitialSettings').mockReturnValue({})
    using branch = spyOn(git, 'getDefaultBranch').mockResolvedValue('main')
    using add = spyOn(exec, 'execFileNoThrowWithCwd').mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    using log = spyOn(console, 'log').mockImplementation(() => {})
    const launch = () => runWithCwdOverride(root, () =>
      execIntoTmuxWorktree(['--tmux=classic', '--worktree', 'team/example']),
    )
    expect(await launch()).toEqual({ handled: true })
    expect(log).toHaveBeenCalledWith(`Created worktree: ${path} (based on origin/main)`)
    expect(readFileSync(join(path, local), 'utf8')).toBe('{"model":"initial"}')

    // A linked worktree with a readable HEAD takes the resume path.
    const gitDir = join(root, '.git', 'worktrees', 'team+example')
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(path, '.git'), `gitdir: ${gitDir}\n`)
    writeFileSync(join(gitDir, 'HEAD'), sha)
    writeFileSync(join(path, local), '{"model":"local"}')
    expect(await launch()).toEqual({ handled: true })
    expect(add.mock.calls.map(([, args]) => args)).toEqual([
      ['worktree', 'add', '-B', 'worktree-team+example', path, sha],
    ])
    expect(readFileSync(join(path, local), 'utf8')).toBe('{"model":"local"}')
    expect(log).toHaveBeenCalledTimes(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('createAgentWorktree', () => {
  beforeEach(() => {
    originalCwdState = getCwdState()
    originalCwd = getOriginalCwd()
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR

    tempDir = mkdtempSync(join(tmpdir(), 'agentmates-agent-worktree-'))
    repoDir = join(tempDir, 'repo')
    const originDir = join(tempDir, 'origin.git')
    mkdirSync(repoDir, { recursive: true })

    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'claude-config')
    resetSettingsCache()
    resetGitFileWatcher()

    runGit(repoDir, ['init', '-b', 'main'])
    runGit(repoDir, ['config', 'user.email', 'worktree-test@example.com'])
    runGit(repoDir, ['config', 'user.name', 'Worktree Test'])
    writeRepoFile('README.md', '# worktree test\n')
    commit('initial')

    runGit(tempDir, ['init', '--bare', originDir])
    runGit(originDir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    runGit(repoDir, ['remote', 'add', 'origin', originDir])
    runGit(repoDir, ['push', '-u', 'origin', 'main'])

    setCwdState(repoDir)
    setOriginalCwd(repoDir)
    process.chdir(repoDir)
  })

  afterEach(() => {
    process.chdir(originalCwd)
    setCwdState(originalCwdState)
    setOriginalCwd(originalCwd)
    resetGitFileWatcher()
    resetSettingsCache()
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('refuses a missing repository even when its parent exists', async () => {
    const missing = join(tempDir, 'missing-repository')
    await expect(assertSafeWorktreeLocation(missing)).rejects.toThrow('cannot resolve the repository root')
    expect(existsSync(missing)).toBe(false)
  })

  test('creates agent worktree branches without upstream tracking config', async () => {
    const slug = 'agent-race-proof'
    const { gitRoot, worktreeBranch, worktreePath } =
      await createAgentWorktree(slug)

    expect(worktreeBranch).toBe(worktreeBranchName(slug))

    const upstreamRemote = runGit(
      repoDir,
      ['config', '--get', `branch.${worktreeBranch}.remote`],
      true,
    )
    const upstreamMerge = runGit(
      repoDir,
      ['config', '--get', `branch.${worktreeBranch}.merge`],
      true,
    )

    expect(upstreamRemote.exitCode).not.toBe(0)
    expect(upstreamRemote.stdout.trim()).toBe('')
    expect(upstreamMerge.exitCode).not.toBe(0)
    expect(upstreamMerge.stdout.trim()).toBe('')

    expect(
      await removeAgentWorktree(worktreePath, worktreeBranch, gitRoot),
    ).toBe(true)
    expect(existsSync(worktreePath)).toBe(false)
  })

  test('refuses a repository-committed worktrees symlink before creating outside the repository', async () => {
    const externalDir = commitExternalWorktreesSymlink()

    await expect(createAgentWorktree('agent-symlink-escape')).rejects.toThrow(
      'Refusing to use unsafe worktree path',
    )

    expect(await cleanupStaleAgentWorktrees(new Date())).toBe(0)
    expect(readdirSync(externalDir)).toEqual([])
  })

  test('refuses to remove a worktree through a repository worktrees symlink', async () => {
    const externalDir = commitExternalWorktreesSymlink()
    const slug = 'agent-a1234567'
    const branch = worktreeBranchName(slug)
    const linkedWorktreePath = join(repoDir, '.claude', 'worktrees', slug)
    const externalWorktreePath = join(externalDir, slug)
    runGit(repoDir, [
      'worktree',
      'add',
      '-b',
      branch,
      linkedWorktreePath,
      'HEAD',
    ])
    writeFileSync(join(externalWorktreePath, 'keep.txt'), 'must remain\n')

    expect(
      await removeAgentWorktree(linkedWorktreePath, branch, repoDir),
    ).toBe(false)
    expect(readFileSync(join(externalWorktreePath, 'keep.txt'), 'utf8')).toBe(
      'must remain\n',
    )
  })

  test('stale cleanup skips a symlinked worktree entry and rejects non-child removal paths', async () => {
    const externalDir = join(tempDir, 'external-agent-worktree')
    const worktreesDir = join(repoDir, '.claude', 'worktrees')
    const slug = 'agent-a1234567'
    const linkedWorktreePath = join(worktreesDir, slug)
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(worktreesDir, { recursive: true })
    writeFileSync(join(externalDir, 'keep.txt'), 'must remain\n')
    symlinkSync(
      externalDir,
      linkedWorktreePath,
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    expect(
      await cleanupStaleAgentWorktrees(new Date(Date.now() + 60_000)),
    ).toBe(0)
    expect(readFileSync(join(externalDir, 'keep.txt'), 'utf8')).toBe(
      'must remain\n',
    )

    expect(
      await removeAgentWorktree(
        join(repoDir, '.claude', 'not-worktrees', slug),
        worktreeBranchName(slug),
        repoDir,
      ),
    ).toBe(false)
  })

  test('reports isolation as available and still provisions a worktree', async () => {
    expect(agentWorktreeUnavailableReason()).toBeNull()

    const attempt = await createAgentWorktreeIfSupported('agent-a7654321')
    expect(attempt.unavailableReason).toBeUndefined()
    expect(attempt.worktree?.worktreePath).toBe(
      join(repoDir, '.claude', 'worktrees', 'agent-a7654321'),
    )
    expect(existsSync(attempt.worktree?.worktreePath ?? '')).toBe(true)
  })
})

describe('agent worktree isolation outside a repository', () => {
  let plainTempDir: string
  let plainDir: string
  let savedCwdState: string
  let savedOriginalCwd: string
  let savedConfigDir: string | undefined

  beforeEach(() => {
    savedCwdState = getCwdState()
    savedOriginalCwd = getOriginalCwd()
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR

    plainTempDir = mkdtempSync(join(tmpdir(), 'agentmates-plain-dir-'))
    plainDir = join(plainTempDir, 'stock')
    mkdirSync(plainDir, { recursive: true })

    // Point config at a scratch dir: a real ~/.claude with a WorktreeCreate
    // hook would make isolation "available" and silently invert these tests.
    process.env.CLAUDE_CONFIG_DIR = join(plainTempDir, 'claude-config')
    resetSettingsCache()
    resetGitFileWatcher()

    setCwdState(plainDir)
    setOriginalCwd(plainDir)
    process.chdir(plainDir)
  })

  afterEach(() => {
    process.chdir(savedOriginalCwd)
    setCwdState(savedCwdState)
    setOriginalCwd(savedOriginalCwd)
    resetGitFileWatcher()
    resetSettingsCache()
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
    rmSync(plainTempDir, { recursive: true, force: true })
  })

  test('reports why isolation is unavailable instead of provisioning one', async () => {
    expect(agentWorktreeUnavailableReason()).toBe(
      'the workspace is not a git repository and no WorktreeCreate hook is configured',
    )

    const attempt = await createAgentWorktreeIfSupported('agent-a1234567')
    expect(attempt.worktree).toBeUndefined()
    expect(attempt.unavailableReason).toContain('not a git repository')
    expect(existsSync(join(plainDir, '.claude', 'worktrees'))).toBe(false)
  })

  test('createAgentWorktree still throws for callers that require isolation', async () => {
    await expect(createAgentWorktree('agent-a1234567')).rejects.toThrow(
      /Cannot create agent worktree/,
    )
  })
})
