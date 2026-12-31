import { describe, expect, onTestFinished, test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const harnessRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function readJson(relativePath: string) {
  return JSON.parse(readFileSync(join(harnessRoot, relativePath), 'utf8'))
}

const patchScript = 'scripts/patch-gaxios.mjs'
const gaxios = 'node_modules/gaxios'
const cjs = `${gaxios}/build/cjs/src/gaxios.d.ts`
const esm = `${gaxios}/build/esm/src/gaxios.d.ts`
const originalHash = '7b77539db0683e287a0424a8a9eb2255a52054b2a7ba6ec477a67f594293abe0'
const patchedHash = 'aeea22ce693baa80854776666610ea69010dec13066148998741e9cc5fd509e1'
const unchangedFiles = [cjs, esm].flatMap(file => [
  join(dirname(file), 'gaxios.js'), join(dirname(file), 'common.d.ts'),
])

function patchFixture() {
  const root = mkdtempSync(join(tmpdir(), 'harness-gaxios-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  for (const file of [patchScript, 'package-lock.json', `${gaxios}/package.json`, ...unchangedFiles]) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(harnessRoot, file), join(root, file))
  }

  // Recover npm's exact input from the installed declaration for a fresh install.
  const original = readFileSync(join(harnessRoot, cjs), 'utf8').replace(
    'fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;',
    'fetch: typeof fetch;',
  )
  expect(hash('sha256', original)).toBe(originalHash)
  for (const file of [cjs, esm]) writeFileSync(join(root, file), original)

  function run(status = 0) {
    const result = spawnSync(process.execPath, [patchScript], { cwd: root, encoding: 'utf8' })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(status)
    return result.stderr
  }
  return { root, original, run }
}

describe('harness dependency contract', () => {
  test('pins every dsh dependency to an exact version', () => {
    const manifest = readJson('package.json')
    const dshDependencies = Object.entries(manifest.dependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/'))

    expect(dshDependencies.length).toBeGreaterThan(0)
    for (const [name, version] of dshDependencies) {
      // dsh is a developer preview and its npm `latest` tag points at an older
      // release than the newest one, so a range would silently downgrade.
      expect(version, `${name} must be pinned`).toMatch(/^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/)
    }
  })

  test('pins the ACP client SDK to an exact version', () => {
    const manifest = readJson('package.json')
    expect(manifest.dependencies?.['@agentclientprotocol/sdk']).toMatch(/^\d+\.\d+\.\d+$/)
  })

  test('requires the Node version dsh itself requires', () => {
    const manifest = readJson('package.json')
    expect(manifest.engines?.node).toBe('>=24.9.0')
  })

  test('commits a lockfile so CI installs the same tree', () => {
    const lockPath = join(harnessRoot, 'package-lock.json')
    expect(existsSync(lockPath)).toBe(true)
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    expect(lock.lockfileVersion).toBeGreaterThanOrEqual(2)
  })

  test('installs both gaxios declaration fixes through the independent npm lifecycle', () => {
    const { packages } = readJson('package-lock.json')
    expect(readJson('package.json').scripts.postinstall).toBe(`node ${patchScript}`)
    expect(packages[''].hasInstallScript).toBe(true)
    expect(packages[gaxios].version).toBe('7.3.1')
    const refresh = 'Run npm --prefix harness ci in a checkout with a private node_modules directory'
    expect(readJson(`${gaxios}/package.json`).version, refresh).toBe('7.3.1')
    for (const file of [cjs, esm]) {
      const digest = hash('sha256', readFileSync(join(harnessRoot, file)))
      const hint = digest === originalHash
        ? 'Run npm --prefix harness run postinstall on the existing private gaxios 7.3.1 install'
        : refresh
      expect(digest, `${file} — ${hint}`).toBe(patchedHash)
    }
  })

  test('patches only the two declarations and preserves shared hard links on reruns', () => {
    const { root, original, run } = patchFixture()
    const shared = join(root, 'shared.d.ts')
    linkSync(join(root, cjs), shared)
    run()
    expect(readFileSync(shared, 'utf8')).toBe(original)
    const patched = join(root, 'patched.d.ts')
    linkSync(join(root, esm), patched)
    run()
    expect(statSync(patched).nlink).toBe(2)
    for (const file of [cjs, esm]) expect(hash('sha256', readFileSync(join(root, file)))).toBe(patchedHash)
    for (const file of unchangedFiles) {
      expect(readFileSync(join(root, file))).toEqual(readFileSync(join(harnessRoot, file)))
    }
  })

  test('validates both files before writing and can finish a partial patch', () => {
    const { root, original, run } = patchFixture()
    writeFileSync(join(root, esm), original + '\n')
    expect(run(1)).toContain('gaxios.d.ts')
    expect(readFileSync(join(root, cjs), 'utf8')).toBe(original)
    copyFileSync(join(harnessRoot, esm), join(root, esm))
    run()
    for (const file of [cjs, esm]) expect(hash('sha256', readFileSync(join(root, file)))).toBe(patchedHash)
  })

  test('rejects a different installed version even with matching declarations', () => {
    const { root, original, run } = patchFixture()
    writeFileSync(join(root, gaxios, 'package.json'), JSON.stringify({ name: 'gaxios', version: '7.1.4' }))
    expect(run(1)).toContain('7.3.1')
    for (const file of [cjs, esm]) expect(readFileSync(join(root, file), 'utf8')).toBe(original)
  })

  test('refuses to patch through a linked node_modules directory', () => {
    const { root, original, run } = patchFixture()
    const shared = join(root, 'shared')
    renameSync(join(root, 'node_modules'), shared)
    symlinkSync(shared, join(root, 'node_modules'), 'junction')
    expect(run(1)).toContain('node_modules')
    for (const file of [cjs, esm]) expect(readFileSync(join(root, file), 'utf8')).toBe(original)
  })

  test('keeps Claude Code platform payloads out of the dependency graph', () => {
    const manifest = readJson('package.json')
    const forbidden = [
      '@anthropic-ai/claude-agent-sdk',
      '@anthropic-ai/claude-code',
      '@deepseek-ai/dsh-subagent-claude-code',
      '@deepseek-ai/dsh-subagent-codex',
    ]
    const declared = Object.keys({
      ...(manifest.dependencies ?? {}),
      ...(manifest.devDependencies ?? {}),
    })
    for (const name of forbidden) {
      expect(declared, `${name} must not be a dependency`).not.toContain(name)
    }
  })
})
