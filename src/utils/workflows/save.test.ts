import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, symlinkSync } from 'fs'
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import * as bundledCli from '../desktopBundledCli.js'
import { resolveProjectWorkflowsDir, saveWorkflowScript } from './save.js'

let root: string
let configDir: string
let repo: string
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

const SCRIPT = [
  "export const meta = { name: 'my-review', description: 'Review the diff' }",
  "return await agent('review')",
].join('\n')

describe('saveWorkflowScript', () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'wf-save-')))
    configDir = join(root, 'claude')
    repo = join(root, 'repo')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(join(repo, '.git'), { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
  })

  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    await rm(root, { recursive: true, force: true })
  })

  describe('phone workflow files', () => {
    let cwd: string
    let dir: string
    let restore: () => void

    beforeEach(() => {
      const previous = process.env.CLAUDE_APP_ROOT
      const mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
      restore = () => {
        mobile.mockRestore()
        if (previous === undefined) delete process.env.CLAUDE_APP_ROOT
        else process.env.CLAUDE_APP_ROOT = previous
      }
      process.env.CLAUDE_APP_ROOT = root
      cwd = join(root, 'project', 'work')
      dir = join(cwd, '.claude', 'workflows')
      mkdirSync(join(root, 'project', '.git'), { recursive: true })
      mkdirSync(cwd)
    })

    afterEach(() => restore())

    function save(beforePublish?: () => Promise<boolean>) {
      return saveWorkflowScript({ script: SCRIPT, scope: 'project', cwd, beforePublish })
    }

    test('publishes once inside the exact project even under a parent Git repository', async () => {
      expect(resolveProjectWorkflowsDir(cwd)).toBe(dir)
      const results = await Promise.all([save(), save()])
      expect(results.filter(result => 'filePath' in result)).toHaveLength(1)
      expect(results).toContainEqual(expect.objectContaining({ conflict: true }))
      expect(await readdir(dir)).toEqual(['my-review.js'])
      expect(await readFile(join(dir, 'my-review.js'), 'utf8')).toBe(SCRIPT)
      await expect(stat(join(root, 'project', '.claude'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('serializes saves competing for the same command across scopes and case', async () => {
      const script = SCRIPT.replace('my-review', 'My-Review')
      const [personal, project] = await Promise.all([
        saveWorkflowScript({ script, scope: 'user', cwd }),
        save(),
      ])
      const filePath = join(configDir, 'workflows', 'My-Review.js')
      expect(personal).toEqual({ name: 'My-Review', filePath })
      expect(project).toMatchObject({ conflict: true })
      expect(await readFile(filePath, 'utf8')).toBe(script)
      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('releases a cancelled save and preserves a concurrently published file', async () => {
      const target = join(dir, 'my-review.js')
      expect(await save(async () => { throw new Error('cancelled') })).toHaveProperty('error')
      expect(await save(async () => false)).toMatchObject({ conflict: true })
      expect(await readdir(dir)).toEqual([])
      expect(await save(async () => {
        await writeFile(target, 'created by another process')
        return true
      })).toMatchObject({ conflict: true })
      expect(await readFile(target, 'utf8')).toBe('created by another process')
      expect(await readdir(dir)).toEqual(['my-review.js'])
    })

    test('refuses a replaced staging file and only cleans up its own file', async () => {
      let replacement = ''
      const result = await save(async () => {
        replacement = join(dir, (await readdir(dir))[0]!)
        await rm(replacement)
        await writeFile(replacement, 'replacement')
        return true
      })
      expect(result).toHaveProperty('error')
      expect(await readFile(replacement, 'utf8')).toBe('replacement')
      await expect(stat(join(dir, 'my-review.js'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('rejects overlapping config roots without creating workflow directories', async () => {
      process.env.CLAUDE_CONFIG_DIR = join(cwd, '.claude')
      for (const scope of ['user', 'project'] as const) {
        expect(await saveWorkflowScript({ script: SCRIPT, scope, cwd })).toHaveProperty('error')
      }
      await expect(stat(join(cwd, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('a missing project prevents both personal and project publication', async () => {
      await rm(cwd, { recursive: true })
      for (const scope of ['user', 'project'] as const) {
        expect(await saveWorkflowScript({ script: SCRIPT, scope, cwd })).toHaveProperty('error')
      }
      await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(join(configDir, 'workflows'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test.each(['user', 'project'] as const)('rejects a linked %s directory and preserves malformed files', async scope => {
      const parent = scope === 'user' ? configDir : join(cwd, '.claude')
      mkdirSync(parent, { recursive: true })
      const targetDir = join(parent, 'workflows')
      const write = () => saveWorkflowScript({ script: SCRIPT, scope, cwd })
      symlinkSync(repo, targetDir)
      expect(await write()).toHaveProperty('error')
      expect(await readdir(repo)).toEqual(['.git'])
      await rm(targetDir)
      mkdirSync(targetDir)
      const existing = join(targetDir, 'my-review.js')
      await writeFile(existing, 'unreadable original')
      expect(await write()).toMatchObject({ conflict: true })
      expect(await readFile(existing, 'utf8')).toBe('unreadable original')
      expect(await readdir(targetDir)).toEqual(['my-review.js'])
    })
  })

  test('saves to the personal directory under CLAUDE_CONFIG_DIR', async () => {
    const result = await saveWorkflowScript({ script: SCRIPT, scope: 'user' })
    expect(result).toEqual({
      name: 'my-review',
      filePath: join(configDir, 'workflows', 'my-review.js'),
    })
    expect(await readFile(join(configDir, 'workflows', 'my-review.js'), 'utf8')).toBe(
      SCRIPT,
    )
  })

  test('saves to the repository root when no .claude/workflows exists yet', async () => {
    const result = await saveWorkflowScript({
      script: SCRIPT,
      scope: 'project',
      cwd: join(repo, 'packages', 'api'),
    })
    expect('filePath' in result && result.filePath).toBe(
      join(repo, '.claude', 'workflows', 'my-review.js'),
    )
  })

  test('prefers the closest existing .claude/workflows in a monorepo', async () => {
    const pkg = join(repo, 'packages', 'api')
    mkdirSync(join(pkg, '.claude', 'workflows'), { recursive: true })
    mkdirSync(join(repo, '.claude', 'workflows'), { recursive: true })
    expect(resolveProjectWorkflowsDir(pkg)).toBe(
      join(pkg, '.claude', 'workflows'),
    )

    const result = await saveWorkflowScript({
      script: SCRIPT,
      scope: 'project',
      cwd: pkg,
    })
    expect('filePath' in result && result.filePath).toBe(
      join(pkg, '.claude', 'workflows', 'my-review.js'),
    )
  })

  test('rejects a script whose meta will not parse', async () => {
    const result = await saveWorkflowScript({
      script: 'const x = 1\n',
      scope: 'user',
    })
    expect('error' in result && result.error).toContain('FIRST statement')
  })

  test('refuses to write through a symlinked target file', async () => {
    const outside = join(root, 'outside.js')
    await writeFile(outside, '// untouched\n', 'utf8')
    mkdirSync(join(configDir, 'workflows'), { recursive: true })
    symlinkSync(outside, join(configDir, 'workflows', 'my-review.js'))

    const result = await saveWorkflowScript({ script: SCRIPT, scope: 'user' })
    expect('error' in result && result.error).toContain('symlink')
    expect(await readFile(outside, 'utf8')).toBe('// untouched\n')
  })

  test('refuses when the project .claude directory is itself a symlink', async () => {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    symlinkSync(elsewhere, join(repo, '.claude'))

    const result = await saveWorkflowScript({
      script: SCRIPT,
      scope: 'project',
      cwd: repo,
    })
    expect('error' in result && result.error).toContain('symlink')
  })
})
