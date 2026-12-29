// @vitest-environment node

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeSource(root: string, relativePath: string, contents: string) {
  const file = path.join(root, relativePath)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, contents)
}

// The script derives the repo root from its own location, so run a copy inside a fixture tree.
function runScan(root: string, ...args: string[]) {
  const script = path.join(root, 'desktop', 'scripts', 'scan-missing-imports.ts')
  mkdirSync(path.dirname(script), { recursive: true })
  copyFileSync(path.join(scriptsDir, 'scan-missing-imports.ts'), script)
  const vite = path.join(root, 'desktop', 'node_modules', 'vite')
  if (!existsSync(vite)) {
    mkdirSync(path.dirname(vite), { recursive: true })
    symlinkSync(path.resolve(scriptsDir, '../node_modules/vite'), vite, 'junction')
  }
  return spawnSync('bun', ['--no-env-file', '--no-install', 'run', script, ...args], {
    cwd: root,
    env: createSandboxedTestEnvironment(path.join(root, 'home')),
    encoding: 'utf8',
    timeout: 30_000,
  })
}

describe('scan-missing-imports', () => {
  it('checks erased import aliases, import types and re-exports across comments', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'scan-missing-imports-'))
    tempRoots.push(root)
    writeSource(root, 'src/types.ts', [
      "import type Alias = require('./alias.js')",
      "import type { Data } from /* generated */ './data.js'",
      "type Options = typeof import(/* lazy */ './options.js')",
      "export type { Entry } from /* generated */ './entry.js'",
      "export type * from /* generated */ './all.js'",
    ].join('\n'))

    const result = runScan(root, '--check')
    expect(result.status, result.stderr).toBe(1)
    const output = result.stderr.replaceAll('\\', '/')
    for (const name of ['alias', 'data', 'options', 'entry', 'all']) {
      expect(output).toContain(`src/types.ts -> ./${name}.js`)
      expect(existsSync(path.join(root, 'src', `${name}.ts`))).toBe(false)
    }
  })

  it('reports the importers and fails the build without writing missing code or resources', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'scan-missing-imports-'))
    tempRoots.push(root)
    writeSource(root, 'src/entry.ts', [
      "import type { Data } from './missing-type.js'",
      "export * from './missing.js'",
      "const data = require('./missing.json')",
      "const load = () => import(/* deferred */ './missing-dynamic.js')",
      "import './empty-directory'",
    ].join('\n'))
    writeSource(root, 'src/empty-directory/readme.md', 'No entry point')
    writeSource(root, 'adapters/chat.ts', "import text from './missing.md' with { type: 'text' }")
    const result = runScan(root, '--check')

    expect(result.status, result.stderr).toBe(1)
    const output = result.stderr.replaceAll('\\', '/')
    for (const target of ['missing-type.js', 'missing.js', 'missing.json', 'missing-dynamic.js', 'empty-directory']) {
      expect(output).toContain(`src/entry.ts -> ./${target}`)
    }
    expect(output).toContain('adapters/chat.ts -> ./missing.md')
    for (const file of ['src/missing-type.ts', 'src/missing.ts', 'src/missing.json', 'src/missing-dynamic.ts', 'adapters/missing.md']) {
      expect(existsSync(path.join(root, file))).toBe(false)
    }
  })

  it('resolves Bun source aliases and directory indexes, ignores examples and catches a deletion', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'scan-missing-imports-'))
    tempRoots.push(root)
    writeSource(root, 'src/entry.ts', [
      "import './view.js'",
      "export * from './folder'",
      "type Options = typeof import('./types.js')",
      "// import './missing-comment.js'",
      'const sample = "require(\'./missing-example\')"',
    ].join('\n'))
    writeSource(root, 'src/view.tsx', "export const view = <div>from './example'</div>")
    writeSource(root, 'src/folder/index.ts', 'export const id = 1')
    writeSource(root, 'src/types.ts', 'export type Options = string')
    writeSource(root, 'src/entry.test.ts', "import './missing-helper.js'")
    const ok = runScan(root, '--check')
    expect(ok.status, ok.stderr).toBe(0)
    expect(existsSync(path.join(root, 'src/missing-example.ts'))).toBe(false)

    rmSync(path.join(root, 'src/types.ts'))
    const missing = runScan(root, '--check')
    expect(missing.status, missing.stderr).toBe(1)
    expect(missing.stderr.replaceAll('\\', '/')).toContain('src/entry.ts -> ./types.js')
    expect(existsSync(path.join(root, 'src/types.ts'))).toBe(false)
  })

  it('stubs missing source imports but ignores specifiers inside test files', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'scan-missing-imports-'))
    tempRoots.push(root)
    writeSource(root, 'src/feature/entry.ts', "export const gated = () => import('./internalOnly.js')\n")
    // Tests embed repo-root-relative paths in subprocess sources; they are never compiled into the sidecar.
    writeSource(root, 'src/feature/runtime.test.ts', [
      'const source = `',
      "  const { run } = await import('./src/utils/effort.ts')",
      '`',
      "const { helper } = await import('./missingTestHelper.ts')",
      '',
    ].join('\n'))
    writeSource(root, 'adapters/common/view.spec.tsx', "import { view } from './missingSpecHelper'\n")

    const result = runScan(root)

    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(path.join(root, 'src/feature/internalOnly.ts'))).toBe(true)
    expect(existsSync(path.join(root, 'src/feature/src'))).toBe(false)
    expect(existsSync(path.join(root, 'src/feature/missingTestHelper.ts'))).toBe(false)
    expect(existsSync(path.join(root, 'adapters/common/missingSpecHelper.ts'))).toBe(false)
  })
})
