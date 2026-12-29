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

function run(dir: string, option = '--baseline', ref = '', ...args: string[]) {
  return runChecker(dir, [join(import.meta.dir, 'type-diagnostics.ts'), option, join(dir, 'baseline.json'), ...args], ref)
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

function copyCandidateChecker() {
  const script = join(candidate, 'scripts/pr/type-diagnostics.ts')
  mkdirSync(join(candidate, 'scripts/pr'), { recursive: true })
  cpSync(join(import.meta.dir, 'type-diagnostics.ts'), script)
  mkdirSync(join(candidate, 'node_modules'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../node_modules/typescript'), join(candidate, 'node_modules/typescript'), 'junction')
  return script
}

function candidateComparison() {
  const checker = copyCandidateChecker()
  const history = mkdtempSync(join(root, 'history-'))
  cpSync(base, history, { recursive: true, filter: path => path !== join(base, 'baseline.json') })
  const baseline = join(candidate, 'migration.json')
  return {
    baseline,
    record: () => runChecker(history, [checker, '--write-baseline', baseline]),
    compare: () => runChecker(candidate, [checker, '--baseline', baseline]),
  }
}

test('candidate install inputs invalidate reuse across checkouts even with unchanged installed declarations', () => {
  const { baseline, record, compare } = candidateComparison()
  const manifest = {
    name: 'fixture', type: 'module', devDependencies: { typescript: typescriptVersion },
    dependencies: { a: '1', b: '2' }, patchedDependencies: { 'a@1': 'patches/a.patch' },
  }
  mkdirSync(join(candidate, 'patches'))
  mkdirSync(join(candidate, 'harness'))
  mkdirSync(join(candidate, 'desktop'))
  writeFileSync(join(candidate, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(candidate, 'bun.lock'), 'original lock')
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

test.skipIf(process.platform === 'win32').each(['same', 'upgraded', 'patched'])('full workflow compares the first parent and cleans up (%s dependencies)', dependencies => {
  const upgrade = dependencies === 'upgraded'
  const workflow = parse(readFileSync(join(import.meta.dir, '../../.github/workflows/nightly-quality.yml'), 'utf8'))
  const steps: { id?: string; run?: string }[] = workflow.jobs['full-deterministic'].steps
  const command = steps.find(step => step.id === 'type-diagnostics')!.run!
  const scratch = mkdtempSync(join(root, 'runner temp '))
  copyCandidateChecker()
  mkdirSync(join(candidate, 'node_modules/fixture-types'), { recursive: true })
  // The same dependency error in both checkouts must keep its fingerprint.
  writeFileSync(join(candidate, 'node_modules/fixture-types/index.d.ts'), 'export type Value = MissingType')
  writeFileSync(join(candidate, 'dependency.ts'), "import 'fixture-types'")
  if (upgrade) {
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: '5.9.3' } }))
    writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], lib: ['es5'], baseUrl: '.' }, include: ['*.ts'] }))
  }
  git(candidate, 'add', 'dependency.ts', 'package.json', 'tsconfig.json')
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'use dependency')
  writeFileSync(join(candidate, 'caller.ts'), 'consume(456)')
  if (upgrade) {
    writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'fixture', devDependencies: { typescript: '7.1.2' } }))
    writeFileSync(join(candidate, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { types: [], lib: ['es5'], strict: false }, include: ['*.ts'],
    }))
  }
  if (dependencies === 'patched') {
    mkdirSync(join(candidate, 'patches'))
    writeFileSync(join(candidate, 'patches/dependency.patch'), 'fixture')
    git(candidate, 'add', 'patches/dependency.patch')
  }
  git(candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'change diagnostic')
  const result = spawnSync('bash', ['-c', command], {
    cwd: candidate, encoding: 'utf8', env: { ...env, RUNNER_TEMP: scratch, GITHUB_WORKSPACE: candidate },
  })
  expect(result.status, result.stderr).toBe(1)
  const report = readFileSync(join(candidate, 'artifacts/type-diagnostics.log'), 'utf8')
  expect(report).toContain(git(candidate, 'rev-parse', 'HEAD^'))
  expect(report).toContain('5 diagnostics, 1 new')
  expect(report).toContain('caller.ts(1,9): error TS2345')
  expect(report.includes('Comparing baseline sources with compiler options')).toBe(upgrade)
  expect(report.includes('Both source revisions use candidate dependencies')).toBe(dependencies === 'patched')
  expect(git(candidate, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  expect(readdirSync(scratch)).toEqual([])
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
  git(candidate, 'add', 'tsconfig.json', 'enabled.js')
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
  ['if and else arms', [
    'function handle(m: { kind: "a"; value: A } | { kind: "b"; value: B }) {',
    '  if (m.kind === "a") { return m.value.toFixed() } else {',
    '    const status = "before"',
    '    return m.value.toFixed()',
    '  }',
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

test('tracks relative re-exports inside installed dependencies when the old declaration remains on disk', () => {
  const pkg = join(candidate, 'node_modules/contract')
  mkdirSync(join(pkg, 'impl'), { recursive: true })
  writeFileSync(join(pkg, 'index.d.ts'), "export { parse } from './impl'")
  writeFileSync(join(pkg, 'impl/index.d.ts'), 'export function parse(input: number): void')
  writeFileSync(join(candidate, 'caller.ts'), "import { parse } from 'contract'\nparse('text')")
  recordCandidate(['caller.ts'])
  writeFileSync(join(pkg, 'impl.d.ts'), 'export function parse(input: string): void')
  const drift = run(candidate)
  expect(drift.code, drift.output).toBe(1)
  expect(drift.output).toContain('dependency resolution changed')
  expect(drift.output).toContain('node_modules/contract/impl.d.ts')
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
  git(candidate, 'add', 'tsconfig.json', 'caller.ts', 'old.ts', 'new.ts')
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
