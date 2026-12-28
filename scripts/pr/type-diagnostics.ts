import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'

const root = process.cwd()
const format: ts.FormatDiagnosticsHost = {
  getCurrentDirectory: () => root,
  getCanonicalFileName: name => name,
  getNewLine: () => '\n',
}

function relativePath(path: string) {
  return relative(root, path).split(sep).join('/') || '.'
}

function configPath(value: string) {
  return isAbsolute(value) ? relativePath(value) : value
}

function revParse(...args: string[]) {
  return execFileSync('git', ['rev-parse', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}

function resolveCommit(ref: string) {
  try {
    return revParse('--verify', '--end-of-options', `${ref}^{commit}`)
  } catch (cause) {
    throw new Error(`Cannot resolve source commit ${ref}`, { cause })
  }
}

// Use the parser's token boundaries so spaces in regexes and template tails survive.
function tokens(file: ts.SourceFile, start: number, end: number) {
  const result: string[] = []
  function visit(node: ts.Node) {
    if (node.end <= start || node.pos >= end) return
    if (!ts.isToken(node)) {
      node.getChildren(file).forEach(visit)
      return
    }
    const from = Math.max(start, ts.isJsxText(node) ? node.pos : node.getStart(file))
    const text = file.text.slice(from, Math.min(end, node.end))
    if (text) result.push(text)
  }
  if (start < end) visit(file)
  return result
}

function fingerprint(diagnostic: ts.Diagnostic) {
  const { file, start, length, code, messageText } = diagnostic
  const path = file && relativePath(file.fileName)
  const message = ts.flattenDiagnosticMessageText(messageText, '\n')
    .replaceAll(root, '<root>').replaceAll(root.split(sep).join('/'), '<root>')
  let context: string[][] | undefined
  if (file && start !== undefined) {
    const index = file.getLineAndCharacterOfPosition(start).line
    const lines = file.getLineStarts()
    const end = start + (length ?? 0)
    context = [
      tokens(file, lines[index], start),
      tokens(file, start, end),
      tokens(file, end, lines[index + 1] ?? file.end),
    ]
  }
  return createHash('sha256').update(JSON.stringify([path, code, message, context])).digest('hex')
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function readBaseline(path: string) {
  const data = JSON.parse(readFileSync(path, 'utf8'))
  if (data?.version !== 2 || data.typescript !== ts.version || !Array.isArray(data.diagnostics)) {
    throw new Error(`Expected a v2 diagnostic baseline for TypeScript ${ts.version}. Rebuild with --write-baseline <new-file.json>`)
  }
  if (typeof data.sourceCommit !== 'string' || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(data.sourceCommit)) {
    throw new Error('Invalid baseline source commit')
  }
  const expected = expectedCommit ?? resolveCommit(data.sourceCommit)
  if (data.sourceCommit !== expected) {
    throw new Error(`Baseline source commit ${data.sourceCommit} does not match PR_BASE_REF ${expected}`)
  }
  if (!isDeepStrictEqual(data.project, project)) throw new Error('Diagnostic baseline project mismatch')
  if (!isDeepStrictEqual(data.compilerOptions, compilerOptions)) throw new Error('Diagnostic baseline compiler options mismatch')
  const counts = new Map<string, number>()
  for (const key of data.diagnostics) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid diagnostic fingerprint')
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const previousInputs: unknown = data.inputs
  if (!stringList(previousInputs)) throw new Error('Invalid baseline inputs')
  for (const key of ['files', 'include', 'exclude'] as const) {
    const previous = data.scope?.[key]
    if (!stringList(previous)) throw new Error(`Invalid baseline ${key}`)
    if (!isDeepStrictEqual(previous, scope[key])) {
      console.warn(`TypeScript ${key} changed: ${JSON.stringify(previous)} -> ${JSON.stringify(scope[key])}`)
    }
  }
  const before = new Set(previousInputs)
  const after = new Set(inputs)
  const added = inputs.filter(file => !before.has(file))
  const removed = previousInputs.filter(file => !after.has(file))
  if (!isDeepStrictEqual(data.scope, scope) && removed.some(file => existsSync(file))) {
    console.warn('TypeScript input scope narrowed: existing files dropped from the project')
  }
  console.log(`TypeScript inputs: ${before.size} -> ${after.size}, ` +
    `added ${added.length} ${JSON.stringify(added)}, removed ${removed.length} ${JSON.stringify(removed)}`)
  return counts
}

const [option, path, extra] = process.argv.slice(2)
if (!path || extra !== undefined || (option !== '--baseline' && option !== '--write-baseline')) {
  throw new Error('Usage: bun run check:types (--write-baseline | --baseline) <file.json>')
}

const config = ts.getParsedCommandLineOfConfigFile('tsconfig.json', { noEmit: true }, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(error) { throw new Error(ts.formatDiagnostic(error, format)) },
})
if (!config || config.errors.length) throw new Error(ts.formatDiagnostics(config?.errors ?? [], format))
const project = {
  name: existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')).name ?? null : null,
  config: revParse('--show-prefix') + 'tsconfig.json',
}
const compilerOptions: unknown = JSON.parse(JSON.stringify(config.options, (_key, value: unknown) =>
  typeof value === 'string' ? configPath(value) : value,
))
const raw: { files?: string[]; include?: string[]; exclude?: string[] } = config.raw
const scope = {
  files: (raw.files ?? []).map(configPath),
  include: (raw.include ?? (raw.files ? [] : ['**/*'])).map(configPath),
  exclude: (raw.exclude ?? []).map(configPath),
}
const inputs = config.fileNames.map(relativePath).sort()
const ref = process.env.PR_BASE_REF?.trim()
const expectedCommit = ref ? resolveCommit(ref) : undefined
const baseline = option === '--baseline' ? readBaseline(path) : undefined
const sourceCommit = baseline ? undefined : resolveCommit('HEAD')
if (sourceCommit && expectedCommit && sourceCommit !== expectedCommit) {
  throw new Error(`Baseline HEAD ${sourceCommit} does not match PR_BASE_REF ${expectedCommit}`)
}
const program = ts.createProgram(config.fileNames, config.options)
const diagnostics = ts.getPreEmitDiagnostics(program)
if (baseline) {
  const added = diagnostics.filter(diagnostic => {
    const key = fingerprint(diagnostic)
    const remaining = baseline.get(key) ?? 0
    if (!remaining) return true
    baseline.set(key, remaining - 1)
    return false
  })
  console.log(`TypeScript ${ts.version}: ${diagnostics.length} diagnostics, ${added.length} new`)
  if (added.length) {
    console.error(ts.formatDiagnostics(added, format))
    process.exitCode = 1
  }
} else {
  const data = {
    version: 2, typescript: ts.version, sourceCommit, project, compilerOptions, scope, inputs,
    diagnostics: diagnostics.map(fingerprint),
  }
  writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx' })
  console.log(`TypeScript ${ts.version}: recorded ${diagnostics.length} diagnostics in ${path}`)
}
