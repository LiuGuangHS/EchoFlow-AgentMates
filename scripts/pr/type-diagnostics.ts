import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { version } from 'typescript'
import {
  findAncestor, getTokenAtPosition, isArrayBindingPattern, isArrayLiteralExpression, isBinaryExpression,
  isBindingElement, isBindingPattern, isCallExpression, isCaseClause, isClassLikeDeclaration,
  isConditionalExpression, isExportDeclaration, isExpressionStatement, isFunctionLike, isFunctionLikeDeclaration,
  isIfStatement, isImportDeclaration, isImportExpression, isImportSpecifier, isImportTypeNode, isInterfaceDeclaration,
  isJsxAttribute, isJsxExpression, isJsxOpeningLikeElement, isJsxText, isLiteralTypeNode, isNewExpression, isPropertyAccessExpression,
  isParameterDeclaration, isParenthesizedExpression, isPropertyAssignment, isPropertyDeclaration, isPropertySignatureDeclaration,
  isReturnStatement, isSignatureDeclaration, isStatement, isStringLiteralLikeNode,
  isSwitchStatement, isToken, isTypeAliasDeclaration, isTypeNode, isVariableDeclaration,
  type FileReference, type Node, type SourceFile,
} from 'typescript/ast'
import {
  API, flattenDiagnosticMessage, formatDiagnostics, sortAndDeduplicateDiagnostics,
  type Diagnostic, type ParsedCommandLine, type Program,
} from 'typescript/sync'

const root = process.cwd()
const configFileName = resolve('tsconfig.json')
// Both runs use the candidate script. Even small changes to the anchors can
// invalidate fingerprints without changing the baseline's JSON structure.
const checker = hash(readFileSync(new URL(import.meta.url)))

function relativePath(path: string) {
  return relative(root, path).split(sep).join('/') || '.'
}

function configPath(value: string, directory = root) {
  return isAbsolute(value) ? relative(directory, value).split(sep).join('/') || '.' : value
}

function outsideCheckout(path: string) {
  return win32.isAbsolute(path) || path.includes('\\') || path === '..' || path.startsWith('../')
}

function checkedInputPath(file: string, directory = root) {
  const path = configPath(resolve(file), directory)
  if (outsideCheckout(path) || outsideCheckout(configPath(realpathSync.native(file), directory))) {
    throw new Error(`TypeScript input outside checkout: ${path}`)
  }
  return path
}

function git(...args: string[]) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}

function resolveCommit(ref: string) {
  try {
    return git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
  } catch (cause) {
    throw new Error(`Cannot resolve source commit ${ref}`, { cause })
  }
}

function checkSource(commit: string, sources?: string[]) {
  if (resolveCommit('HEAD') !== commit ||
      git('status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude,glob)**/node_modules/**')) {
    throw new Error('Writing a diagnostic baseline requires a clean source checkout')
  }
  if (sources) {
    // Ignored build outputs can still be reached transitively by the compiler.
    const tracked = new Set(git('ls-files', '-z').split('\0'))
    const untracked = sources.find(file => !tracked.has(file))
    if (untracked) throw new Error(`Untracked TypeScript source in baseline: ${untracked}`)
  }
}

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Both invocations use the candidate's checker and frozen installation, even
// when cwd is the historical checkout with a different compiler and lockfile.
function candidateInstallInputs() {
  const directory = resolve(import.meta.dirname, '../..')
  const inputs: Record<string, string> = {}
  if (resolve(directory, 'scripts/pr') !== import.meta.dirname) return inputs
  const fields = [
    'packageManager', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
    'peerDependenciesMeta', 'overrides', 'resolutions', 'trustedDependencies', 'patchedDependencies', 'workspaces',
  ]
  for (const lock of [
    'bun.lock', 'desktop/bun.lock', 'adapters/bun.lock', 'mobile/bun.lock',
    'harness/package-lock.json', 'site/package-lock.json',
  ]) {
    const lockPath = resolve(directory, lock)
    if (existsSync(lockPath)) inputs[checkedInputPath(lockPath, directory)] = hash(readFileSync(lockPath))
    const file = resolve(dirname(lockPath), 'package.json')
    if (!existsSync(file)) continue
    const path = checkedInputPath(file, directory)
    const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(manifest)) throw new Error(`Invalid manifest: ${path}`)
    if (path === 'package.json') {
      for (const deps of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies]) {
        if (isRecord(deps) && 'typescript' in deps && deps.typescript !== version) {
          throw new Error(`Expected candidate TypeScript pinned to the loaded version ${version}, got ${deps.typescript}`)
        }
      }
    }
    // Object order and unrelated package scripts do not affect dependency selection.
    const selected = Object.fromEntries(fields.map(field => [field, manifest[field]]))
    inputs[path] = hash(JSON.stringify(selected, (_key, value: unknown) => {
      if (!isRecord(value)) return value
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    }))
    if (!('patchedDependencies' in manifest)) continue
    if (!isRecord(manifest.patchedDependencies)) throw new Error(`Invalid patchedDependencies in ${path}`)
    for (const patch of Object.values(manifest.patchedDependencies)) {
      if (typeof patch !== 'string') throw new Error(`Invalid patch path in ${path}`)
      const patchPath = resolve(dirname(file), patch)
      inputs[checkedInputPath(patchPath, directory)] = hash(readFileSync(patchPath))
    }
  }
  return inputs
}

// Use the parser's token boundaries so spaces in regexes and template tails survive.
function tokens(file: SourceFile, start: number, end: number) {
  const result: string[] = []
  function visit(node: Node) {
    if (node.end <= start || node.pos >= end) return
    if (!isToken(node)) {
      node.getChildren(file).forEach(visit)
      return
    }
    const from = Math.max(start, isJsxText(node) ? node.pos : node.getStart(file))
    const text = file.text.slice(from, Math.min(end, node.end))
    if (text) result.push(text)
  }
  if (start < end) {
    // Start at the smallest containing subtree. Walking the whole file per
    // span makes repeated errors in a long file quadratic.
    let scope = getTokenAtPosition(file, start)
    while (scope.parent && (scope.pos > start || scope.end < end)) scope = scope.parent
    visit(scope)
  }
  return result
}

// Keep only the part of each ancestor that identifies the affected branch or
// member. For destructuring, follow the selected keys back to their source.
function bindingKey(node: Node): Node | undefined {
  if (isSwitchStatement(node) || isCaseClause(node)) return node.expression
  if (isBindingElement(node)) return node.propertyName ?? node.name
  if (isBindingPattern(node) && isVariableDeclaration(node.parent)) return node.parent.initializer
  if ((isSignatureDeclaration(node) || isClassLikeDeclaration(node) || isVariableDeclaration(node) ||
      isInterfaceDeclaration(node) || isTypeAliasDeclaration(node) || isPropertySignatureDeclaration(node) ||
      isPropertyAssignment(node) || isPropertyDeclaration(node) || isJsxAttribute(node)) &&
      'name' in node && node.name && !isBindingPattern(node.name)) {
    return node.name
  }
}

function guardTokens(file: SourceFile, guard: Node) {
  while (isParenthesizedExpression(guard)) guard = guard.expression
  return tokens(file, guard.getStart(file), guard.end)
}

// Standard listener APIs can also declare their event parameter as a broad string.
const listenerMethods = new Set(['on', 'once', 'addListener', 'addEventListener'])

// After an edit the same expression can occur in multiple branches or members.
function bindingPath(program: Program, file: SourceFile, token: Node) {
  const path: string[][] = []
  for (let node = token; node.parent; node = node.parent) {
    const parent = node.parent
    // Narrowing can move the same property error between otherwise identical
    // branches. Keep the guard and arm, without hashing either branch body.
    if (isIfStatement(parent) && parent.expression !== node) {
      path.push([node === parent.thenStatement ? 'then' : 'else', ...guardTokens(file, parent.expression)])
    } else if (isConditionalExpression(parent) && (node === parent.whenTrue || node === parent.whenFalse)) {
      path.push([node === parent.whenTrue ? '?' : ':', ...guardTokens(file, parent.condition)])
    } else if (isParameterDeclaration(node) && isSignatureDeclaration(parent)) {
      path.push(['parameter', String(parent.parameters.indexOf(node))])
    }
    if (isFunctionLikeDeclaration(node) && (isCallExpression(parent) || isNewExpression(parent))) {
      const position = parent.arguments?.findIndex(arg => arg === node)
      if (position !== undefined && position >= 0) {
        const callee = tokens(file, parent.getStart(file), parent.expression.end)
        path.push(['callback', String(position), ...callee])
        // A preceding literal can select the callback overload. Ordinary labels
        // such as test descriptions have a broad contextual type.
        for (let i = 0; i < position; i++) {
          const arg = parent.arguments?.[i]
          if (!arg || !isStringLiteralLikeNode(arg)) continue
          const eventName = i === 0 && isCallExpression(parent) && listenerMethods.has(callee[callee.length - 1])
          if (eventName || program.getProject().checker.getContextualType(arg)?.isStringLiteralType()) {
            path.push(['callbackKey', String(i), arg.text])
          }
        }
      }
    }
    if (isArrayLiteralExpression(parent) || isArrayBindingPattern(parent)) {
      path.push(['element', String(parent.elements.findIndex(element => element === node))])
    } else if (isJsxOpeningLikeElement(node)) {
      path.push(['jsx', ...tokens(file, node.tagName.getStart(file), node.tagName.end)])
    } else if (isImportDeclaration(node) && isStringLiteralLikeNode(node.moduleSpecifier)) {
      path.push(['import', node.moduleSpecifier.text])
    } else {
      const key = bindingKey(node)
      if (key) path.push([String(node.kind), ...tokens(file, key.getStart(file), key.end)])
    }
  }
  return path
}

function isModuleSpecifier(node: Node) {
  const parent = node.parent
  if (isImportDeclaration(parent) || isExportDeclaration(parent)) return parent.moduleSpecifier === node
  if (isLiteralTypeNode(parent)) return isImportTypeNode(parent.parent) && parent.parent.argument === parent
  return isCallExpression(parent) && isImportExpression(parent.expression) && parent.arguments[0] === node
}

const sourceHashes = new WeakMap<SourceFile, string>()

function fingerprint(program: Program, diagnostic: Diagnostic) {
  const { fileName, pos, end, code } = diagnostic
  const path = fileName && relativePath(fileName)
  const message = flattenDiagnosticMessage(diagnostic, '\n')
    .replaceAll(root, '<root>').replaceAll(root.split(sep).join('/'), '<root>')
  let context: string[][] | undefined
  let source = hash('')
  if (fileName && diagnostic.startPosition) {
    const file = program.getSourceFile(fileName) ?? program.getConfigSourceFile(fileName)
    if (!file) throw new Error(`Missing diagnostic source: ${path}`)
    source = sourceHashes.get(file) ?? hash(path + '\0' + file.text)
    sourceHashes.set(file, source)
    const token = getTokenAtPosition(file, pos)
    // TS2307 identifies the missing module independently of imported names and quote style.
    const missingModule = code === 2307 && isStringLiteralLikeNode(token) && isModuleSpecifier(token)
    // Keep the receiving API and argument position even when the argument
    // is itself a call or a property. Stop before a surrounding test callback.
    const argument = findAncestor(token, node => {
      if (isStatement(node) || isFunctionLike(node)) return 'quit'
      const parent = node.parent
      return node.end >= end && !!parent && (isCallExpression(parent) || isNewExpression(parent)) &&
        !!parent.arguments?.some(arg => arg === node)
    })
    const anchor = missingModule ? token : findAncestor(token, node => isFunctionLike(node) ? 'quit' : node.end >= end && (
      node === argument || isImportSpecifier(node) || isTypeNode(node) || isParameterDeclaration(node) ||
      (node.parent && (isArrayLiteralExpression(node.parent) || isBindingElement(node.parent))) ||
      (isJsxExpression(node) && !isJsxAttribute(node.parent)) || isBinaryExpression(node) ||
      isCallExpression(node) || isNewExpression(node) || isVariableDeclaration(node) ||
      isPropertyAccessExpression(node) || isPropertyAssignment(node) || isJsxAttribute(node) || isImportDeclaration(node) ||
      isExpressionStatement(node) || isReturnStatement(node)
    ))
    const lines = file.getLineStarts()
    const index = diagnostic.startPosition.line
    context = [
      tokens(file, anchor?.getStart(file) ?? lines[index], pos),
      missingModule ? [token.text] : tokens(file, pos, end),
      tokens(file, end, anchor?.end ?? lines[index + 1] ?? file.end),
      ...bindingPath(program, file, token),
    ]
    const call = argument?.parent
    if (call && (isCallExpression(call) || isNewExpression(call))) {
      context.push(tokens(file, call.getStart(file), call.expression.end))
      context.push([String(call.arguments?.findIndex(arg => arg === argument))])
    }
  }
  return {
    source,
    exact: hash(JSON.stringify([path, code, message, pos, end])),
    anchor: hash(JSON.stringify([path, code, message, context])),
  }
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function configScope(config: ParsedCommandLine) {
  const raw = config.raw
  if (!raw || typeof raw !== 'object') throw new Error('Invalid TypeScript configuration')
  function paths(value: unknown) {
    if (!stringList(value)) throw new Error('Invalid TypeScript file patterns')
    return value.map(file => configPath(file))
  }
  return {
    files: paths('files' in raw ? raw.files : []),
    include: paths('include' in raw ? raw.include : 'files' in raw ? [] : ['**/*']),
    exclude: paths('exclude' in raw ? raw.exclude : []),
  }
}

function compilerOptions(config: ParsedCommandLine, directory = root) {
  if (config.options.noCheck) throw new Error('TypeScript diagnostic comparison requires noCheck to be disabled')
  return JSON.parse(JSON.stringify({ ...config.options, noEmit: true }, (_key, value: unknown) =>
    typeof value === 'string' ? configPath(value, directory) : value,
  ))
}

// Only translate options affected by the TS 5 to 7 migration. Copying the
// candidate's paths or file patterns could hide a new resolution failure.
function loadConfig(api: API, optionsFrom?: string) {
  const original = api.parseConfigFile(configFileName)
  if (!optionsFrom) return original
  const targetPath = resolve(optionsFrom)
  const target = api.parseConfigFile(targetPath)
  if (target.errors.length) throw new Error(formatDiagnostics(target.errors, api))
  const options = original.options
  // TS normalizes Windows paths to forward slashes, while process.cwd() uses backslashes.
  if ('baseUrl' in options && typeof options.baseUrl === 'string' &&
      configPath(options.baseUrl) === '.' && !('baseUrl' in target.options)) {
    delete options.baseUrl
  }
  if (options.strict === undefined && target.options.strict === false) options.strict = false
  if (options.allowImportingTsExtensions === undefined && target.options.allowImportingTsExtensions) {
    options.allowImportingTsExtensions = true
  }
  if (options.allowJs && !target.options.allowJs && original.fileNames.some(file => /\.[cm]?jsx?$/.test(file))) {
    throw new Error('Migration would drop project inputs')
  }
  if (!isDeepStrictEqual(compilerOptions(original), compilerOptions(target, dirname(targetPath)))) {
    throw new Error('Diagnostic baseline compiler options mismatch during migration')
  }
  console.log(`Comparing baseline sources with compiler options from ${optionsFrom}`)
  return original
}

// The same two declarations may be loaded on both sides while an unchanged
// re-export starts using a nearer package. Ask the compiler which one it used.
function dependencyResolutions(api: API, config: ParsedCommandLine, program: Program, files: string[]) {
  const resolutions: Record<string, string | null> = {}
  function record(key: string, resolved?: string) {
    const target = resolved ? relativePath(resolved) : null
    // Unresolved bare imports must stay unresolved with the same installation.
    // Local path aliases are source changes, handled by the diagnostics below.
    if (target === null || target.split('/').includes('node_modules')) resolutions[key] = target
  }

  // Explicit ambient packages are resolved from the project, not a source file.
  if (config.options.types?.length) {
    const resolver = api.createModuleResolver(config.options)
    try {
      for (const name of config.options.types) {
        const result = resolver.resolveTypeReferenceDirective(name, configFileName)
        record(JSON.stringify(['tsconfig.json', name, 'types']), result.resolvedTypeReferenceDirective?.resolvedFileName)
      }
    } finally {
      resolver.dispose()
    }
  }
  for (let offset = 0; offset < files.length; offset += 32) {
    const imports: { file: string; name: string; index: number }[] = []
    const references: { file: string; ref: FileReference }[] = []
    for (const file of files.slice(offset, offset + 32)) {
      const source = program.getSourceFile(file)
      if (!source) throw new Error(`Missing TypeScript source: ${file}`)
      const installed = file.split('/').includes('node_modules')
      source.imports.forEach((node, index) => {
        if (isStringLiteralLikeNode(node) && !node.text.startsWith('node:') && (installed || !node.text.startsWith('.'))) {
          imports.push({ file, name: node.text, index })
        }
      })
      for (const ref of source.typeReferenceDirectives) references.push({ file, ref })
    }
    api.clearSourceFileCache()
    if (imports.length) {
      const modes = api.batch(...imports.map(({ file, index }) => program.getModeForResolutionAtIndex.gen(file, index)))
      const results = api.batch(...imports.map(({ file, name }, i) => program.getResolvedModule.gen(file, name, modes[i])))
      imports.forEach(({ file, name }, i) => {
        record(JSON.stringify([file, name, modes[i]]), results[i]?.resolvedFileName)
      })
    }
    if (references.length) {
      const results = api.batch(...references.map(({ file, ref }) =>
        program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective.gen(ref, file),
      ))
      references.forEach(({ file, ref }, i) => {
        record(JSON.stringify([file, ref.fileName, ref.resolutionMode, 'types']), results[i]?.resolvedFileName)
      })
    }
  }
  return resolutions
}

function projectInputs(api: API, config: ParsedCommandLine, program: Program) {
  const sources: string[] = []
  const dependencies: Record<string, string> = {}
  const manifests = new Set<string>()
  const files: string[] = []
  const names = program.getSourceFileNames()
  const metadataByFile = api.batch(...names.map(file => program.getSourceFileMetadata.gen(file)))
  for (const [index, file] of names.entries()) {
    const metadata = metadataByFile[index]
    if (metadata?.isDefaultLibrary) continue
    const path = checkedInputPath(file)
    files.push(path)
    if (!path.split('/').includes('node_modules')) {
      sources.push(path)
    } else {
      dependencies[path] = hash(readFileSync(file))
      if (metadata?.packageJsonDirectory) manifests.add(resolve(metadata.packageJsonDirectory, 'package.json'))
    }
  }
  for (const manifest of manifests) {
    const path = checkedInputPath(manifest)
    if (path.split('/').includes('node_modules')) dependencies[path] = hash(readFileSync(manifest))
  }
  // Resolved JavaScript and duplicate package redirects can be absent from
  // getSourceFileNames even though they took part in module resolution.
  const resolutions = dependencyResolutions(api, config, program, files)
  for (const target of Object.values(resolutions)) {
    if (target) dependencies[target] ??= hash(readFileSync(checkedInputPath(target)))
  }
  return {
    project: {
      name: existsSync('package.json') ? JSON.parse(readFileSync(checkedInputPath('package.json'), 'utf8')).name ?? null : null,
      config: git('rev-parse', '--show-prefix') + 'tsconfig.json',
      references: config.projectReferences?.map(ref => relativePath(ref.path)) ?? [],
    },
    compilerOptions: compilerOptions(config),
    installInputs: candidateInstallInputs(),
    scope: configScope(config),
    inputs: config.fileNames.map(relativePath).sort(),
    sources: sources.sort(),
    dependencies,
    resolutions,
  }
}

function compareFiles(label: string, previous: unknown, current: string[]) {
  if (!stringList(previous) || previous.some(file => outsideCheckout(file) || file !== relativePath(file))) {
    throw new Error(`Invalid baseline ${label}`)
  }
  const before = new Set(previous)
  const after = new Set(current)
  const added = current.filter(file => !before.has(file))
  const removed = previous.filter(file => !after.has(file))
  console.log(`TypeScript ${label}: ${before.size} -> ${after.size}, ` +
    `added ${added.length} ${JSON.stringify(added)}, removed ${removed.length} ${JSON.stringify(removed)}`)
  return removed
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function readBaseline(path: string, expectedCommit: string | undefined, current: ReturnType<typeof projectInputs>) {
  const data = JSON.parse(readFileSync(path, 'utf8'))
  if (data?.version !== 3 || data.typescript !== version || !Array.isArray(data.diagnostics)) {
    throw new Error(`Expected a v3 diagnostic baseline for TypeScript ${version}. Rebuild with --write-baseline <new-file.json>`)
  }
  if (data.checker !== checker) {
    throw new Error('Different comparison script. Rebuild with --write-baseline using the candidate script')
  }
  if (!isDeepStrictEqual(data.installInputs, current.installInputs)) {
    throw new Error('Different candidate install inputs. Refresh frozen dependencies and rebuild with --write-baseline')
  }
  if (typeof data.sourceCommit !== 'string' || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(data.sourceCommit)) {
    throw new Error('Invalid baseline source commit')
  }
  const expected = expectedCommit ?? resolveCommit(data.sourceCommit)
  if (data.sourceCommit !== expected) {
    throw new Error(`Baseline source commit ${data.sourceCommit} does not match PR_BASE_REF ${expected}`)
  }
  if (!isDeepStrictEqual(data.project, current.project)) throw new Error('Diagnostic baseline project mismatch')
  if (!isDeepStrictEqual(data.compilerOptions, current.compilerOptions)) throw new Error('Diagnostic baseline compiler options mismatch')
  const counts = new Map<string, number>()
  const recordedSources = new Set<string>()
  for (const item of data.diagnostics) {
    if (!validHash(item?.source) || !validHash(item.exact) || !validHash(item.anchor)) {
      throw new Error('Invalid diagnostic fingerprint')
    }
    recordedSources.add(item.source)
    for (const key of [item.exact, item.anchor]) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const key of ['files', 'include', 'exclude'] as const) {
    const previous = data.scope?.[key]
    if (!stringList(previous)) throw new Error(`Invalid baseline ${key}`)
    if (!isDeepStrictEqual(previous, current.scope[key])) {
      console.warn(`TypeScript ${key} changed: ${JSON.stringify(previous)} -> ${JSON.stringify(current.scope[key])}`)
    }
  }
  const removed = compareFiles('inputs', data.inputs, current.inputs)
  const sources = new Set(current.sources)
  if (removed.some(file => !sources.has(file) && existsSync(file))) {
    console.warn('TypeScript input scope narrowed: existing files dropped from the project')
  }
  compareFiles('sources', data.sources, current.sources)
  if (!data.dependencies || typeof data.dependencies !== 'object' || Array.isArray(data.dependencies)) {
    throw new Error('Invalid baseline dependencies')
  }
  compareFiles('dependencies', Object.keys(data.dependencies), Object.keys(current.dependencies))
  for (const [file, digest] of Object.entries(data.dependencies)) {
    if (!file.split('/').includes('node_modules') || !validHash(digest)) throw new Error('Invalid dependency digest')
    // An import may have gone away. The same installation must still be present.
    const installed = current.dependencies[file] ?? (existsSync(file) ? hash(readFileSync(checkedInputPath(file))) : undefined)
    if (installed !== digest) throw new Error(`Diagnostic baseline dependency mismatch: ${file}`)
  }
  if (!data.resolutions || typeof data.resolutions !== 'object' || Array.isArray(data.resolutions)) {
    throw new Error('Invalid baseline dependency resolutions')
  }
  for (const [key, target] of Object.entries(data.resolutions)) {
    if (target !== null && (typeof target !== 'string' || !Object.hasOwn(data.dependencies, target))) {
      throw new Error(`Invalid baseline dependency resolution: ${key}`)
    }
    const installed = current.resolutions[key]
    if (installed !== undefined && installed !== target) {
      throw new Error(`TypeScript dependency resolution changed: ${key}: ${target} -> ${installed}`)
    }
  }
  // Each file uses exactly one matching rule. Unchanged callers can acquire
  // an identical error at a different location after a declaration changes.
  return ({ source, exact, anchor }: ReturnType<typeof fingerprint>) => {
    const key = recordedSources.has(source) ? exact : anchor
    const remaining = counts.get(key) ?? 0
    if (!remaining) return false
    counts.set(key, remaining - 1)
    return true
  }
}

function check(api: API) {
  const [option, path, flag, optionsFrom, extra] = process.argv.slice(2)
  const migration = option === '--write-baseline' && flag === '--compiler-options-from' && optionsFrom
  if (!path || extra !== undefined || (flag && !migration) || (option !== '--baseline' && option !== '--write-baseline')) {
    throw new Error('Usage: bun run check:types (--write-baseline <file.json> [--compiler-options-from <tsconfig>] | --baseline <file.json>)')
  }
  const ref = process.env.PR_BASE_REF?.trim()
  const expectedCommit = ref ? resolveCommit(ref) : undefined
  const sourceCommit = option === '--write-baseline' ? resolveCommit('HEAD') : undefined
  if (sourceCommit && expectedCommit && sourceCommit !== expectedCommit) {
    throw new Error(`Baseline HEAD ${sourceCommit} does not match PR_BASE_REF ${expectedCommit}`)
  }
  if (sourceCommit) checkSource(sourceCommit)
  const config = loadConfig(api, optionsFrom)
  if (config.errors.length) throw new Error(formatDiagnostics(config.errors, api))
  config.options.noEmit = true
  const program = api.createProgram(config.fileNames, config.options, { projectReferences: config.projectReferences })
  try {
    const setup = sortAndDeduplicateDiagnostics([
      ...program.getConfigFileParsingDiagnostics(), ...program.getProgramDiagnostics(), ...program.getGlobalDiagnostics(),
    ])
    // Invalid compiler settings or missing global libraries invalidate both sides.
    const invalid = setup.filter(diagnostic => !diagnostic.fileName || diagnostic.fileName.endsWith('.json'))
    if (invalid.length) throw new Error(formatDiagnostics(invalid, api))
    const current = projectInputs(api, config, program)
    const matchesBaseline = option === '--baseline' ? readBaseline(path, expectedCommit, current) : undefined
    const diagnostics = sortAndDeduplicateDiagnostics([
      ...setup, ...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics(),
      ...(config.options.declaration || config.options.composite ? program.getDeclarationDiagnostics() : []),
    ])
    if (matchesBaseline) {
      const added = diagnostics.filter(diagnostic => !matchesBaseline(fingerprint(program, diagnostic)))
      console.log(`TypeScript ${version}: ${diagnostics.length} diagnostics, ${added.length} new`)
      if (added.length) {
        console.error(formatDiagnostics(added, api))
        process.exitCode = 1
      }
    } else if (sourceCommit) {
      const data = {
        version: 3, typescript: version, checker, sourceCommit, ...current,
        diagnostics: diagnostics.map(diagnostic => fingerprint(program, diagnostic)),
      }
      checkSource(sourceCommit, current.sources)
      writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx' })
      console.log(`TypeScript ${version}: recorded ${diagnostics.length} diagnostics in ${path}`)
    }
  } finally {
    program.dispose()
  }
}

const api = new API()
try {
  check(api)
} finally {
  api.close()
}
