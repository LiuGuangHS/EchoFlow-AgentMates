import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changedFilesForLocalPrCheck } from './changed-files'

let originalCwd: string
let originalBaseRef: string | undefined
let tempDir: string

function runGit(args: string[]) {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: tempDir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr) || new TextDecoder().decode(result.stdout))
  }
}

function writeFile(relativePath: string, content: string) {
  const filePath = join(tempDir, relativePath)
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content)
}

function commit(message: string) {
  runGit(['add', '.'])
  runGit(['commit', '-m', message])
}

describe('changedFilesForLocalPrCheck', () => {
  beforeEach(() => {
    originalCwd = process.cwd()
    originalBaseRef = process.env.PR_BASE_REF
    delete process.env.PR_BASE_REF
    tempDir = mkdtempSync(join(tmpdir(), 'agentmates-changed-files-'))
    process.chdir(tempDir)
    runGit(['init', '-b', 'main'])
    runGit(['config', 'user.email', 'test@example.com'])
    runGit(['config', 'user.name', 'Test User'])
    writeFile('README.md', '# test\n')
    commit('base')
  })

  afterEach(() => {
    process.chdir(originalCwd)
    if (originalBaseRef === undefined) {
      delete process.env.PR_BASE_REF
    } else {
      process.env.PR_BASE_REF = originalBaseRef
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('uses only local changes in a dirty detached worktree', async () => {
    writeFile('scripts/quality-gate/coverage-thresholds.json', '{}\n')
    commit('historical policy change')
    runGit(['checkout', '--detach', 'HEAD'])
    writeFile('src/server/current.ts', 'export const current = true\n')

    await expect(changedFilesForLocalPrCheck()).resolves.toEqual(['src/server/current.ts'])
  })

  test('keeps branch commits and local changes on a normal branch', async () => {
    runGit(['checkout', '-b', 'feature/test'])
    writeFile('src/server/committed.ts', 'export const committed = true\n')
    commit('feature change')
    writeFile('desktop/src/local.ts', 'export const local = true\n')

    await expect(changedFilesForLocalPrCheck()).resolves.toEqual([
      'src/server/committed.ts',
      'desktop/src/local.ts',
    ])
  })

  test('keeps both sides of committed and staged renames, deletions and untracked paths intact', async () => {
    writeFile('src/server/before.ts', 'first')
    writeFile('src/utils/before.ts', 'second')
    commit('originals')
    runGit(['checkout', '-b', 'move'])
    mkdirSync('desktop/src', { recursive: true })
    renameSync('src/server/before.ts', 'desktop/src/中文.ts')
    commit('move between surfaces')
    renameSync('src/utils/before.ts', 'desktop/src/next.ts')
    runGit(['add', '.'])
    rmSync('README.md')
    const untracked = process.platform === 'win32' ? 'docs/新 文件.md' : 'docs/新\t文\n件.md'
    writeFile(untracked, 'new')
    expect((await changedFilesForLocalPrCheck()).sort()).toEqual([
      'README.md', 'src/server/before.ts', 'desktop/src/中文.ts',
      'src/utils/before.ts', 'desktop/src/next.ts', untracked,
    ].sort())
  })

  test('an explicit missing baseline cannot fall back to the current branch', async () => {
    process.env.PR_BASE_REF = 'missing-base'
    writeFile('docs/local.md', 'dirty')
    await expect(changedFilesForLocalPrCheck()).rejects.toThrow('missing-base')
    expect(await changedFilesForLocalPrCheck(['README.md'])).toEqual(['README.md'])
  })

  test('does not treat a failed Git query as an empty diff', async () => {
    rmSync('.git', { recursive: true })
    await expect(changedFilesForLocalPrCheck()).rejects.toThrow()
  })
})
