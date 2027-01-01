import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version as typescriptVersion } from 'typescript'
import { parse } from 'yaml'
import { createSandboxedTestEnvironment, resolveTestNodeExecutable } from './test-environment'

const node = resolveTestNodeExecutable()
const root = mkdtempSync(join(tmpdir(), 'type-diagnostics-'))
const base = join(root, 'base')
const env = createSandboxedTestEnvironment(join(root, 'home'), {
  GIT_CONFIG_NOSYSTEM: '1',
  // Share compiled Node modules across the fixture processes, each with a fresh compiler.
  NODE_COMPILE_CACHE: join(root, 'node-cache'),
})
const error = 'consume(123)'
const literals = [
  'const label: string = "a  b".length',
  'const tail: string = `a${1}  b`.length',
  'const pattern: string = /a  b/.source.length',
].join('\n')
let candidate: string
const fixtureChecker = copyCandidateChecker(join(root, 'tooling'))

function git(dir: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim()
}

function writeConfig(dir: string, include = '*.ts') {
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', include: [include], exclude: [join(dir, 'ignored')],
  }))
}

function run(dir: string, option = '--baseline', ref = '', ...args: string[]) {
  return runChecker(dir, [fixtureChecker, option, join(dir, 'baseline.json'), ...args], ref)
}

function runChecker(dir: string, args: string[], ref = '') {
  // Node output can be lost through spawnSync pipes. Bun.file reuses the old file without truncating it.
  const errors = join(root, 'diagnostics.log')
  const summary = join(root, 'summary.log')
  writeFileSync(errors, '')
  writeFileSync(summary, '')
  const proc = Bun.spawnSync([node, ...args], {
    cwd: dir, env: { ...env, PR_BASE_REF: ref }, stderr: Bun.file(errors), stdout: Bun.file(summary),
  })
  return { code: proc.exitCode, output: readFileSync(summary, 'utf8') + readFileSync(errors, 'utf8') }
}

beforeAll(() => {
  mkdirSync(base)
  git(base, 'init', '-q', '-b', 'main')
  writeFileSync(join(base, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }))
  cpSync(join(base, 'package.json'), join(root, 'tooling/package.json'))
  writeFileSync(join(base, 'shared.json'), JSON.stringify({
    compilerOptions: { types: [], lib: ['es5'], rootDir: '.', strict: true, noEmit: false },
  }))
  writeConfig(base)
  writeFileSync(join(base, 'api.ts'), 'declare function consume(value: string): void\ndeclare function other(value: string): void')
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

function compileContract(lines: string[], strict = true) {
  writeFileSync(join(candidate, 'contract.ts'), lines.join('\n'))
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { types: [], module: 'ESNext', moduleResolution: 'bundler', strict, noEmit: true },
    files: ['contract.ts'],
  }))
  const result = spawnSync(node, [join(import.meta.dir, '../../node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], {
    cwd: candidate, env, encoding: 'utf8',
  })
  return { status: result.status, output: result.stdout + result.stderr }
}

// A dependency-only regression would appear on both sides of the nightly comparison.
test('the installed reconciler accepts the React context used by the Ink host', () => {
  symlinkSync(join(import.meta.dir, '../../node_modules'), join(candidate, 'node_modules'), 'junction')
  const result = compileContract([
    "import { createContext } from 'react'",
    "import createReconciler from 'react-reconciler'",
    "const context: Parameters<typeof createReconciler>[0]['HostTransitionContext'] = createContext<null>(null)",
  ], false)
  expect(result.status, result.output).toBe(0)
})

test('generated event builders preserve nested fields, dates, arrays and exact input shapes', () => {
  cpSync(join(import.meta.dir, '../../src/types/generated'), join(candidate, 'generated'), { recursive: true })
  const valid = [
    "import { ClaudeCodeInternalEvent as Event } from './generated/events_mono/claude_code/v1/claude_code_internal_event.js'",
    "import { GrowthbookExperimentEvent as Experiment } from './generated/events_mono/growthbook/v1/growthbook_experiment_event.js'",
    "import { PublicApiAuth } from './generated/events_mono/common/v1/auth.js'",
    "import { Timestamp } from './generated/google/protobuf/timestamp.js'",
    "Event.create({ client_timestamp: new Date(), env: { tags: ['cli'], github_actions_metadata: { actor_id: 'id' } } })",
    "Experiment.fromPartial({ auth: PublicApiAuth.create({ account_id: 1 }) })",
    'Timestamp.create({ seconds: 42 })',
  ]
  const passed = compileContract(valid)
  expect(passed.status, passed.output).toBe(0)
  const invalid = [
    "Event.create({ env: { tags: [1] } })",
    "Event.fromPartial({ env: { platform: 'linux', extra: true } })",
    "Experiment.create({ auth: { account_id: 1, extra: 'bad' } })",
    "PublicApiAuth.fromPartial({ account_id: 'string' })",
    'Timestamp.create({ seconds: 1, unexpected: 1 })',
  ]
  const failed = compileContract([...valid, ...invalid])
  expect(failed.status).not.toBe(0)
  for (const index of invalid.keys()) {
    expect(failed.output).toContain('contract.ts(' + (valid.length + index + 1) + ',')
  }
})

test('the adapter entry point requires its own clean typecheck before executing its tests', () => {
  const { scripts } = JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8'))
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({ scripts: { 'check:adapters': scripts['check:adapters'] } }))
  mkdirSync(join(candidate, 'node_modules'))
  symlinkSync(join(import.meta.dir, '../../node_modules/typescript'), join(candidate, 'node_modules/typescript'), 'junction')
  const project = join(candidate, 'adapters')
  mkdirSync(project)
  writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { types: [], lib: ['es5'], strict: true },
    files: ['handler.ts'],
  }))
  writeFileSync(join(project, 'handler.test.ts'), [
    "import { test } from 'bun:test'",
    "test('adapter fixture', async () => { await Bun.write('ran', 'ok') })",
  ].join('\n'))
  function check(source: string) {
    writeFileSync(join(project, 'handler.ts'), source)
    return spawnSync(process.execPath, ['run', 'check:adapters'], { cwd: candidate, env, encoding: 'utf8' })
  }
  const failed = check('export const message: string = 1')
  expect(failed.status).not.toBe(0)
  expect(failed.stdout + failed.stderr).toContain('TS2322')
  expect(existsSync(join(project, 'ran'))).toBe(false)
  const passed = check("export const message: string = 'ok'")
  expect(passed.status, passed.stdout + passed.stderr).toBe(0)
  expect(existsSync(join(project, 'ran'))).toBe(true)
  expect(existsSync(join(project, 'handler.js'))).toBe(false)
})

function copyCandidateChecker(directory = candidate) {
  const script = join(directory, 'scripts/pr/type-diagnostics.ts')
  mkdirSync(join(directory, 'scripts/pr'), { recursive: true })
  cpSync(join(import.meta.dir, 'type-diagnostics.ts'), script)
  // Keep the tool's own packages separate from the installation under test.
  mkdirSync(join(directory, 'scripts/node_modules'), { recursive: true })
  for (const name of ['typescript', 'jsonc-parser']) {
    symlinkSync(join(import.meta.dir, '../../node_modules', name), join(directory, 'scripts/node_modules', name), 'junction')
  }
  return script
}

function writePackageVersion(directory: string, name: string, version: string) {
  const pkg = join(directory, 'node_modules', name)
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version }))
  return pkg
}

function compilerLock(packages: Record<string, string[]>, compiler = typescriptVersion, native = typescriptVersion) {
  const platform = '@typescript/typescript-' + process.platform + '-' + process.arch
  return JSON.stringify({ packages: {
    ...packages,
    typescript: ['typescript@' + compiler],
    [platform]: [platform + '@' + native],
  } })
}

function writeLegacyCompiler(dir: string, packages: Record<string, string[]> = {}) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: '5.9.3' } }))
  writeFileSync(join(dir, 'bun.lock'), JSON.stringify({ packages: { ...packages, typescript: ['typescript@5.9.3'] } }))
}

function candidateComparison() {
  const checker = copyCandidateChecker()
  const history = mkdtempSync(join(root, 'history-'))
  cpSync(base, history, { recursive: true, filter: path => path !== join(base, 'baseline.json') })
  const baseline = join(candidate, 'migration.json')
  return {
    history,
    baseline,
    record: () => runChecker(history, [checker, '--write-baseline', baseline]),
    compare: () => runChecker(candidate, [checker, '--baseline', baseline]),
  }
}

test('candidate install inputs invalidate reuse across checkouts even with unchanged installed declarations', () => {
  const { history, baseline, record, compare } = candidateComparison()
  const manifest = {
    name: 'fixture', type: 'module', devDependencies: { typescript: typescriptVersion },
    dependencies: { a: '1', b: '2' }, patchedDependencies: { 'a@1': 'patches/a.patch' },
  }
  mkdirSync(join(candidate, 'patches'))
  mkdirSync(join(candidate, 'harness'))
  mkdirSync(join(candidate, 'desktop'))
  writeFileSync(join(candidate, 'package.json'), JSON.stringify(manifest))
  const lock = compilerLock({ a: ['a@1.0.0'], b: ['b@2.0.0'] })
  writeFileSync(join(candidate, 'bun.lock'), lock)
  for (const dir of [history, candidate]) {
    writePackageVersion(dir, 'a', '1.0.0')
    writePackageVersion(dir, 'b', '2.0.0')
    writePackageVersion(dir, 'typescript', typescriptVersion)
  }
  writeFileSync(join(candidate, 'patches/a.patch'), 'original patch')
  writeFileSync(join(candidate, 'harness/package.json'), JSON.stringify({ dependencies: { a: '1' } }))
  writeFileSync(join(candidate, 'harness/package-lock.json'), '{"lockfileVersion":3}')
  writeFileSync(join(candidate, 'desktop/package.json'), JSON.stringify({ devDependencies: { typescript: '6.0.3' } }))
  const recorded = record()
  expect(recorded.code, recorded.output).toBe(0)
  expect(readFileSync(baseline, 'utf8')).not.toContain(root)
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({
    ...manifest, scripts: { test: 'bun test' }, dependencies: { b: '2', a: '1' },
  }, null, 2))
  const unchanged = compare()
  expect(unchanged.code, unchanged.output).toBe(0)
  for (const [file, contents] of [
    ['bun.lock', 'changed lock'],
    ['bun.lock', lock + '\n'],
    ['package.json', JSON.stringify({ ...manifest, dependencies: { a: '1', b: '3' } })],
    ['package.json', JSON.stringify({ ...manifest, overrides: { a: '2' } })],
    ['package.json', JSON.stringify({ ...manifest, patchedDependencies: {} })],
    ['patches/a.patch', 'changed patch'],
    ['harness/package.json', JSON.stringify({ dependencies: { a: '2' } })],
    ['harness/package-lock.json', '{"lockfileVersion":3,"packages":{}}'],
  ]) {
    const path = join(candidate, file)
    const previous = readFileSync(path)
    writeFileSync(path, contents)
    const stale = compare()
    expect(stale.code, file + ': ' + stale.output).toBe(1)
    expect(stale.output).toContain('candidate install inputs')
    expect(stale.output).toContain('--write-baseline')
    writeFileSync(path, previous)
  }
  rmSync(join(candidate, 'patches/a.patch'))
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('a.patch') })
})

test('Harness postinstall command and patch bytes are candidate installation inputs', () => {
  const { record, compare } = candidateComparison()
  const harness = join(candidate, 'harness')
  const file = join(harness, 'scripts/patch-gaxios.mjs')
  mkdirSync(join(harness, 'scripts'), { recursive: true })
  writeFileSync(file, '// original')
  const manifest = join(harness, 'package.json')
  writeFileSync(manifest, JSON.stringify({ scripts: { test: 'vitest' } }))
  const recorded = record()
  expect(recorded.code, recorded.output).toBe(0)
  writeFileSync(manifest, JSON.stringify({ scripts: { test: 'vitest run' } }))
  expect(compare().code).toBe(0)
  writeFileSync(manifest, JSON.stringify({ scripts: { postinstall: 'node scripts/patch-gaxios.mjs' } }))
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('candidate install inputs') })
  writeFileSync(manifest, '{}')
  writeFileSync(file, '// changed')
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('candidate install inputs') })
})

test('candidate Harness patch must be present in the actual baseline installation', () => {
  const { history, baseline, record } = candidateComparison()
  const harness = join(candidate, 'harness')
  mkdirSync(join(harness, 'scripts'), { recursive: true })
  writeFileSync(join(harness, 'scripts/patch-gaxios.mjs'), 'throw new Error("do not execute")')
  writeFileSync(join(harness, 'package.json'), JSON.stringify({ scripts: { postinstall: 'node scripts/patch-gaxios.mjs' } }))
  writeFileSync(join(harness, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/gaxios': { version: '7.3.1' } } }))
  const gaxios = writePackageVersion(join(history, 'harness'), 'gaxios', '7.3.1')
  for (const format of ['cjs', 'esm']) {
    const dir = join(gaxios, 'build', format, 'src')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'gaxios.d.ts'), 'interface FetchCompliance { fetch: typeof fetch }')
  }
  const result = record()
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain('gaxios.d.ts')
  expect(result.output).toContain('npm --prefix harness ci')
  expect(existsSync(baseline)).toBe(false)
})

test('candidate TypeScript pin must match the loaded compiler before recording a baseline', () => {
  const { baseline, record } = candidateComparison()
  for (const typescript of ['5.9.3', '^' + typescriptVersion]) {
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({
      name: 'fixture', type: 'module', devDependencies: { typescript },
    }))
    const result = record()
    expect(result.code, result.output).toBe(1)
    expect(result.output).toContain('candidate TypeScript')
    expect(result.output).toContain(typescriptVersion)
    expect(existsSync(baseline)).toBe(false)
  }
})

function runNightlyComparison(expectedStatus: number) {
  const workflow = parse(readFileSync(join(import.meta.dir, '../../.github/workflows/nightly-quality.yml'), 'utf8'))
  const steps: { id?: string; name?: string; run?: string }[] = workflow.jobs['full-deterministic'].steps
  const command = steps.find(step => step.id === 'type-diagnostics')?.run
  if (!command) throw new Error('Missing diagnostic step')
  const scratch = mkdtempSync(join(root, 'runner temp '))
  const output = join(candidate, 'outputs')
  writeFileSync(output, 'existing=value\n')
  const result = spawnSync('bash', ['-c', command], {
    cwd: candidate, encoding: 'utf8', env: { ...env, RUNNER_TEMP: scratch, GITHUB_WORKSPACE: candidate, GITHUB_OUTPUT: output },
  })
  expect(result.status, result.stdout + result.stderr).toBe(expectedStatus)
  const report = readFileSync(join(candidate, 'artifacts/type-diagnostics.log'), 'utf8')
  expect(report).toContain(git(candidate, 'rev-parse', 'HEAD^'))
  expect(git(candidate, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  expect(readdirSync(scratch)).toEqual([])
  return { report, output: readFileSync(output, 'utf8'), status: result.status, steps }
}

test.skipIf(process.platform === 'win32')('nightly retains the lockfile notice for older checkers without migration options', () => {
  writeFileSync(join(candidate, 'bun.lock'), '{"packages":{}}')
  git(candidate, 'add', 'bun.lock')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'lock update')
  mkdirSync(join(candidate, 'scripts/pr'), { recursive: true })
  writeFileSync(join(candidate, 'scripts/pr/type-diagnostics.ts'), [
    'if (process.argv.length !== 4) throw new Error("unexpected options")',
    'console.log("legacy checker", process.argv[2])',
  ].join('\n'))
  const { report, output } = runNightlyComparison(0)
  expect(report).toContain('legacy checker --write-baseline')
  expect(report).toContain('legacy checker --baseline')
  expect(report.match(/::notice::Lockfiles or patches changed/g)).toHaveLength(1)
  expect(output).toBe('existing=value\ndependency_diagnostics=unverified\n')
})

test.skipIf(process.platform === 'win32').each([
  'same', 'upgraded', 'null-checks', 'patched', 'manifest', 'scripts', 'locked', 'combined', 'dependency-only',
])('full workflow compares the first parent and cleans up (%s dependencies)', dependencies => {
  const upgrade = dependencies === 'upgraded'
  const nullChecks = dependencies === 'null-checks'
  const dependencyOnly = dependencies === 'dependency-only'
  const lockChanged = dependencyOnly || dependencies === 'locked' || dependencies === 'combined'
  copyCandidateChecker()
  const packages = { 'fixture-types': ['fixture-types@1.0.0'] }
  writeFileSync(join(candidate, 'bun.lock'), JSON.stringify({ packages }))
  writePackageVersion(candidate, 'fixture-types', lockChanged ? '2.0.0' : '1.0.0')
  // The same dependency error in both checkouts must keep its fingerprint.
  writeFileSync(join(candidate, 'node_modules/fixture-types/index.d.ts'), 'export type Value = MissingType')
  writeFileSync(join(candidate, 'dependency.ts'), "import 'fixture-types'")
  if (upgrade) {
    writeLegacyCompiler(candidate, packages)
    writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], lib: ['es5'], baseUrl: '.' }, include: ['*.ts'] }))
  }
  if (nullChecks) {
    writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { types: [], lib: ['es5'], strict: false }, include: ['*.ts'],
    }))
    writeFileSync(join(candidate, 'caller.ts'), 'consume(null)')
    git(candidate, 'add', 'caller.ts')
  }
  git(candidate, 'add', 'dependency.ts', 'package.json', 'tsconfig.json', 'bun.lock')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'use dependency')
  if (!dependencyOnly) writeFileSync(join(candidate, 'caller.ts'), 'consume(456)')
  if (upgrade) {
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: typescriptVersion } }))
    writeFileSync(join(candidate, 'bun.lock'), compilerLock(packages))
    writePackageVersion(candidate, 'typescript', typescriptVersion)
  }
  if (upgrade || nullChecks) {
    writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { types: [], lib: ['es5'], strict: false, strictNullChecks: true }, include: ['*.ts'],
    }))
  }
  if (nullChecks) writeFileSync(join(candidate, 'caller.ts'), 'consume(undefined)')
  if (dependencies === 'patched' || dependencies === 'combined') {
    mkdirSync(join(candidate, 'patches'))
    writeFileSync(join(candidate, 'patches/dependency.patch'), 'fixture')
    git(candidate, 'add', 'patches/dependency.patch')
  }
  if (lockChanged) {
    writeFileSync(join(candidate, 'bun.lock'), JSON.stringify({ packages: { 'fixture-types': ['fixture-types@2.0.0'] } }))
  }
  if (dependencies === 'manifest' || dependencies === 'scripts') {
    const change = dependencies === 'manifest' ? { dependencies: { 'fixture-types': '1' } } : { scripts: { start: 'node main.js' } }
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', ...change }))
  }
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'change diagnostic')
  const { report, output, status, steps } = runNightlyComparison(dependencyOnly ? 0 : 1)
  if (dependencyOnly) {
    expect(report).toContain('5 diagnostics, 0 new')
  } else {
    expect(report).toContain('5 diagnostics, 1 new')
    expect(report).toContain('caller.ts(1,9): error TS2345')
  }
  expect(report.includes('Comparing baseline sources with compiler options')).toBe(upgrade || nullChecks)
  if (nullChecks) expect(report).toContain('recorded 5 diagnostics')
  const notices = report.match(/Both source revisions use candidate dependencies/g) ?? []
  expect(notices).toHaveLength(['same', 'scripts', 'null-checks'].includes(dependencies) ? 0 : 1)
  const stepOutput = notices.length ? 'dependency_diagnostics=unverified\n' : ''
  expect(output).toBe('existing=value\n' + stepOutput)
  if (notices.length) {
    expect(report).toContain('Installation inputs changed. Both source revisions use candidate dependencies. ' +
      'Dependency-only diagnostics are unverified. Use --previous-install to compare the previous frozen installation.')
  }
  if (dependencyOnly || dependencies === 'locked') {
    const summary = steps.find(step => step.name === 'Summarize every nightly lane')?.run
    if (!summary) throw new Error('Missing nightly summary')
    const outputs = Object.fromEntries(output.trim().split('\n').map(line => line.split('=')))
    const outcome = status === 0 ? 'success' : 'failure'
    const lanes = { 'type-diagnostics': { outcome, outputs } }
    const summarized = spawnSync('bash', ['-c', summary], {
      cwd: candidate, encoding: 'utf8',
      env: { ...env, LANE_RESULTS: JSON.stringify(lanes), GITHUB_STEP_SUMMARY: join(candidate, 'summary.md') },
    })
    expect(summarized.status, summarized.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(candidate, 'artifacts/nightly-summary.json'), 'utf8'))).toEqual([{
      id: 'type-diagnostics', outcome: dependencyOnly ? 'unverified' : 'failure',
      reason: expect.stringContaining('comparison with the previous installation'),
    }])
  }
})

test('records the source checkout and resolved config without checkout-specific paths', () => {
  const raw = readFileSync(join(base, 'baseline.json'), 'utf8')
  expect(raw).not.toContain(root)
  expect(JSON.parse(raw)).toMatchObject({
    version: 3,
    sourceCommit: git(base, 'rev-parse', 'HEAD'),
    project: { name: 'fixture', config: 'tsconfig.json' },
    compilerOptions: { rootDir: '.', strict: true, noEmit: true },
    inputs: ['api.ts', 'caller.ts', 'literals.ts'],
    scope: { include: ['*.ts'], exclude: ['ignored'] },
  })
  writeFileSync(join(candidate, 'shared.json'), JSON.stringify({
    compilerOptions: { strict: true, rootDir: '.', lib: ['es5'], types: [] },
  }))
  const compared = run(candidate, '--baseline', 'main')
  expect(compared.code, compared.output).toBe(0)
  expect(compared.output).toContain('4 diagnostics, 0 new')
  expect(compared.output).not.toContain('exclude changed')
})

test('migration uses only target options and rejects dropping existing files', () => {
  const target = mkdtempSync(join(root, 'migration-'))
  const settings = join(target, 'tsconfig.json')
  writeFileSync(join(target, 'caller.ts'), error)
  rmSync(join(candidate, 'baseline.json'))
  writeFileSync(join(candidate, 'enabled.js'), 'let flag = true')
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { allowJs: true }, include: ['*.ts', '*.js'],
  }))
  writeLegacyCompiler(candidate)
  git(candidate, 'add', 'package.json', 'bun.lock', 'tsconfig.json', 'enabled.js')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'include JavaScript')
  writeFileSync(settings, JSON.stringify({ compilerOptions: { allowJs: false }, include: ['caller.ts'] }))
  const migrate = () => run(candidate, '--write-baseline', 'HEAD', '--compiler-options-from', settings)
  expect(migrate()).toMatchObject({ code: 1, output: expect.stringContaining('drop project inputs') })
  const options = { types: [], lib: ['es5'], rootDir: '.', allowJs: true, allowImportingTsExtensions: true }
  writeFileSync(settings, JSON.stringify({ compilerOptions: { ...options, strict: false }, include: ['caller.ts'] }))
  expect(migrate()).toMatchObject({ code: 1, output: expect.stringContaining('compiler options mismatch') })
  writeFileSync(settings, JSON.stringify({ compilerOptions: { ...options, strict: true }, include: ['caller.ts'] }))
  const result = migrate()
  expect(result.code, result.output).toBe(0)
  expect(JSON.parse(readFileSync(join(candidate, 'baseline.json'), 'utf8'))).toMatchObject({
    compilerOptions: { strict: true, allowJs: true, allowImportingTsExtensions: true },
    scope: { include: ['*.ts', '*.js'] },
    inputs: ['api.ts', 'caller.ts', 'enabled.js', 'literals.ts'],
  })
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('compiler options mismatch') })
})

test('migration cannot turn off individual checks or the native strict default', () => {
  const { history, baseline } = candidateComparison()
  const target = join(candidate, 'tsconfig.json')
  const options = { types: [], lib: ['es5'] }
  writeFileSync(join(history, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: typescriptVersion } }))
  writeFileSync(join(history, 'bun.lock'), compilerLock({}))
  git(history, 'add', 'bun.lock')
  for (const [original, proposed] of [
    [{ strict: false, strictNullChecks: true }, { strict: false }],
    [{ strict: true }, { strict: true, strictNullChecks: false }],
    [{ strict: false, strictFunctionTypes: true }, { strict: false, strictNullChecks: true }],
    [{ strict: true }, { strict: true, useUnknownInCatchVariables: false }],
    [{ strict: false, noImplicitThis: true }, { strict: false, noImplicitThis: false }],
    [{}, { strict: false }],
    [{ baseUrl: '.' }, { strict: false }],
    [{ strict: false, baseUrl: '.' }, { strict: false, strictNullChecks: true }],
    [{ strict: false }, { strict: false, strictNullChecks: true, allowImportingTsExtensions: true }],
  ]) {
    writeFileSync(join(history, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...options, ...original } }))
    git(history, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'existing checks')
    writeFileSync(target, JSON.stringify({ compilerOptions: { ...options, ...proposed } }))
    const result = runChecker(history, [
      join(candidate, 'scripts/pr/type-diagnostics.ts'), '--write-baseline', baseline,
      '--compiler-options-from', target,
    ])
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining('compiler options mismatch') })
    expect(existsSync(baseline)).toBe(false)
  }
})

test('only a matching historical TypeScript 5 lock permits translating the old strict default', () => {
  const { history, baseline } = candidateComparison()
  const target = join(candidate, 'tsconfig.json')
  const options = { types: [], lib: ['es5'] }
  writeFileSync(target, JSON.stringify({ compilerOptions: { ...options, strict: false } }))
  writeFileSync(join(history, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }))
  for (const [pin, locked, error] of [
    ['5.9.3', '6.0.3', 'Expected historical TypeScript 5.9.3 in bun.lock'],
    ['6.0.3', '6.0.3', 'compiler options mismatch'],
  ]) {
    writeFileSync(join(history, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: pin } }))
    writeFileSync(join(history, 'bun.lock'), compilerLock({}, locked))
    git(history, 'add', 'bun.lock')
    git(history, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'compiler pin')
    const result = runChecker(history, [
      join(candidate, 'scripts/pr/type-diagnostics.ts'), '--write-baseline', baseline, '--compiler-options-from', target,
    ])
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining(error) })
    expect(existsSync(baseline)).toBe(false)
  }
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

test('ordinary string quotes in arguments and guards preserve diagnostic identity', () => {
  const caller = join(candidate, 'caller.ts')
  const source = [
    'declare function parse(input: number): void',
    "parse('unchanged')",
    'declare const x: { kind: string; value: string }',
    "if (x.kind === 'open') x.value.missing",
  ].join('\n')
  writeFileSync(caller, source)
  recordCandidate(['caller.ts'])
  const formatted = source.replaceAll("'", '"')
  writeFileSync(caller, formatted)
  const same = run(candidate)
  expect(same.code, same.output).toBe(0)
  expect(same.output).toContain('5 diagnostics, 0 new')
  writeFileSync(caller, formatted.replace('unchanged', 'unch anged').replace('open', 'closed'))
  const changed = run(candidate)
  expect(changed.code, changed.output).toBe(1)
  expect(changed.output).toContain('5 diagnostics, 2 new')
})

test('keeps the enclosing call across line breaks, comments and UTF-16 offsets', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, '/* 中文🚀 */ consume(\n  123\n)')
  const wrapped = run(candidate)
  expect(wrapped.code, wrapped.output).toBe(0)
  writeFileSync(caller, '/* 中文🚀 */ other(\n  123\n)')
  const replaced = run(candidate)
  expect(replaced.code).toBe(1)
  expect(replaced.output).toContain('4 diagnostics, 1 new')
  expect(replaced.output).toContain('caller.ts(2,3): error TS2345')
})

test.each(['obj.n', 'make()', '{ n: 1 }'])('detects API errors moving between callers with argument %s', value => {
  const signature = (type: string) => value === '{ n: 1 }' ? `{ n: ${type} }` : type
  const api = (first: string, second: string) => [
    'declare const obj: { n: number }',
    'declare function make(): number',
    `declare function a(x: ${signature(first)}): void`,
    `declare function b(x: ${signature(second)}): void`,
  ].join('\n')
  writeFileSync(join(candidate, 'api.ts'), api('string', 'number'))
  writeFileSync(join(candidate, 'caller.ts'), `a(${value})\nb(${value})`)
  recordCandidate(['api.ts', 'caller.ts'])
  writeFileSync(join(candidate, 'api.ts'), api('number', 'string'))
  const moved = run(candidate)
  expect(moved.code).toBe(1)
  expect(moved.output).toContain('4 diagnostics, 1 new')
  expect(moved.output).toContain('caller.ts(2,')
})

test('ignores siblings and trailing commas but distinguishes argument positions', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), 'declare function f(a: string, b: string): void')
  writeFileSync(caller, 'f(1, "before")')
  recordCandidate(['api.ts', 'caller.ts'])
  writeFileSync(caller, 'f(\n  1,\n  "after",\n)')
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  writeFileSync(caller, 'f("after", 1)')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('4 diagnostics, 1 new') })
})

test('ignores unrelated sibling edits while detecting a changed receiver', () => {
  const caller = join(candidate, 'caller.ts')
  const code = (receiver: string, sibling: string) =>
    `const a = {}, b = {}; const text = [${receiver}.missing, "${sibling}"].join(",")`
  writeFileSync(caller, code('a', 'before'))
  recordCandidate(['caller.ts'])
  writeFileSync(caller, code('a', 'after'))
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  writeFileSync(caller, code('b', 'after'))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('4 diagnostics, 1 new') })
})

test.each([
  'function first(x: A) { return x.toFixed() }\nfunction second(x: B) { return x.toFixed() }',
  'const first = (x: A) => x.toFixed()\nconst second = (x: B) => x.toFixed()',
  'a.map(x => x.toFixed())\nb.map(x => x.toFixed())',
  'a.map(function (x) { return x.toFixed() })\nb.map(function (x) { return x.toFixed() })',
  'each(x => x.toFixed(), x => x.toFixed())',
  'class First { use(x: A) { return x.toFixed() } }\nclass Second { use(x: B) { return x.toFixed() } }',
  'consume({ left: { id: 1 }, right: { id: 1 } })',
])('tracks a diagnostic that moves within an unchanged file after a type swap (%#)', code => {
  const api = (a: string, b: string) => [
    `type A = ${a}; type B = ${b}`,
    'declare const a: A[], b: B[]',
    'declare function each(f: (x: A) => void, g: (x: B) => void): void',
    'declare function consume(options: { left: { id: A }, right: { id: B } }): void',
  ].join('\n')
  writeFileSync(join(candidate, 'api.ts'), api('string', 'number'))
  writeFileSync(join(candidate, 'caller.ts'), code)
  recordCandidate(['api.ts', 'caller.ts'])
  writeFileSync(join(candidate, 'api.ts'), api('number', 'string'))
  const moved = run(candidate)
  expect(moved.code, moved.output).toBe(1)
  expect(moved.output).toContain('4 diagnostics, 1 new')
  expect(moved.output).toContain('caller.ts(')
})

test.each([
  ['trailing numeric callback overloads', [
    'declare function listen(cb: (x: A) => void, key: 1): void; declare function listen(cb: (x: B) => void, key: 2): void',
    'listen(x => x.toFixed(), 1)',
    'const label = "before"',
    'listen(x => x.toFixed(), 2)',
  ].join('\n')],
  ['trailing boolean constructor overloads', [
    'declare class View { constructor(cb: (x: A) => void, key: true); constructor(cb: (x: B) => void, key: false) }',
    'new View(x => x.toFixed(), true)',
    'const label = "before"',
    'new View(x => x.toFixed(), false)',
  ].join('\n')],
  ['for-of iterables', [
    'declare const first: A[], second: B[]',
    'for (const item of first) item.toFixed()',
    'const label = "before"',
    'for (const item of second) item.toFixed()',
  ].join('\n')],
  ['if and else arms', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  if (m.kind === "a") { return m.value.toFixed() } else {',
    '    const status = "before"',
    '    return m.value.toFixed()',
    '  }',
    '}',
  ].join('\n')],
  ['short-circuit AND guards', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  m.kind === "a" && m.value.toFixed()',
    '  const label = "before"',
    '  m.kind === "b" && m.value.toFixed()',
    '}',
  ].join('\n')],
  ['short-circuit OR guards', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  m.kind !== "a" || m.value.toFixed()',
    '  const label = "before"',
    '  m.kind !== "b" || m.value.toFixed()',
    '}',
  ].join('\n')],
  ['conditional expression arms', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  return m.kind === "a"',
    '    ? m.value.toFixed()',
    '    : m.value.toFixed() + "before"',
    '}',
  ].join('\n')],
  ['switch cases', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  switch (m.kind) {',
    '    case "a": return m.value.toFixed()',
    '    case "b": return m.value.toFixed()',
    '    default: return "before"',
    '  }',
    '}',
  ].join('\n')],
  ['JSX callback props', [
    'declare function View(p: { left: (x: A) => void; right: (x: B) => void; label: string }): null',
    'const screen = <View',
    '  left={x => x.toFixed()}',
    '  right={x => x.toFixed()}',
    '  label="before"',
    '/>',
  ].join('\n')],
  ['JSX children callbacks', [
    'declare namespace JSX { interface ElementChildrenAttribute { children: {} } }',
    'declare function Left(p: { children: (x: A) => void }): null; declare function Right(p: { children: (x: B) => void }): null',
    '<Left>{x => x.toFixed()}</Left>;',
    '<Right>{x => x.toFixed()}</Right>;',
    'const label = "before"',
  ].join('\n')],
])('distinguishes %s across a type swap but ignores nearby edits', (_name, source) => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'preserve' }, files: ['api.ts', 'panel.tsx'],
  }))
  const api = join(candidate, 'api.ts')
  const panel = join(candidate, 'panel.tsx')
  writeFileSync(api, 'type A = string; type B = number')
  writeFileSync(panel, source)
  recordCandidate(['api.ts', 'panel.tsx'])

  writeFileSync(panel, '\n' + source.replace('"before"', '"after"'))
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  expect(edited.output).toContain('1 diagnostics, 0 new')

  writeFileSync(panel, source)
  writeFileSync(api, 'type A = number; type B = string')
  const moved = run(candidate)
  expect(moved.code, moved.output).toBe(1)
  expect(moved.output).toContain('1 diagnostics, 1 new')
  expect(moved.output).toContain('panel.tsx(4,')
  expect(moved.output).toContain('TS2339')
  writeFileSync(panel, '// same caller, new signature\n' + source.replace('"before"', '"after"'))
  const shifted = run(candidate)
  expect(shifted.code, shifted.output).toBe(1)
  expect(shifted.output).toContain('panel.tsx(5,')
})

test('a changed nullish guard separates identical failing fallback expressions', () => {
  const path = join(candidate, 'caller.ts')
  writeFileSync(path, 'declare const a: string | undefined, b: string | undefined\na ?? consume(123)')
  recordCandidate(['caller.ts'])
  writeFileSync(path, 'declare const a: string | undefined, b: string | undefined\n(a) ?? consume(123)')
  const formatting = run(candidate)
  expect(formatting.code, formatting.output).toBe(0)
  writeFileSync(path, 'declare const a: string | undefined, b: string | undefined\nb ?? consume(123)')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('4 diagnostics, 1 new') })
})

test.each([
  ['inferred', 'key: K, value: Payloads[K]', 'send("open", 1, "before")\nsend("close", 1, "before")'],
  ['explicit', 'value: Payloads[K]', 'send<"open">(1, "before")\nsend<"close">(1, "before")'],
  ['trailing', 'value: Payloads[K], key: K', 'send(1, "open", "before")\nsend(1, "close", "before")'],
])('keeps argument errors tied to the %s key selecting a generic payload across caller edits', (_kind, params, source) => {
  const api = join(candidate, 'api.ts')
  const caller = join(candidate, 'caller.ts')
  const declarations = (open: string, close: string) => [
    `type Payloads = { open: ${open}, close: ${close} }`,
    `declare function send<K extends keyof Payloads>(${params}, label: string): void`,
  ].join('\n')
  writeFileSync(api, declarations('string', 'number'))
  writeFileSync(caller, source)
  recordCandidate(['api.ts', 'caller.ts'])
  const edited = source.replaceAll('"', "'").replaceAll('before', 'after') + '\n// added comment'
  writeFileSync(caller, edited)
  const same = run(candidate)
  expect(same.code, same.output).toBe(0)
  writeFileSync(api, declarations('number', 'string'))
  for (const content of [source, edited]) {
    writeFileSync(caller, content)
    const moved = run(candidate)
    expect(moved.code, moved.output).toBe(1)
    expect(moved.output).toContain('4 diagnostics, 1 new')
    expect(moved.output).toContain('caller.ts(2,')
    expect(moved.output).toContain('error TS2345')
  }
})

test('listeners with identical callbacks keep errors tied to their event across edits and overload changes', () => {
  const api = join(candidate, 'api.ts')
  const caller = join(candidate, 'caller.ts')
  const listeners = 'on("left", x => x.toFixed())\non("right", x => x.toFixed())'
  const overloads = (left: string, right: string) => [
    'declare function on(event: "left", handler: (value: ' + left + ') => void): void',
    'declare function on(event: "right", handler: (value: ' + right + ') => void): void',
  ].join('\n')
  writeFileSync(api, overloads('string', 'number'))
  writeFileSync(caller, listeners)
  recordCandidate(['api.ts', 'caller.ts'])

  const edited = listeners.replaceAll('"', "'") + '\nexport const extra = 1'
  writeFileSync(caller, edited)
  const unchanged = run(candidate)
  expect(unchanged.code, unchanged.output).toBe(0)
  expect(unchanged.output).toContain('4 diagnostics, 0 new')

  writeFileSync(api, overloads('number', 'string'))
  for (const source of [listeners, listeners + '\n', edited]) {
    writeFileSync(caller, source)
    const moved = run(candidate)
    expect(moved.code, moved.output).toBe(1)
    expect(moved.output).toContain('4 diagnostics, 1 new')
    expect(moved.output).toContain('caller.ts(2,20): error TS2339')
  }
})

test('edited listeners count repeated errors per event for standard and overloaded callbacks', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), [
    'type Handler = (event: { type: string }) => void',
    'declare const socket: {',
    '  once(name: string, handler: Handler): void',
    '  addEventListener(name: string, handler: Handler): void',
    '  subscribe(label: string, name: "open", handler: Handler): void',
    '  subscribe(label: string, name: "error", handler: Handler): void',
    '}',
  ].join('\n'))
  const open = [
    'socket.once("open", event => event.data)',
    'socket.addEventListener("open", event => event.data)',
    'socket.subscribe("before", "open", event => event.data)',
  ].join('\n')
  writeFileSync(caller, [open, open].join('\n'))
  recordCandidate(['api.ts', 'caller.ts'])

  const quoted = open.replaceAll('"', "'").replace('before', 'after')
  writeFileSync(caller, [quoted, open.replaceAll('"open"', '"error"')].join('\n'))
  const moved = run(candidate)
  expect(moved.code, moved.output).toBe(1)
  expect(moved.output).toContain('9 diagnostics, 3 new')
  for (const line of [4, 5, 6]) expect(moved.output).toContain('caller.ts(' + line + ',')

  writeFileSync(caller, [quoted, open, open].join('\n'))
  const duplicate = run(candidate)
  expect(duplicate.code, duplicate.output).toBe(1)
  expect(duplicate.output).toContain('12 diagnostics, 3 new')
  for (const line of [7, 8, 9]) expect(duplicate.output).toContain('caller.ts(' + line + ',')
})

test('editing test descriptions and ordinary labels keeps callback errors in place', () => {
  const caller = join(candidate, 'caller.ts')
  const source = [
    'declare function test(title: string, run: () => void): void',
    'declare function wrap(label: string, run: (value: string) => void): void',
    'test("before", () => consume(123))',
    'wrap("before", value => value.toFixed())',
  ].join('\n')
  writeFileSync(caller, source)
  recordCandidate(['caller.ts'])
  writeFileSync(caller, source.replaceAll('before', 'after'))
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  expect(edited.output).toContain('5 diagnostics, 0 new')
})

test('normalizes import quotes and redundant guard parentheses without losing the branch', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), 'export const flag = true')
  const source = [
    "import { missing, flag } from './api'",
    'if (flag) { const value: string = 1 }',
  ].join('\n')
  writeFileSync(caller, source)
  recordCandidate(['api.ts', 'caller.ts'])
  const formatted = source.replace("'./api'", '"./api"').replace('(flag)', '(((flag)))')
  writeFileSync(caller, formatted)
  const compared = run(candidate)
  expect(compared.code, compared.output).toBe(0)
  expect(compared.output).toContain('5 diagnostics, 0 new')
  writeFileSync(caller, formatted.replace('(((flag)))', '(!flag)'))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('5 diagnostics, 1 new') })
})

test('TS2307 follows the module specifier across import aliases, re-exports and dynamic import quotes', () => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { lib: ['es2015'], module: 'ESNext', moduleResolution: 'bundler' },
    files: ['caller.ts'],
  }))
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, [
    "import type { Model } from './types'",
    "export { item } from './items'",
    "void import('./lazy')",
  ].join('\n'))
  recordCandidate(['caller.ts'])
  const edited = [
    'import type { Model as Local } from "./types"',
    'export { item as renamed } from "./items"',
    'void import("./lazy")',
  ].join('\n')
  writeFileSync(caller, edited)
  const unchanged = run(candidate)
  expect(unchanged.code, unchanged.output).toBe(0)
  expect(unchanged.output).toContain('3 diagnostics, 0 new')

  writeFileSync(caller, edited.replace('./types', './changed'))
  const renamed = run(candidate)
  expect(renamed.code).toBe(1)
  expect(renamed.output).toContain('3 diagnostics, 1 new')
  expect(renamed.output).toContain("TS2307: Cannot find module './changed'")

  writeFileSync(caller, edited + "\nvoid import('./lazy')")
  const duplicate = run(candidate)
  expect(duplicate.code).toBe(1)
  expect(duplicate.output).toContain('4 diagnostics, 1 new')
  expect(duplicate.output).toContain('caller.ts(4,13): error TS2307')
})

test('TS2307 follows repeated dynamic imports consolidated into a loader without hiding new imports', () => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { lib: ['es2015'], module: 'ESNext', moduleResolution: 'bundler' },
    files: ['caller.ts'],
  }))
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, [
    "async function first() { const { read } = await import('client'); return read() }",
    "async function second() { const lib = await import('client'); return lib.write() }",
    "import type { Report } from 'report'",
  ].join('\n'))
  recordCandidate(['caller.ts'])
  const load = 'function load() { return import("client") }'
  const typeOnly = 'import type { Report } from "report"'
  writeFileSync(caller, [load, typeOnly, 'void load()'].join('\n'))
  const moved = run(candidate)
  expect(moved.code, moved.output).toBe(0)
  expect(moved.output).toContain('2 diagnostics, 0 new')

  writeFileSync(caller, [load, typeOnly, "import { call } from 'client'", 'void call()'].join('\n'))
  const eager = run(candidate)
  expect(eager.code, eager.output).toBe(1)
  expect(eager.output).toContain('3 diagnostics, 1 new')
  expect(eager.output).toContain('caller.ts(3,')
  writeFileSync(caller, [load, typeOnly.replace('import type', 'import'), 'void Report'].join('\n'))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('2 diagnostics, 1 new') })
})

test('TS2307 distinguishes type-only imports and exports from value references to the same module', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, "import type { Foo } from 'foo'\nexport type { Bar } from 'bar'")
  recordCandidate(['caller.ts'])
  writeFileSync(caller, 'import { type Foo as Other } from "foo"\nexport { type Bar as Value } from "bar"')
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('5 diagnostics, 0 new') })
  writeFileSync(caller, 'import { Foo } from "foo"\nexport { Bar } from "bar"')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('5 diagnostics, 2 new') })
})

test('TS2307 in import types ignores quotes but retains module names and duplicate counts', () => {
  const caller = join(candidate, 'caller.ts')
  const source = "type Model = import('./model').Model\ntype Module = typeof import('./module')"
  writeFileSync(caller, source)
  recordCandidate(['caller.ts'])

  const edited = source.replaceAll("'", '"')
  writeFileSync(caller, edited)
  const unchanged = run(candidate)
  expect(unchanged.code, unchanged.output).toBe(0)
  expect(unchanged.output).toContain('5 diagnostics, 0 new')

  writeFileSync(caller, edited.replace('./model', './renamed'))
  const renamed = run(candidate)
  expect(renamed.code, renamed.output).toBe(1)
  expect(renamed.output).toContain('5 diagnostics, 1 new')
  expect(renamed.output).toContain("TS2307: Cannot find module './renamed'")

  writeFileSync(caller, edited + " | typeof import('./module')")
  const duplicate = run(candidate)
  expect(duplicate.code, duplicate.output).toBe(1)
  expect(duplicate.output).toContain('6 diagnostics, 1 new')
  expect(duplicate.output).toContain("TS2307: Cannot find module './module'")
})

test('signature diagnostics follow their method and parameter slot across edits to neighboring methods', () => {
  const caller = join(candidate, 'caller.ts')
  const read = 'read(a: string, b: Missing): Absent { return 1 }'
  writeFileSync(caller, `export const api = { ${read}, ok() { return 0 } }`)
  recordCandidate(['caller.ts'])
  writeFileSync(caller, `export const api = { ok() { return 2 },\n  ${read} }`)
  const unchanged = run(candidate)
  expect(unchanged.code, unchanged.output).toBe(0)
  expect(unchanged.output).toContain('5 diagnostics, 0 new')
  writeFileSync(caller, 'export const api = { read(a: Missing, b: string): Absent { return 0 } }')
  const swapped = run(candidate)
  expect(swapped.code).toBe(1)
  expect(swapped.output).toContain('5 diagnostics, 1 new')
  expect(swapped.output).toContain("Cannot find name 'Missing'")
  writeFileSync(caller, `export const api = { ${read.replace('read', 'write')} }`)
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('5 diagnostics, 2 new') })
})

test('an unrelated edit within a callback leaves the existing comparison error in place', () => {
  const caller = join(candidate, 'caller.ts')
  const source = (message: string) => [
    'declare function wrap(callback: () => void): void',
    'wrap(() => {',
    '  if ("external" === "internal") return',
    `  consume("${message}")`,
    '})',
  ].join('\n')
  writeFileSync(caller, source('before'))
  recordCandidate(['caller.ts'])
  writeFileSync(caller, source('after'))
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  expect(edited.output).toContain('4 diagnostics, 0 new')
})

test('a valid array sibling or import does not invalidate an existing error', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), 'export const valid = 1')
  writeFileSync(caller, "import { missing } from './api'\nconst values: string[] = [1, 'before']")
  recordCandidate(['api.ts', 'caller.ts'])
  const updated = "import { missing, valid } from './api'\nconst values: string[] = [1, 'after',]"
  writeFileSync(caller, updated)
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  writeFileSync(caller, updated.replace("1, 'after'", "'after', 1"))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('5 diagnostics, 1 new') })
})

test('object destructuring tracks the selected field and source independently of sibling fixes', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), 'type Api = { valid: number }; declare const first: Api, second: Api')
  writeFileSync(caller, 'const { missing, removed } = first')
  recordCandidate(['api.ts', 'caller.ts'])

  writeFileSync(caller, '\nconst { valid,\n  missing,\n} = first')
  const fixed = run(candidate)
  expect(fixed.code, fixed.output).toBe(0)
  expect(fixed.output).toContain('4 diagnostics, 0 new')

  writeFileSync(caller, 'const { missing, removed } = second')
  const changed = run(candidate)
  expect(changed.code, changed.output).toBe(1)
  expect(changed.output).toContain('5 diagnostics, 2 new')
})

test('nested destructuring follows the source key and array slot across local renames', () => {
  const caller = join(candidate, 'caller.ts')
  writeFileSync(join(candidate, 'api.ts'), 'declare const rows: { left: {}; right: {} }[]')
  writeFileSync(caller, 'const [{ left: { missing: local } }] = rows')
  recordCandidate(['api.ts', 'caller.ts'])

  writeFileSync(caller, 'const [{ left: { missing: renamed } }] = rows')
  const renamed = run(candidate)
  expect(renamed.code, renamed.output).toBe(0)
  expect(renamed.output).toContain('4 diagnostics, 0 new')

  for (const pattern of ['[{ right: { missing: local } }]', '[, { left: { missing: local } }]']) {
    writeFileSync(caller, `const ${pattern} = rows`)
    const moved = run(candidate)
    expect(moved.code, moved.output).toBe(1)
    expect(moved.output).toContain('4 diagnostics, 1 new')
    expect(moved.output).toContain('TS2339')
  }
})

test('changing an adjacent JSX child does not move an error within a render expression', () => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'preserve' }, include: ['*.ts', '*.tsx'],
  }))
  const render = (value: string) =>
    `function Screen() { return <>{"external" === "internal" && "private"}{"${value}"}</> }`
  writeFileSync(join(candidate, 'panel.tsx'), render('before'))
  recordCandidate(['panel.tsx'])
  writeFileSync(join(candidate, 'panel.tsx'), render('after'))
  const edited = run(candidate)
  expect(edited.code, edited.output).toBe(0)
  writeFileSync(join(candidate, 'panel.tsx'), render('after').replace('"internal"', '"renamed"'))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('TS2367') })
})

test('tracks transitively included source even when the root file list is unchanged', () => {
  mkdirSync(join(candidate, 'ignored'))
  writeFileSync(join(candidate, 'ignored/detail.ts'), 'export const item: string = 1')
  writeFileSync(join(candidate, 'caller.ts'), "import './ignored/detail'\n" + error)
  const imported = run(candidate)
  expect(imported.code).toBe(1)
  expect(imported.output).toContain('inputs: 3 -> 3')
  expect(imported.output).toContain('added 1 ["ignored/detail.ts"]')
  expect(imported.output).toContain('ignored/detail.ts(1,14): error TS2322')
  recordCandidate(['caller.ts', 'ignored/detail.ts'])
  writeFileSync(join(candidate, 'caller.ts'), error)
  const removed = run(candidate)
  expect(removed.code, removed.output).toBe(0)
  expect(removed.output).toContain('removed 1 ["ignored/detail.ts"]')
})

function recordCandidate(files: string[]) {
  rmSync(join(candidate, 'baseline.json'))
  git(candidate, 'add', 'tsconfig.json', ...files)
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture inputs')
  const result = run(candidate, '--write-baseline')
  expect(result.code, result.output).toBe(0)
}

test('rejects mismatched dependency contents and accepts an additional imported package', () => {
  const declaration = join(candidate, 'node_modules/contract/index.d.ts')
  mkdirSync(join(candidate, 'node_modules/contract'), { recursive: true })
  writeFileSync(join(candidate, '.gitignore'), 'node_modules/\n')
  writeFileSync(declaration, 'export type Name = string')
  writeFileSync(join(candidate, 'caller.ts'), "import 'contract'\n" + error)
  const added = run(candidate)
  expect(added.code, added.output).toBe(0)
  expect(added.output).toContain('node_modules/contract/index.d.ts')
  recordCandidate(['caller.ts', '.gitignore'])
  writeFileSync(declaration, 'export type Name = number')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('dependency mismatch') })
})

function threeWayFixture(
  source = "import { parse } from 'contract'\nparse('text')\nparse('text')\nparse(1)",
  oldTypes = 'export function parse(input: string): void',
  newTypes = 'export function parse(input: number): void',
  legacyCompiler = false,
) {
  const caller = join(candidate, 'caller.ts')
  const baseline = join(candidate, 'baseline.json')
  const previous = join(candidate, 'previous.json')
  const settings = join(candidate, 'tsconfig.json')
  function writeManifest(version: string) {
    const typescript = version === '1.0.0' ? '5.9.3' : typescriptVersion
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({
      name: 'fixture', type: 'module', dependencies: { contract: version },
      devDependencies: legacyCompiler ? { typescript } : undefined,
    }))
    const lock = legacyCompiler
      ? compilerLock({ contract: ['contract@' + version] }, typescript)
      : '{"packages":{"contract":["contract@' + version + '"],}}'
    writeFileSync(join(candidate, 'bun.lock'), lock)
  }
  rmSync(baseline)
  writeFileSync(caller, source)
  writeFileSync(settings, JSON.stringify({ extends: './shared.json', include: ['*.ts'] }))
  writeManifest('1.0.0')
  git(candidate, 'add', 'caller.ts', 'api.ts', 'shared.json', 'tsconfig.json', 'package.json', 'bun.lock')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'old sources')
  const oldDir = mkdtempSync(join(root, 'previous-'))
  const baseDir = mkdtempSync(join(root, 'baseline-'))
  cpSync(candidate, oldDir, { recursive: true })
  cpSync(candidate, baseDir, { recursive: true })
  writeManifest('2.0.0')
  if (legacyCompiler) {
    writePackageVersion(oldDir, 'typescript', '5.9.3')
    writePackageVersion(baseDir, 'typescript', typescriptVersion)
    writePackageVersion(candidate, 'typescript', typescriptVersion)
  }
  writeFileSync(join(writePackageVersion(oldDir, 'contract', '1.0.0'), 'index.d.ts'), oldTypes)
  for (const dir of [baseDir, candidate]) {
    writeFileSync(join(writePackageVersion(dir, 'contract', '2.0.0'), 'index.d.ts'), newTypes)
  }
  const checker = copyCandidateChecker()
  const recordPrevious = (...options: string[]) => runChecker(oldDir, [checker, '--write-previous-install', previous, ...options], 'HEAD')
  const recordBaseline = (...options: string[]) => runChecker(baseDir, [checker, '--write-baseline', baseline, ...options], 'HEAD')
  return {
    checker, caller, oldDir, baseDir, previous, baseline, recordPrevious, recordBaseline,
    recordBoth() {
      for (const record of [recordPrevious, recordBaseline]) {
        const result = record('--compiler-options-from', settings)
        expect(result.code, result.output).toBe(0)
      }
    },
    compare: () => runChecker(candidate, [checker, '--baseline', baseline, '--previous-install', previous], 'HEAD'),
  }
}

test.each(['explicit', 'default', 'legacy'])('both installations use inherited strictNullChecks for unchanged callers (%s)', mode => {
  const shared = join(candidate, 'shared.json')
  const api = join(candidate, 'api.ts')
  const options = { types: [], lib: ['es5'], rootDir: '.' }
  const original = mode === 'legacy'
    ? { baseUrl: '.' }
    : { strict: mode === 'explicit' ? false : undefined, strictNullChecks: false }
  writeFileSync(shared, JSON.stringify({ compilerOptions: { ...options, ...original } }))
  writeFileSync(api, 'declare function value(): string | null')
  const header = "import { parse } from 'contract'\nvalue().trim()\n"
  const { caller, previous, baseline, recordBoth, compare } = threeWayFixture(
    header + 'parse(null)',
    'export function parse(input: string | null): void',
    'export function parse(input: string): void',
    mode === 'legacy',
  )
  const target = mode === 'default' ? {} : { strict: false, strictNullChecks: true }
  writeFileSync(shared, JSON.stringify({ compilerOptions: { ...options, ...target } }))
  recordBoth()
  for (const [file, count] of [[previous, 4], [baseline, 5]] as const) {
    const recorded = JSON.parse(readFileSync(file, 'utf8'))
    expect(recorded.compilerOptions).toEqual({
      types: [], lib: ['lib.es5.d.ts'], rootDir: '.', configFilePath: 'tsconfig.json', noEmit: true, ...target,
    })
    expect(recorded.inputs).toEqual(['api.ts', 'caller.ts', 'literals.ts'])
    expect(recorded.diagnostics).toHaveLength(count)
  }
  const residual = compare()
  expect(residual.code, residual.output).toBe(1)
  expect(residual.output).toContain('5 diagnostics, 0 new')
  expect(residual.output).toContain('Dependency changes: 1 introduced, 0 removed, 1 remaining')
  expect(residual.output).toContain('caller.ts(3,7): error TS2345')
  writeFileSync(caller, header + "parse('ok')")
  expect(compare()).toMatchObject({ code: 0, output: expect.stringContaining('4 diagnostics, 0 new') })
  writeFileSync(api, 'declare function value(): string')
  expect(compare()).toMatchObject({ code: 0, output: expect.stringContaining('3 diagnostics, 0 new') })
  writeFileSync(api, 'declare function value(): string | undefined')
  const regression = compare()
  expect(regression.code, regression.output).toBe(1)
  expect(regression.output).toContain('4 diagnostics, 1 new')
  expect(regression.output).toContain('caller.ts(2,1): error TS2532')
})

test('both historical installations check callback variance and catch variables before comparing sources', () => {
  const shared = join(candidate, 'shared.json')
  const original = { types: [], lib: ['es5'], rootDir: '.', strict: false, strictNullChecks: true }
  writeFileSync(shared, JSON.stringify({ compilerOptions: original }))
  const source = [
    "import { parse } from 'contract'",
    'const callback: (input: string | number) => void = parse',
    'try { callback(1) } catch (error) { error.message }',
  ].join('\n')
  const { caller, previous, baseline, recordBoth, compare } = threeWayFixture(
    source,
    'export function parse(input: string | number): void',
    'export function parse(input: string): void',
  )
  const checks = {
    strictFunctionTypes: true,
    strictBindCallApply: true,
    strictPropertyInitialization: true,
    strictBuiltinIteratorReturn: true,
    useUnknownInCatchVariables: true,
    noImplicitThis: true,
    alwaysStrict: true,
  }
  writeFileSync(shared, JSON.stringify({ compilerOptions: { ...original, ...checks } }))
  recordBoth()
  for (const [file, count] of [[previous, 4], [baseline, 5]] as const) {
    const recorded = JSON.parse(readFileSync(file, 'utf8'))
    expect(recorded.compilerOptions).toMatchObject({ ...checks, strict: false, strictNullChecks: true })
    expect(recorded.inputs).toEqual(['api.ts', 'caller.ts', 'literals.ts'])
    expect(recorded.diagnostics).toHaveLength(count)
  }
  const result = compare()
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain('Dependency changes: 1 introduced, 0 removed, 1 remaining')
  expect(result.output).toContain('caller.ts(2,7): error TS2322')
  writeFileSync(caller, "import { parse } from 'contract'\nparse('fixed')")
  expect(compare()).toMatchObject({ code: 0, output: expect.stringContaining('3 diagnostics, 0 new') })
})

test('three-way comparison exposes residual dependency errors without cancelling source regressions', () => {
  const { recordBoth, checker, caller, baseline, compare } = threeWayFixture()
  recordBoth()
  const ordinary = runChecker(candidate, [checker, '--baseline', baseline], 'HEAD')
  expect(ordinary.code, ordinary.output).toBe(0)
  expect(ordinary.output).toContain('5 diagnostics, 0 new')
  expect(ordinary.output).toContain('Dependency-only diagnostics are unverified. Use --previous-install')
  const residual = compare()
  expect(residual.code, residual.output).toBe(1)
  expect(residual.output).toContain('5 diagnostics, 0 new')
  expect(residual.output).not.toContain('Dependency-only diagnostics are unverified')
  expect(residual.output).toContain('Dependency changes: 2 introduced, 1 removed, 2 remaining, 0 ambiguous')
  expect(residual.output).toContain('caller.ts(2,7): error TS2345')
  expect(residual.output).toContain('caller.ts(3,7): error TS2345')

  const header = "import { parse } from 'contract'\n"
  writeFileSync(caller, header + "parse(0)\nparse('text')\nparse('new')")
  const both = compare()
  expect(both.code, both.output).toBe(1)
  expect(both.output).toContain('5 diagnostics, 1 new')
  expect(both.output).toContain('2 introduced, 1 removed, 1 remaining')
  expect(both.output).toContain('caller.ts(4,7): error TS2345')
  writeFileSync(caller, header + "parse('new')")
  const sourceOnly = compare()
  expect(sourceOnly.code, sourceOnly.output).toBe(1)
  expect(sourceOnly.output).toContain('4 diagnostics, 1 new')
  expect(sourceOnly.output).toContain('2 introduced, 1 removed, 0 remaining')
  writeFileSync(caller, header + 'parse(0)')
  const fixed = compare()
  expect(fixed.code, fixed.output).toBe(0)
  expect(fixed.output).toContain('2 introduced, 1 removed, 0 remaining')
  writeFileSync(join(candidate, 'node_modules/contract/index.d.ts'), 'export function parse(input: boolean): void')
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('dependency mismatch') })
})

test('three-way mixed repeated errors count the minimum surviving errors and flag files leaving the project', () => {
  const source = (names: string[]) => [
    "import { old, changed } from 'contract'",
    ...names.map(name => '{ const parse = ' + name + "; parse('text') }"),
  ].join('\n')
  const names = ['changed', 'old', 'changed']
  const { recordBoth, caller, compare } = threeWayFixture(
    source(names),
    'export function old(x: number): void; export function changed(x: string): void',
    'export function old(x: number): void; export function changed(x: number): void',
  )
  recordBoth()
  for (const [count, message, code] of [
    [3, '2 remaining, 0 ambiguous', 1],
    [2, '1 remaining, 1 ambiguous', 1],
    [1, '0 remaining, 1 ambiguous', 0],
  ] as const) {
    writeFileSync(caller, '// unrelated edit\n' + source(names.slice(0, count)))
    const result = compare()
    expect(result.output).toContain('Dependency changes: 2 introduced, 0 removed, ' + message)
    expect(result.output).toContain('mixed origins')
    expect(result.output.match(/error TS2345/g)).toHaveLength(count)
    expect(result.code, result.output).toBe(code)
  }
  writeConfig(candidate, 'api.ts')
  const narrowed = compare()
  expect(narrowed.code, narrowed.output).toBe(1)
  expect(narrowed.output).toContain('2 dependency diagnostics unverified')
  expect(narrowed.output).toContain('caller.ts')
  writeConfig(candidate)
  rmSync(caller)
  const dropped = compare()
  expect(dropped.code, dropped.output).toBe(0)
  expect(dropped.output).toContain('2 dependency diagnostics left the checked files')
  expect(dropped.output).toContain('caller.ts')
})

test('three-way baselines require a clean revision and distinct installations', () => {
  const { checker, oldDir, previous, baseline, recordBoth, recordPrevious, compare } = threeWayFixture()
  expect(runChecker(oldDir, [checker, '--write-previous-install', previous], 'HEAD^'))
    .toMatchObject({ code: 1, output: expect.stringContaining('PR_BASE_REF') })
  writeFileSync(join(oldDir, 'untracked.ts'), 'consume(0)')
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('clean') })
  rmSync(join(oldDir, 'untracked.ts'))
  recordBoth()
  const original = readFileSync(previous, 'utf8')
  expect(recordPrevious().code).toBe(1)
  expect(readFileSync(previous, 'utf8')).toBe(original)
  expect(runChecker(candidate, [checker, '--baseline', previous]))
    .toMatchObject({ code: 1, output: expect.stringContaining('--write-baseline') })
  expect(runChecker(candidate, [checker, '--baseline', baseline, '--previous-install', baseline]))
    .toMatchObject({ code: 1, output: expect.stringContaining('--write-previous-install') })
  const current = JSON.parse(readFileSync(baseline, 'utf8'))
  writeFileSync(previous, JSON.stringify({ ...current, installation: 'previous' }))
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('distinct historical') })
})

test('three-way baselines bind the source, checker, runtime, compiler and installation inputs', () => {
  const { oldDir, previous, recordBoth, compare } = threeWayFixture()
  recordBoth()
  const data = JSON.parse(readFileSync(previous, 'utf8'))
  for (const [field, invalid, message] of [
    ['sourceCommit', git(oldDir, 'rev-parse', 'HEAD^'), 'source commit'],
    ['checker', '0'.repeat(64), 'comparison script'],
    ['runtime', 'unknown', 'runtime'],
    ['compiler', '0'.repeat(64), 'native compiler mismatch'],
    ['project', {}, 'project mismatch'],
    ['compilerOptions', {}, 'compiler options mismatch'],
    ['installInputs', {}, 'candidate install inputs'],
    ['sourceInstallInputs', {}, 'manifests'],
  ] as const) {
    writeFileSync(previous, JSON.stringify({ ...data, [field]: invalid }))
    expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining(message) })
  }
})

test('three-way baselines validate source scope, dependencies and diagnostic fingerprints', () => {
  const { previous, recordBoth, compare } = threeWayFixture()
  recordBoth()
  const data = JSON.parse(readFileSync(previous, 'utf8'))
  for (const [field, invalid, message] of [
    ['inputs', ['api.ts'], 'baseline sources'],
    ['sources', ['api.ts'], 'baseline sources'],
    ['scope', { ...data.scope, include: [] }, 'baseline sources'],
    ['dependencies', { 'node_modules/pkg/index.d.ts': 'invalid' }, 'dependency digest'],
    ['resolutions', { invalid: 'missing' }, 'dependency resolution'],
    ['diagnostics', [{ ...data.diagnostics[0], file: '../outside.ts' }], 'diagnostic fingerprint'],
  ] as const) {
    writeFileSync(previous, JSON.stringify({ ...data, [field]: invalid }))
    expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining(message) })
  }
})

test('three-way installation checks bind each checkout to the right frozen packages and compiler', () => {
  const { oldDir, baseDir, previous, baseline, recordPrevious, recordBaseline, compare } = threeWayFixture()
  const packages = { contract: ['contract@2.0.0'] }
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({
    name: 'fixture', type: 'module', dependencies: { contract: '2.0.0' }, devDependencies: { typescript: typescriptVersion },
  }))
  for (const lock of [compilerLock(packages, '7.0.2'), compilerLock(packages, typescriptVersion, '7.0.2')]) {
    writeFileSync(join(candidate, 'bun.lock'), lock)
    expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('candidate TypeScript') })
  }
  writeFileSync(join(candidate, 'bun.lock'), compilerLock(packages))
  for (const dir of [baseDir, candidate]) writePackageVersion(dir, 'typescript', typescriptVersion)
  rmSync(join(oldDir, 'node_modules/contract/package.json'))
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('historical dependency') })
  writePackageVersion(oldDir, 'contract', '2.0.0')
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('historical dependency contract@1.0.0') })
  expect(existsSync(previous)).toBe(false)
  writePackageVersion(oldDir, 'contract', '1.0.0')
  const old = recordPrevious()
  expect(old.code, old.output).toBe(0)
  writePackageVersion(baseDir, 'contract', '1.0.0')
  expect(recordBaseline()).toMatchObject({ code: 1, output: expect.stringContaining('candidate dependency contract@2.0.0') })
  expect(existsSync(baseline)).toBe(false)
  writePackageVersion(baseDir, 'contract', '2.0.0')
  const recorded = recordBaseline()
  expect(recorded.code, recorded.output).toBe(0)
  const digest = JSON.parse(readFileSync(previous, 'utf8')).compiler
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  expect(JSON.parse(readFileSync(baseline, 'utf8')).compiler).toBe(digest)
  writePackageVersion(candidate, 'typescript', '7.0.2')
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('candidate dependency typescript@' + typescriptVersion) })
})

test('three-way historical validation requires a lock for resolved imports and checks unused direct packages', () => {
  const { oldDir, previous, recordPrevious } = threeWayFixture()
  const manifest = join(oldDir, 'package.json')
  const lock = join(oldDir, 'bun.lock')
  const commit = () => git(oldDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'change lock')
  writeFileSync(manifest, JSON.stringify({ name: 'fixture', type: 'module' }))
  rmSync(lock)
  commit()
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('dependency lock') })
  writeFileSync(lock, '{"packages":{}}')
  git(oldDir, 'add', 'bun.lock')
  commit()
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('contract in bun.lock') })
  writeFileSync(lock, '{"packages":{"contract":{"version":"1.0.0"}}}')
  commit()
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('contract in bun.lock') })

  const tarball = 'https://example.invalid/archive.tgz'
  writeFileSync(manifest, JSON.stringify({ name: 'fixture', type: 'module', dependencies: { archive: tarball } }))
  writeFileSync(lock, JSON.stringify({ packages: { contract: ['contract@1.0.0'], archive: ['archive@' + tarball] } }))
  commit()
  const archive = writePackageVersion(oldDir, 'archive', '1.0.0')
  writeFileSync(join(archive, 'package.json'), JSON.stringify({ name: 'wrong', version: '1.0.0' }))
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('archive') })
  expect(existsSync(previous)).toBe(false)
  writePackageVersion(oldDir, 'archive', '1.0.0')
  const verified = recordPrevious()
  expect(verified.code, verified.output).toBe(0)
})

test('three-way historical validation checks participating subprojects and skips unrelated installations', () => {
  const { oldDir, recordPrevious } = threeWayFixture()
  for (const name of ['harness', 'site']) {
    const project = join(oldDir, name)
    mkdirSync(project)
    writeFileSync(join(project, 'package.json'), JSON.stringify({ devDependencies: { helper: '1.0.0' } }))
    writeFileSync(join(project, 'package-lock.json'), '{"packages":{"node_modules/helper":{"version":"1.0.0"}}}')
  }
  writeFileSync(join(oldDir, 'harness/preview.ts'), "import 'helper'")
  writeFileSync(join(oldDir, 'caller.ts'), "import './harness/preview'")
  git(oldDir, 'add', 'caller.ts', 'harness', 'site')
  git(oldDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'import subproject')
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('helper in harness/package-lock.json') })
  const pkg = writePackageVersion(join(oldDir, 'harness'), 'helper', '1.0.0')
  writeFileSync(join(pkg, 'index.d.ts'), 'export type Result = string')
  const installed = recordPrevious()
  expect(installed.code, installed.output).toBe(0)
})

test('three-way npm links must resolve to their locked local package', () => {
  const { oldDir, recordPrevious } = threeWayFixture()
  const project = join(oldDir, 'harness')
  const bundle = join(project, 'bundles/helper')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'helper', version: '1.0.0' }))
  writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { helper: 'file:./bundles/helper' } }))
  writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ packages: {
    'node_modules/helper': { link: true, resolved: 'bundles/helper' },
    'bundles/helper': { name: 'helper', version: '1.0.0' },
  } }))
  writeFileSync(join(project, 'preview.ts'), 'export const preview = true')
  writeFileSync(join(oldDir, 'caller.ts'), "import './harness/preview'")
  git(oldDir, 'add', 'caller.ts', 'harness')
  git(oldDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'local package')
  const linked = writePackageVersion(project, 'helper', '1.0.0')
  expect(recordPrevious()).toMatchObject({ code: 1, output: expect.stringContaining('helper in harness/package-lock.json') })
  rmSync(linked, { recursive: true })
  symlinkSync(bundle, linked, 'junction')
  const installed = recordPrevious()
  expect(installed.code, installed.output).toBe(0)
})

test('three-way candidate-only imports must agree with the participating subproject lock', () => {
  const { recordBoth, caller, compare } = threeWayFixture()
  const project = join(candidate, 'harness')
  mkdirSync(project)
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'harness' }))
  writeFileSync(join(project, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, packages: { 'node_modules/helper': { version: '2.0.0' } },
  }))
  recordBoth()
  writeFileSync(caller, "import './harness/handler'")
  writeFileSync(join(project, 'handler.ts'), "import { parse } from 'helper'\nparse('text')")
  const pkg = writePackageVersion(project, 'helper', '1.0.0')
  writeFileSync(join(pkg, 'index.d.ts'), 'export function parse(input: string): void')
  expect(compare()).toMatchObject({ code: 1, output: expect.stringContaining('helper@2.0.0 in harness/package-lock.json') })
  writePackageVersion(project, 'helper', '2.0.0')
  writeFileSync(join(pkg, 'index.d.ts'), 'export function parse(input: number): void')
  const pinned = compare()
  expect(pinned.code, pinned.output).toBe(1)
  expect(pinned.output).toContain('harness/handler.ts(2,7): error TS2345')
  expect(pinned.output).toContain('4 diagnostics, 1 new')
})

test('three-way flags reject missing paths, incompatible operations and extra arguments', () => {
  for (const args of [
    ['--baseline', 'baseline.json', '--previous-install'],
    ['--baseline', 'baseline.json', '--compiler-options-from', 'tsconfig.json'],
    ['--write-baseline', 'candidate.json', '--previous-install', 'previous.json'],
    ['--write-previous-install', 'previous.json', '--previous-install', 'other.json'],
    ['--baseline', 'baseline.json', '--previous-install', 'previous.json', '--extra'],
  ]) {
    const result = runChecker(candidate, [join(import.meta.dir, 'type-diagnostics.ts'), ...args])
    expect(result.code, result.output).toBe(1)
    expect(result.output).toContain('Usage: bun run check:types')
  }
})

test('an unchanged import must not silently resolve to a nearer installation', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), 'export function parse(x: number): void')
  mkdirSync(join(candidate, 'harness'))
  writeFileSync(join(candidate, 'harness/handler.ts'), "import { parse } from 'contract'\nparse('invalid')")
  writeFileSync(join(candidate, 'caller.ts'), "import './harness/handler'")
  recordCandidate(['caller.ts', 'harness/handler.ts'])
  const nearer = join(candidate, 'harness/node_modules/contract')
  mkdirSync(nearer, { recursive: true })
  writeFileSync(join(nearer, 'index.d.ts'), 'export function parse(x: string): void')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('harness/node_modules/contract')
})

test('a re-export can change resolution while the set of installed declarations stays identical', () => {
  function install(directory: string, version: string, parameter: string) {
    const pkg = join(candidate, directory, 'node_modules/contract')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'contract', version }))
    writeFileSync(join(pkg, 'index.d.ts'), `export function parse(input: ${parameter}): void`)
    return pkg
  }
  install('.', '1.0.0', 'number')
  const alternative = install('other', '2.0.0', 'string')
  mkdirSync(join(candidate, 'harness/node_modules'), { recursive: true })
  writeFileSync(join(candidate, 'other/peer.ts'), "import { parse } from 'contract'\nparse('ok')")
  writeFileSync(join(candidate, 'harness/bridge.ts'), "export { parse } from 'contract'")
  writeFileSync(join(candidate, 'caller.ts'), [
    "import { parse } from './harness/bridge'",
    "import { parse as rootParse } from 'contract'",
    "import './other/peer'",
    "parse('invalid')",
    'rootParse(1)',
  ].join('\n'))
  recordCandidate(['caller.ts', 'harness/bridge.ts', 'other/peer.ts'])
  symlinkSync(alternative, join(candidate, 'harness/node_modules/contract'), 'junction')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('harness/bridge.ts')
  expect(drift.output).toContain('other/node_modules/contract')
})

test('an unresolved import cannot be fixed by a different dependency installation', () => {
  writeFileSync(join(candidate, 'caller.ts'), "import { parse } from 'contract'\nparse('text')")
  recordCandidate(['caller.ts'])
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), 'export function parse(input: string): void')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('dependency resolution changed') })
})

test('a type reference cannot silently switch to nearer declarations', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), 'declare function parse(input: number): void')
  mkdirSync(join(candidate, 'harness'))
  writeFileSync(join(candidate, 'harness/bridge.ts'), '/// <reference types="contract" />\nparse("text")')
  writeFileSync(join(candidate, 'caller.ts'), "import './harness/bridge'")
  recordCandidate(['caller.ts', 'harness/bridge.ts'])
  const nearer = join(candidate, 'harness/node_modules/contract')
  mkdirSync(nearer, { recursive: true })
  writeFileSync(join(nearer, 'index.d.ts'), 'declare function parse(input: string): void')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('harness/node_modules/contract')
})

test.each(['package', 'source'])('tracks relative imports into installed dependencies from %s when the old declaration remains on disk', from => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(join(pkg, 'impl'), { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), "export { parse } from './impl'")
  writeFileSync(join(pkg, 'impl/index.d.ts'), 'export function parse(input: number): void')
  const specifier = from === 'package' ? 'contract' : './node_modules/contract/impl'
  writeFileSync(join(candidate, 'caller.ts'), `import { parse } from '${specifier}'\nparse('text')`)
  recordCandidate(['caller.ts'])
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('4 diagnostics, 0 new') })
  writeFileSync(join(pkg, 'impl.d.ts'), 'export function parse(input: string): void')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('node_modules/contract/impl.d.ts')
})

test.each([
  ['react-jsx', 'react-jsx', ''],
  ['react-jsxdev', 'react-jsxdev', ''],
  ['bundler without conditions', 'react-jsx', ''],
  ['pragma', 'react-jsx', '/** @jsxImportSource ui */\n'],
  ['pragma override', 'react-jsx', '/** @jsxRuntime classic */\n/** @jsxRuntime automatic */\n/** @jsxImportSource ui */\n'],
  ['multiline pragma', 'react-jsx', '/**\n * @jsxImportSource other\n * @jsxImportSource ui\n */\n'],
])('tracks implicit JSX runtime resolution for %s', (name, jsx, pragma) => {
  const runtime = jsx === 'react-jsxdev' ? 'jsx-dev-runtime' : 'jsx-runtime'
  function install(directory: string, param: string) {
    const pkg = join(candidate, directory, 'node_modules/ui')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, runtime + '.d.ts'),
      `export namespace JSX { interface IntrinsicElements { demo: { n: ${param} } } }`)
  }
  install('.', 'number')
  mkdirSync(join(candidate, 'nested'))
  const options = {
    jsx, jsxImportSource: pragma ? undefined : 'ui',
    ...(name === 'bundler without conditions' && {
      module: 'ESNext', moduleResolution: 'bundler', resolvePackageJsonImports: false, resolvePackageJsonExports: false,
    }),
  }
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: options, files: ['nested/panel.tsx'],
  }))
  writeFileSync(join(candidate, 'nested/panel.tsx'), pragma + 'export const panel = <demo n="text" />')
  recordCandidate(['nested/panel.tsx'])
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('1 diagnostics, 0 new') })
  install('nested', 'string')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('nested/node_modules/ui/' + runtime)
})

test('changing a local relative import target still reports the source diagnostics', () => {
  mkdirSync(join(candidate, 'logic'))
  writeFileSync(join(candidate, 'logic/index.ts'), 'export function parse(input: number) {}')
  writeFileSync(join(candidate, 'caller.ts'), "import { parse } from './logic'\nparse('text')")
  recordCandidate(['caller.ts', 'logic/index.ts'])
  writeFileSync(join(candidate, 'logic.ts'), 'export function parse(input: string) {}')
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('3 diagnostics, 0 new') })
  writeFileSync(join(candidate, 'logic.ts'), 'export function parse(input: boolean) {}')
  const regression = run(candidate)
  expect(regression.code, regression.output).toBe(1)
  expect(regression.output).toContain('caller.ts(2,7): error TS2345')
  expect(regression.output).toContain('4 diagnostics, 1 new')
})

test('an unresolved relative import into node_modules cannot be fixed by adding a declaration', () => {
  writeFileSync(join(candidate, 'caller.ts'), "import { parse } from './node_modules/contract'\nparse('text')")
  recordCandidate(['caller.ts'])
  mkdirSync(join(candidate, 'node_modules/contract'), { recursive: true })
  writeFileSync(join(candidate, 'node_modules/contract/index.d.ts'), 'export function parse(input: string): void')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('dependency resolution changed') })
})

test('a moved JSX source may use its new directory runtime and still reports new errors', () => {
  for (const [dir, type] of [['.', 'number'], ['nested', 'string']]) {
    const pkg = join(candidate, dir, 'node_modules/ui')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'jsx-runtime.d.ts'),
      'export namespace JSX { interface IntrinsicElements { demo: { n: ' + type + ' } } }')
  }
  mkdirSync(join(candidate, 'old'))
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'ui' }, include: ['*/panel.tsx'],
  }))
  const source = 'export const panel = <demo n="text" />'
  const old = join(candidate, 'old/panel.tsx')
  const moved = join(candidate, 'nested/panel.tsx')
  writeFileSync(old, source)
  recordCandidate(['old/panel.tsx'])
  rmSync(old)
  writeFileSync(moved, source)
  const compared = run(candidate)
  expect(compared.code, compared.output).toBe(0)
  expect(compared.output).toContain('0 diagnostics, 0 new')
  writeFileSync(moved, 'export const panel = <demo n={1} />')
  const regression = run(candidate)
  expect(regression.code, regression.output).toBe(1)
  expect(regression.output).toContain('nested/panel.tsx(1,')
  expect(regression.output).toContain('error TS2322')
})

test('the default JSX runtime cannot appear after a missing import in an unchanged file', () => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'react-jsx' }, files: ['panel.tsx'],
  }))
  writeFileSync(join(candidate, 'panel.tsx'), 'export const panel = <></>')
  recordCandidate(['panel.tsx'])
  mkdirSync(join(candidate, 'node_modules/react'), { recursive: true })
  writeFileSync(join(candidate, 'node_modules/react/jsx-runtime.d.ts'), 'export {}')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('react/jsx-runtime')
})

test('adding JSX or an explicit type import still uses an already installed runtime', () => {
  const pkg = join(candidate, 'node_modules/react')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'jsx-runtime.d.ts'),
    'export namespace JSX { interface IntrinsicElements { demo: { n: number } } }')
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'react-jsx' }, files: ['panel.tsx'],
  }))
  const panel = join(candidate, 'panel.tsx')
  writeFileSync(panel, 'export const panel = null')
  recordCandidate(['panel.tsx'])
  writeFileSync(panel, 'export const panel = <demo n={1} />')
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('0 diagnostics, 0 new') })
  writeFileSync(panel, [
    "import type { JSX } from 'react/jsx-runtime' with { 'resolution-mode': 'require' }",
    'export const panel = <demo n={1} />',
  ].join('\n'))
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('0 diagnostics, 0 new') })
  writeFileSync(panel, 'export const panel = <demo n="text" />')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('error TS2322') })
  recordCandidate(['panel.tsx'])
  writeFileSync(panel, 'export const panel = null')
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('0 diagnostics, 0 new') })
  writeFileSync(panel, '/** @jsxRuntime classic */\nexport const panel = null')
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('0 diagnostics, 0 new') })
})

function installConditionalRuntime() {
  const pkg = join(candidate, 'node_modules/ui')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: 'ui', version: '1.0.0', exports: { './jsx-runtime': { import: './esm.d.mts', require: './cjs.d.cts' } },
  }))
  writeFileSync(join(pkg, 'esm.d.mts'), 'export namespace JSX { interface IntrinsicElements { demo: { n: number } } }')
  writeFileSync(join(pkg, 'cjs.d.cts'), 'export namespace JSX { interface IntrinsicElements { demo: { n: string } } }')
  return pkg
}

test('an explicit require-mode import cannot mask a missing automatic JSX import', () => {
  const pkg = installConditionalRuntime()
  const esm = join(pkg, 'esm.d.mts')
  const declarations = readFileSync(esm)
  rmSync(esm)
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'ui' }, files: ['panel.tsx'],
  }))
  writeFileSync(join(candidate, 'panel.tsx'), [
    "import type { JSX } from 'ui/jsx-runtime' with { 'resolution-mode': 'require' }",
    'export const panel = <></>',
  ].join('\n'))
  recordCandidate(['panel.tsx'])
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('1 diagnostics, 0 new') })
  writeFileSync(esm, declarations)
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('null -> node_modules/ui/esm.d.mts')
})

test('a local package boundary can switch JSX export conditions without changing the installation', () => {
  const pkg = installConditionalRuntime()
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { module: 'NodeNext', jsx: 'react-jsx', jsxImportSource: 'ui' },
    files: ['nested/panel.tsx'],
  }))
  mkdirSync(join(candidate, 'nested'))
  writeFileSync(join(candidate, 'nested/panel.tsx'), 'export const panel = <demo n="text" />')
  recordCandidate(['nested/panel.tsx'])
  expect(run(candidate)).toMatchObject({ code: 0, output: expect.stringContaining('1 diagnostics, 0 new') })
  writeFileSync(join(candidate, 'nested/package.json'), '{"type":"commonjs"}')
  const result = run(candidate)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain('0 diagnostics, 0 new')
  recordCandidate(['nested/package.json'])
  cpSync(pkg, join(candidate, 'nested/node_modules/ui'), { recursive: true })
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('node_modules/ui/cjs.d.cts -> nested/node_modules/ui/cjs.d.cts')
})

test('three-way relative imports allow historical resolution changes and reject candidate installation drift', () => {
  const header = "import { parse } from './node_modules/contract/impl'\n"
  const { caller, oldDir, baseDir, recordBoth, compare } = threeWayFixture(header + "parse('text')")
  for (const dir of [oldDir, baseDir, candidate]) {
    const pkg = join(dir, 'node_modules/contract')
    mkdirSync(join(pkg, 'impl'))
    writeFileSync(join(pkg, 'impl/index.d.ts'), 'export function parse(input: string): void')
    if (dir !== oldDir) writeFileSync(join(pkg, 'impl.d.ts'), 'export function parse(input: number): void')
  }
  recordBoth()
  const residual = compare()
  expect(residual.code, residual.output).toBe(1)
  expect(residual.output).toContain('1 introduced, 0 removed, 1 remaining')
  writeFileSync(caller, header + 'parse(1)')
  expect(compare()).toMatchObject({ code: 0, output: expect.stringContaining('1 introduced, 0 removed, 0 remaining') })
  writeFileSync(join(candidate, 'node_modules/contract/impl.ts'), 'export declare function parse(input: number): void')
  const drift = compare()
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('node_modules/contract/impl.d.ts -> node_modules/contract/impl.ts')
})

test('tracks configured ambient types even without a source reference', () => {
  const modules = join(candidate, 'node_modules')
  mkdirSync(join(modules, 'contract'), { recursive: true })
  writeFileSync(join(modules, 'contract/index.d.ts'), 'declare function parse(input: number): void')
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { types: ['contract'] }, files: ['caller.ts'],
  }))
  writeFileSync(join(candidate, 'caller.ts'), "parse('text')")
  recordCandidate(['caller.ts'])
  mkdirSync(join(modules, '@types/contract'), { recursive: true })
  writeFileSync(join(modules, '@types/contract/index.d.ts'), 'declare function parse(input: string): void')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('node_modules/@types/contract/index.d.ts')
})

test('rejects dependency metadata drift even if the declaration text stays the same', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), 'export type Name = string')
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'contract', type: 'module' }))
  writeFileSync(join(candidate, 'caller.ts'), "import 'contract'\n" + error)
  recordCandidate(['caller.ts'])
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'contract', type: 'commonjs' }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('dependency mismatch') })
})

test('distinguishes ending an import from losing its installed declaration', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  const declaration = join(pkg, 'index.d.ts')
  writeFileSync(declaration, 'export function parse(input: number): number')
  const caller = join(candidate, 'caller.ts')
  const original = "import { parse } from 'contract'\nparse('invalid')"
  writeFileSync(caller, original)
  recordCandidate(['caller.ts'])
  writeFileSync(caller, error.replace('123', '"ok"'))
  const ended = run(candidate)
  expect(ended.code, ended.output).toBe(0)
  writeFileSync(caller, original)
  rmSync(declaration)
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('dependency mismatch') })
})

test('rejects noCheck and alias changes during a compiler migration', () => {
  const settings = join(root, 'next-config')
  mkdirSync(settings)
  writeFileSync(join(settings, 'caller.ts'), error)
  rmSync(join(candidate, 'baseline.json'))
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { types: [], lib: ['es5'], baseUrl: './', paths: { api: ['./old.ts'] } },
    include: ['caller.ts'],
  }))
  writeFileSync(join(candidate, 'caller.ts'), "import { consume } from 'api'; consume(1)")
  writeFileSync(join(candidate, 'old.ts'), 'export declare function consume(x: number): void')
  writeFileSync(join(candidate, 'new.ts'), 'export declare function consume(x: string): void')
  writeLegacyCompiler(candidate)
  git(candidate, 'add', 'package.json', 'bun.lock', 'tsconfig.json', 'caller.ts', 'old.ts', 'new.ts')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'old compiler')
  const path = join(settings, 'tsconfig.json')
  const migrate = () => run(candidate, '--write-baseline', 'HEAD', '--compiler-options-from', path)
  const unchanged = { types: [], lib: ['es5'], strict: false, paths: { api: ['./old.ts'] } }
  writeFileSync(path, JSON.stringify({ compilerOptions: { ...unchanged, noCheck: true } }))
  expect(migrate()).toMatchObject({ code: 1, output: expect.stringContaining('noCheck') })
  writeFileSync(path, JSON.stringify({ compilerOptions: { ...unchanged, paths: { api: ['./new.ts'] } } }))
  expect(migrate()).toMatchObject({ code: 1, output: expect.stringContaining('compiler options mismatch') })
  writeFileSync(join(settings, 'shared.json'), JSON.stringify({ compilerOptions: unchanged }))
  writeFileSync(path, JSON.stringify({ extends: './shared.json' }))
  const valid = migrate()
  expect(valid.code, valid.output).toBe(0)
  expect(valid.output).toContain('recorded 0 diagnostics')
})

test('collects declaration diagnostics only when the project emits declarations', () => {
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    extends: './shared.json', compilerOptions: { declaration: true, isolatedDeclarations: true },
  }))
  recordCandidate([])
  writeFileSync(join(candidate, 'caller.ts'), 'export function value(n: number) { return n + 1 }')
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('TS9013') })
})

test('refuses dependency resolution outside the checkout', () => {
  const modules = mkdtempSync(join(root, 'other-dependencies-'))
  mkdirSync(join(modules, 'contract'))
  writeFileSync(join(modules, 'contract/index.d.ts'), 'export type Name = string')
  symlinkSync(modules, join(candidate, 'node_modules'), 'junction')
  writeFileSync(join(candidate, 'caller.ts'), "import 'contract'\n" + error)
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('outside checkout') })
})

test.skipIf(process.platform === 'win32')('rejects a package manifest symlinked outside the checkout', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), 'export type Name = string')
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ name: 'contract', type: 'module' }))
  symlinkSync(manifest, join(pkg, 'package.json'))
  writeFileSync(join(candidate, 'caller.ts'), "import 'contract'\n" + error)
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('outside checkout') })
})

test('rejects non-local paths in a baseline before checking dropped files', () => {
  const baseline = join(candidate, 'baseline.json')
  const data = JSON.parse(readFileSync(baseline, 'utf8'))
  for (const path of ['../elsewhere.ts', 'C:/elsewhere.ts', '..\\elsewhere.ts']) {
    writeFileSync(baseline, JSON.stringify({ ...data, inputs: [path] }))
    expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('Invalid baseline inputs') })
  }
})

test('rejects ignored source files and invalid compiler options when recording a baseline', () => {
  rmSync(join(candidate, 'baseline.json'))
  git(candidate, 'restore', 'tsconfig.json')
  writeFileSync(join(candidate, '.git/info/exclude'), 'generated.ts\n')
  writeFileSync(join(candidate, 'generated.ts'), 'consume(999)')
  expect(run(candidate, '--write-baseline')).toMatchObject({ code: 1, output: expect.stringContaining('generated.ts') })
  rmSync(join(candidate, 'generated.ts'))
  writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { baseUrl: '.' }, include: ['*.ts'],
  }))
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'old compiler options')
  expect(run(candidate, '--write-baseline')).toMatchObject({ code: 1, output: expect.stringContaining('TS5102') })
})

test('refuses to assign a clean commit to staged, unstaged and untracked source', () => {
  rmSync(join(candidate, 'baseline.json'))
  const caller = join(candidate, 'caller.ts')
  writeFileSync(caller, 'other(123)')
  for (const state of ['unstaged', 'staged', 'untracked']) {
    if (state === 'staged') git(candidate, 'add', 'caller.ts')
    if (state === 'untracked') {
      git(candidate, 'restore', '--source=HEAD', '--staged', '--worktree', 'caller.ts', 'tsconfig.json')
      writeFileSync(join(candidate, 'untracked.ts'), 'other(123)')
    }
    expect(run(candidate, '--write-baseline')).toMatchObject({ code: 1, output: expect.stringContaining('clean') })
  }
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

test('warns when a same-stem file shadows an input without changing include', () => {
  writeConfig(candidate, '*')
  writeFileSync(join(candidate, 'panel.tsx'), 'export const invalid: string = 1')
  recordCandidate(['panel.tsx'])
  writeFileSync(join(candidate, 'panel.ts'), 'export const valid: number = 1')
  const shadowed = run(candidate)
  expect(shadowed.code, shadowed.output).toBe(0)
  expect(shadowed.output).toContain('scope narrowed')
  expect(shadowed.output).toContain('panel.tsx')
  expect(shadowed.output).not.toContain('include changed')
})

test('rejects a baseline from a different comparison script even at the same format and compiler version', () => {
  const baseline = join(candidate, 'baseline.json')
  const data = JSON.parse(readFileSync(baseline, 'utf8'))
  writeFileSync(baseline, JSON.stringify({ ...data, checker: '0'.repeat(64) }))
  const compared = run(candidate)
  expect(compared.code, compared.output).toBe(1)
  expect(compared.output).toContain('comparison script')
  expect(compared.output).toContain('--write-baseline')
})

test('refuses malformed or old baselines and explains how to rebuild', () => {
  const baseline = join(candidate, 'baseline.json')
  const data = JSON.parse(readFileSync(baseline, 'utf8'))
  writeFileSync(baseline, '{}')
  expect(run(candidate).code).not.toBe(0)
  writeFileSync(baseline, JSON.stringify({ ...data, version: 1 }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('--write-baseline') })
  writeFileSync(baseline, JSON.stringify({ ...data, version: 2 }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('--write-baseline') })
  writeFileSync(baseline, JSON.stringify({ ...data, typescript: '6.0.3' }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('--write-baseline') })
  writeFileSync(baseline, JSON.stringify({ ...data, diagnostics: ['broken'] }))
  expect(run(candidate)).toMatchObject({ code: 1, output: expect.stringContaining('Invalid diagnostic fingerprint') })
})
