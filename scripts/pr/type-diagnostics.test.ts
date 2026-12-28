import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { createSandboxedTestEnvironment, resolveTestNodeExecutable } from './test-environment'

const node = resolveTestNodeExecutable()
const root = mkdtempSync(join(tmpdir(), 'type-diagnostics-'))
const base = join(root, 'base')
const env = createSandboxedTestEnvironment(join(root, 'home'), { GIT_CONFIG_NOSYSTEM: '1' })
const error = 'consume(123)'
const literals = [
  'const label: string = "a  b".length',
  'const tail: string = `a${1}  b`.length',
  'const pattern: string = /a  b/.source.length',
].join('\n')
let candidate: string

function git(dir: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim()
}

function writeConfig(dir: string, include = '*.ts') {
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', include: [include], exclude: [join(dir, 'ignored')],
  }))
}

function run(dir: string, option = '--baseline', ref = '') {
  // Node output can be lost through spawnSync pipes. Bun.file reuses the old file without truncating it.
  const errors = join(root, 'diagnostics.log')
  const summary = join(root, 'summary.log')
  writeFileSync(errors, '')
  writeFileSync(summary, '')
  const proc = Bun.spawnSync([node, join(import.meta.dir, 'type-diagnostics.ts'), option, join(dir, 'baseline.json')], {
    cwd: dir, env: { ...env, PR_BASE_REF: ref }, stderr: Bun.file(errors), stdout: Bun.file(summary),
  })
  return { code: proc.exitCode, output: readFileSync(summary, 'utf8') + readFileSync(errors, 'utf8') }
}

beforeAll(() => {
  mkdirSync(base)
  git(base, 'init', '-q', '-b', 'main')
  writeFileSync(join(base, 'package.json'), JSON.stringify({ name: 'fixture' }))
  writeFileSync(join(base, 'shared.json'), JSON.stringify({
    compilerOptions: { types: [], lib: ['es5'], baseUrl: '.', strict: true, noEmit: false },
  }))
  writeConfig(base)
  writeFileSync(join(base, 'api.ts'), 'declare function consume(value: string): void')
  writeFileSync(join(base, 'caller.ts'), error)
  writeFileSync(join(base, 'literals.ts'), literals)
  git(base, 'add', '.')
  git(base, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture')
  const first = run(base, '--write-baseline')
  expect(first.code, first.output).toBe(0)
})

beforeEach(() => {
  candidate = mkdtempSync(join(root, 'candidate-'))
  cpSync(base, candidate, { recursive: true })
  writeConfig(candidate)
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

test.skipIf(process.platform === 'win32')('the full workflow compares its first parent, reports a new error and removes the worktree', () => {
  const workflow = parse(readFileSync(join(import.meta.dir, '../../.github/workflows/nightly-quality.yml'), 'utf8'))
  const steps: { id?: string; run?: string }[] = workflow.jobs['full-deterministic'].steps
  const command = steps.find(step => step.id === 'type-diagnostics')!.run!
  const scratch = join(root, 'runner temp')
  mkdirSync(scratch)
  mkdirSync(join(candidate, 'scripts/pr'), { recursive: true })
  cpSync(join(import.meta.dir, 'type-diagnostics.ts'), join(candidate, 'scripts/pr/type-diagnostics.ts'))
  mkdirSync(join(candidate, 'node_modules/fixture-types'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../node_modules/typescript'), join(candidate, 'node_modules/typescript'), 'dir')
  // The same dependency error in both checkouts must keep its fingerprint.
  writeFileSync(join(candidate, 'node_modules/fixture-types/index.d.ts'), 'export type Value = MissingType')
  writeFileSync(join(candidate, 'dependency.ts'), "import 'fixture-types'")
  git(candidate, 'add', 'dependency.ts')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'use dependency')
  writeFileSync(join(candidate, 'caller.ts'), 'consume(456)')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'change diagnostic')
  const result = spawnSync('bash', ['-c', command], {
    cwd: candidate, encoding: 'utf8', env: { ...env, RUNNER_TEMP: scratch, GITHUB_WORKSPACE: candidate },
  })
  expect(result.status, result.stderr).toBe(1)
  const report = readFileSync(join(candidate, 'artifacts/type-diagnostics.log'), 'utf8')
  expect(report).toContain(git(candidate, 'rev-parse', 'HEAD^'))
  expect(report).toContain('5 diagnostics, 1 new')
  expect(report).toContain('caller.ts(1,9): error TS2345')
  expect(git(candidate, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
})

test('records the source checkout and resolved config without checkout-specific paths', () => {
  const raw = readFileSync(join(base, 'baseline.json'), 'utf8')
  expect(raw).not.toContain(root)
  expect(JSON.parse(raw)).toMatchObject({
    version: 2,
    sourceCommit: git(base, 'rev-parse', 'HEAD'),
    project: { name: 'fixture', config: 'tsconfig.json' },
    compilerOptions: { baseUrl: '.', strict: true, noEmit: true },
    inputs: ['api.ts', 'caller.ts', 'literals.ts'],
    scope: { include: ['*.ts'], exclude: ['ignored'] },
  })
  writeFileSync(join(candidate, 'shared.json'), JSON.stringify({
    compilerOptions: { strict: true, baseUrl: '.', lib: ['es5'], types: [] },
  }))
  const compared = run(candidate, '--baseline', 'main')
  expect(compared.code, compared.output).toBe(0)
  expect(compared.output).toContain('4 diagnostics, 0 new')
  expect(compared.output).not.toContain('exclude changed')
})

test('tracks moved and duplicate errors, replacements and callers affected by an API change', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, '\n' + error)
  expect(run(candidate).code).toBe(0)
  writeFileSync(caller, error + '\n' + error)
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('caller.ts(2,9): error TS2345') })
  writeFileSync(caller, 'consume(456)')
  const replacement = run(candidate)
  expect(replacement.code).toBe(1)
  expect(replacement.output).toContain('caller.ts(1,9): error TS2345')
  expect(replacement.output).toContain('4 diagnostics, 1 new')
  writeFileSync(caller, 'consume("ok")')
  expect(run(candidate).code).toBe(0)
  writeFileSync(join(candidate, 'api.ts'), 'declare function consume(value: number): void')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('caller.ts(1,9): error TS2345') })
})

test('ignores same-line formatting but preserves whitespace in strings, template tails and regexes', () => {
  writeFileSync(join(candidate, 'caller.ts'), 'consume ( 123\t)')
  const formatted = run(candidate)
  expect(formatted.code, formatted.output).toBe(0)
  writeFileSync(join(candidate, 'literals.ts'), literals.replaceAll('  b', ' b'))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('4 diagnostics, 3 new') })
})

test('checks PR_BASE_REF against the recorded source on read and HEAD on write', () => {
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'next')
  expect(run(candidate, '--baseline', 'HEAD^').code).toBe(0)
  expect(run(candidate, '--baseline', 'HEAD')).toMatchObject({ code: 1, output: expect.stringContaining('PR_BASE_REF') })
  expect(run(candidate, '--baseline', 'missing-ref').code).not.toBe(0)
  expect(run(candidate, '--write-baseline', 'HEAD^')).toMatchObject({ code: 1, output: expect.stringContaining('PR_BASE_REF') })
})

test('rejects another config path, another package and changed inherited options', () => {
  const nested = join(candidate, 'nested')
  cpSync(base, nested, { recursive: true, filter: path => path !== join(base, '.git') })
  writeConfig(nested)
  expect(run(nested)).toMatchObject({ code: 1, output: expect.stringContaining('project mismatch') })
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'other' }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('project mismatch') })
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'fixture' }))
  const shared = join(candidate, 'shared.json')
  const config = JSON.parse(readFileSync(shared, 'utf8'))
  config.compilerOptions.strict = false
  writeFileSync(shared, JSON.stringify(config))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('compiler options mismatch') })
})

test('rejects a non-existent source commit even without PR_BASE_REF', () => {
  const baseline = join(candidate, 'baseline.json')
  const data = JSON.parse(readFileSync(baseline, 'utf8'))
  writeFileSync(baseline, JSON.stringify({ ...data, sourceCommit: 'a'.repeat(40) }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('source commit') })
})

test('reports narrowed include separately from ordinary additions and removals', () => {
  writeConfig(candidate, 'api.ts')
  const narrowed = run(candidate)
  expect(narrowed.code, narrowed.output).toBe(0)
  expect(narrowed.output).toContain('include changed')
  expect(narrowed.output).toContain('scope narrowed')
  expect(narrowed.output).toContain('removed 2')
  expect(narrowed.output).toContain('caller.ts')
  writeConfig(candidate)
  rmSync(join(candidate, 'caller.ts'))
  writeFileSync(join(candidate, 'new.ts'), 'consume("ok")')
  const changed = run(candidate)
  expect(changed.code, changed.output).toBe(0)
  expect(changed.output).not.toContain('include changed')
  expect(changed.output).not.toContain('scope narrowed')
  expect(changed.output).toContain('added 1')
  expect(changed.output).toContain('new.ts')
  expect(changed.output).toContain('removed 1')
  expect(changed.output).toContain('caller.ts')
})

test('refuses malformed or old baselines and explains how to rebuild', () => {
  const baseline = join(candidate, 'baseline.json')
  const data = JSON.parse(readFileSync(baseline, 'utf8'))
  writeFileSync(baseline, '{}')
  expect(run(candidate).code).not.toBe(0)
  writeFileSync(baseline, JSON.stringify({ ...data, version: 1 }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('--write-baseline') })
  writeFileSync(baseline, JSON.stringify({ ...data, diagnostics: ['broken'] }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('Invalid diagnostic fingerprint') })
})
