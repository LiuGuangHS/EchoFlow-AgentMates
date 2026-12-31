import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, type ParseError } from 'jsonc-parser'
import { version } from 'typescript'
import {
  findAncestor, getTokenAtPosition, isArrayBindingPattern, isArrayLiteralExpression, isBinaryExpression,
  isBindingElement, isBindingPattern, isCallExpression, isCaseClause, isClassLikeDeclaration,
  isConditionalExpression, isExportDeclaration, isExpressionStatement, isForOfStatement, isFunctionLike,
  isIfStatement, isImportDeclaration, isImportExpression, isImportSpecifier, isImportTypeNode, isInterfaceDeclaration,
  isJsxAttribute, isJsxElement, isJsxExpression, isJsxSelfClosingElement, isJsxText, isLiteralTypeNode,
  isNamedExports, isNamedImports, isNewExpression, isNumericLiteral, isPropertyAccessExpression,
  isLogicalOperator, isParameterDeclaration, isParenthesizedExpression, isPropertyAssignment, isPropertyDeclaration, isPropertySignatureDeclaration,
  isReturnStatement, isSignatureDeclaration, isStatement, isStringLiteral, isStringLiteralLikeNode,
  isSwitchStatement, isToken, isTypeAliasDeclaration, isTypeNode, isVariableDeclaration,
  LanguageVariant, SyntaxKind, type FileReference, type Node, type SourceFile,
} from 'typescript/ast'
import { getLeadingCommentRanges } from 'typescript/ast/scanner'
import {
  API, flattenDiagnosticMessage, formatDiagnostics, JsxEmit, ModuleKind, sortAndDeduplicateDiagnostics,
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

const candidateDirectory = resolve(import.meta.dirname, '../..')
const harnessPatch = 'scripts/patch-gaxios.mjs'
const runtime = [process.version, process.platform, process.arch].join('/')
const nativePackage = '@typescript/typescript-' + process.platform + '-' + process.arch

function lockedPackages(lock: string) {
  const errors: ParseError[] = []
  const content: unknown = parse(readFileSync(lock, 'utf8'), errors, { allowTrailingComma: true })
  if (errors.length || !isRecord(content) || !isRecord(content.packages)) {
    throw new Error(`Invalid dependency lock: ${lock}`)
  }
  return content.packages
}

function checkCompilerLock(packages: Record<string, unknown>) {
  for (const name of ['typescript', nativePackage]) {
    const entry = packages[name]
    if (!Array.isArray(entry) || entry[0] !== `${name}@${version}`) {
      throw new Error(`Expected candidate TypeScript ${name}@${version} in bun.lock`)
    }
  }
}

function nativeCompilerDigest() {
  const requireCompiler = createRequire(import.meta.resolve('typescript/package.json'))
  const manifest = requireCompiler.resolve(nativePackage + '/package.json')
  const native: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
  if (!isRecord(native) || native.name !== nativePackage || native.version !== version) {
    throw new Error(`Expected candidate TypeScript native package ${nativePackage}@${version}`)
  }
  const executable = process.platform === 'win32' ? 'tsc.exe' : 'tsc'
  return hash(readFileSync(resolve(dirname(manifest), 'lib', executable)))
}

// The historical and candidate locks can describe different packages in the same checkout-relative locations.
function checkInstalledPackages(
  lock: string,
  manifest: Record<string, unknown>,
  program: ProjectInputs,
  unchecked: Set<string>,
  previous: boolean,
) {
  const directory = dirname(resolve(root, lock))
  const prefix = directory === root ? '' : relativePath(directory) + '/'
  const installed = new Map<string, string>()
  if (lock === 'harness/package-lock.json' && isRecord(manifest.scripts) &&
      manifest.scripts.postinstall === 'node ' + harnessPatch) {
    // B uses the candidate installation on historical sources. Check both builds
    // without executing lifecycle scripts from the checkout being compared.
    installed.set('node_modules/gaxios', 'gaxios')
    const patched = 'aeea22ce693baa80854776666610ea69010dec13066148998741e9cc5fd509e1'
    for (const format of ['cjs', 'esm']) {
      const file = resolve(directory, 'node_modules/gaxios/build', format, 'src/gaxios.d.ts')
      if (!existsSync(file) || hash(readFileSync(checkedInputPath(file))) !== patched) {
        throw new Error(`Missing Harness declaration patch in ${relativePath(file)}. Run npm --prefix harness ci`)
      }
    }
  }
  for (const path of unchecked) {
    if (!path.startsWith(prefix + 'node_modules/')) continue
    const match = /^.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path.slice(prefix.length))
    if (!match) continue
    installed.set(match[0], match[1])
    unchecked.delete(path)
  }
  if (!installed.size && !program.sources.some(path => path.startsWith(prefix))) return

  const direct = {
    ...(isRecord(manifest.dependencies) ? manifest.dependencies : {}),
    ...(isRecord(manifest.devDependencies) ? manifest.devDependencies : {}),
  }
  for (const name of Object.keys(direct)) installed.set('node_modules/' + name, name)
  if (!installed.size) return
  const kind = previous ? 'historical' : 'candidate'
  const lockPath = resolve(previous ? root : candidateDirectory, lock)
  if (!existsSync(lockPath)) throw new Error(`Missing ${kind} dependency lock: ${lock}`)
  const packages = lockedPackages(lockPath)
  if (!previous && lock === 'bun.lock' && program.compiler) checkCompilerLock(packages)
  const bun = lock.endsWith('bun.lock')
  for (const [path, name] of installed) {
    const entry = packages[bun ? path.replaceAll('node_modules/', '') : path]
    const bunSpec = bun && Array.isArray(entry) ? entry[0] : undefined
    const npm = !bun && isRecord(entry) ? entry : undefined
    const file = resolve(directory, path, 'package.json')
    if ((!npm && typeof bunSpec !== 'string') || !existsSync(file)) {
      throw new Error(`Missing ${kind} dependency: ${name} in ${lock}`)
    }
    const metadata: unknown = JSON.parse(readFileSync(checkedInputPath(file), 'utf8'))
    if (!isRecord(metadata) || metadata.name !== name || typeof metadata.version !== 'string') {
      throw new Error(`Invalid ${kind} dependency ${name} in ${lock}`)
    }
    // npm links the bundled harness package by directory. A copy with the same version is insufficient.
    if (npm?.link === true) {
      if (typeof npm.resolved !== 'string' || outsideCheckout(npm.resolved) ||
          realpathSync.native(dirname(file)) !== realpathSync.native(resolve(directory, npm.resolved))) {
        throw new Error(`Expected ${kind} dependency link ${name} in ${lock}`)
      }
      continue
    }
    // Bun records the xlsx tarball URL in place of a package version.
    const spec = direct[name]
    if (typeof spec === 'string' && spec.startsWith('https://') && bunSpec === `${name}@${spec}`) continue
    const expected = npm ? `${name}@${npm.version}` : bunSpec
    if (`${name}@${metadata.version}` !== expected) {
      throw new Error(`Expected ${kind} dependency ${expected} in ${lock}`)
    }
  }
}

function loadInstallation(directory: string) {
  const inputs: Record<string, string> = {}
  const projects = new Map<string, Record<string, unknown>>()
  let compiler: string | undefined
  if (directory === candidateDirectory && resolve(directory, 'scripts/pr') !== import.meta.dirname) {
    return { inputs, projects, compiler }
  }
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
    const patches = resolve(dirname(lockPath), 'patches')
    if (existsSync(patches)) {
      checkedInputPath(patches, directory)
      for (const name of readdirSync(patches).filter(name => name.endsWith('.patch'))) {
        const patch = resolve(patches, name)
        inputs[checkedInputPath(patch, directory)] = hash(readFileSync(patch))
      }
    }
    const file = resolve(dirname(lockPath), 'package.json')
    if (!existsSync(file)) continue
    const path = checkedInputPath(file, directory)
    const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(manifest)) throw new Error(`Invalid manifest: ${path}`)
    if (directory === candidateDirectory && path === 'package.json') {
      for (const deps of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies]) {
        if (!isRecord(deps) || !('typescript' in deps)) continue
        if (deps.typescript !== version) {
          throw new Error(`Expected candidate TypeScript pinned to the loaded version ${version}, got ${deps.typescript}`)
        }
        compiler = nativeCompilerDigest()
      }
    }
    // Object order and unrelated package scripts do not affect dependency selection.
    const selected = Object.fromEntries(fields.map(field => [field, manifest[field]]))
    if (path === 'harness/package.json') {
      if (isRecord(manifest.scripts)) selected.postinstall = manifest.scripts.postinstall
      const patch = resolve(dirname(file), harnessPatch)
      if (existsSync(patch) || selected.postinstall === 'node ' + harnessPatch) {
        inputs[checkedInputPath(patch, directory)] = hash(readFileSync(patch))
      }
    }
    inputs[path] = hash(JSON.stringify(selected, (_key, value: unknown) => {
      if (!isRecord(value)) return value
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    }))
    if (inputs[lock] || manifest.dependencies || manifest.devDependencies) projects.set(lock, manifest)
    if (!('patchedDependencies' in manifest)) continue
    if (!isRecord(manifest.patchedDependencies)) throw new Error(`Invalid patchedDependencies in ${path}`)
    for (const patch of Object.values(manifest.patchedDependencies)) {
      if (typeof patch !== 'string') throw new Error(`Invalid patch path in ${path}`)
      const patchPath = resolve(dirname(file), patch)
      inputs[checkedInputPath(patchPath, directory)] ??= hash(readFileSync(patchPath))
    }
  }
  return { inputs, projects, compiler }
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
    const tokenStart = isJsxText(node) ? node.pos : node.getStart(file)
    if (isStringLiteral(node) && start <= tokenStart && node.end <= end) {
      result.push(JSON.stringify(node.text))
      return
    }
    const from = Math.max(start, tokenStart)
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
    } else if (isForOfStatement(parent) && node === parent.statement) {
      path.push(['for-of', ...guardTokens(file, parent.expression)])
    } else if (isConditionalExpression(parent) && (node === parent.whenTrue || node === parent.whenFalse)) {
      path.push([node === parent.whenTrue ? '?' : ':', ...guardTokens(file, parent.condition)])
    } else if (isBinaryExpression(parent) && node === parent.right &&
        (isLogicalOperator(parent.operatorToken.kind) || parent.operatorToken.kind === SyntaxKind.QuestionQuestionToken)) {
      path.push([String(parent.operatorToken.kind), ...guardTokens(file, parent.left)])
    } else if (isParameterDeclaration(node) && isSignatureDeclaration(parent)) {
      path.push(['parameter', String(parent.parameters.indexOf(node))])
    }
    if (isCallExpression(parent) || isNewExpression(parent)) {
      const args = parent.arguments ?? []
      const position = args.findIndex(arg => arg === node)
      if (position >= 0) {
        const callee = tokens(file, parent.getStart(file), parent.expression.end)
        path.push(['argument', String(position), ...callee])
        for (const type of parent.typeArguments ?? []) {
          path.push(['typeArgument', ...tokens(file, type.getStart(file), type.end)])
        }
        // A literal on either side can select a generic payload or callback
        // overload. Ordinary labels and test descriptions have broad types.
        for (const [i, arg] of args.entries()) {
          if (i === position || !(isStringLiteralLikeNode(arg) || isNumericLiteral(arg) ||
              arg.kind === SyntaxKind.TrueKeyword || arg.kind === SyntaxKind.FalseKeyword)) continue
          const eventName = i === 0 && isCallExpression(parent) && listenerMethods.has(callee[callee.length - 1])
          if (eventName || program.getProject().checker.getContextualType(arg)?.isLiteralType()) {
            path.push(['argumentKey', String(i), ...tokens(file, arg.getStart(file), arg.end)])
          }
        }
      }
    }
    if (isArrayLiteralExpression(parent) || isArrayBindingPattern(parent)) {
      path.push(['element', String(parent.elements.findIndex(element => element === node))])
    } else if (isJsxElement(node) || isJsxSelfClosingElement(node)) {
      const tag = isJsxElement(node) ? node.openingElement.tagName : node.tagName
      path.push(['jsx', ...tokens(file, tag.getStart(file), tag.end)])
    } else if (isImportDeclaration(node) && isStringLiteralLikeNode(node.moduleSpecifier)) {
      path.push(['import', node.moduleSpecifier.text])
    } else {
      const key = bindingKey(node)
      if (key) path.push([String(node.kind), ...tokens(file, key.getStart(file), key.end)])
    }
  }
  return path
}

// A missing package is a file-level resolution problem. Preserve multiplicity
// and the kind of import when several lazy call sites share one loader.
function moduleKind(node: Node) {
  const parent = node.parent
  if (isImportDeclaration(parent) && parent.moduleSpecifier === node) {
    const clause = parent.importClause
    const bindings = clause?.namedBindings
    if (clause?.phaseModifier === SyntaxKind.TypeKeyword ||
        (!clause?.name && bindings && isNamedImports(bindings) && bindings.elements.length &&
          bindings.elements.every(item => item.isTypeOnly))) return 'type import'
    return 'import'
  }
  if (isExportDeclaration(parent) && parent.moduleSpecifier === node) {
    const bindings = parent.exportClause
    if (parent.isTypeOnly || (bindings && isNamedExports(bindings) && bindings.elements.length &&
        bindings.elements.every(item => item.isTypeOnly))) return 'type export'
    return 'export'
  }
  if (isLiteralTypeNode(parent) && isImportTypeNode(parent.parent) && parent.parent.argument === parent) return 'type query'
  if (isCallExpression(parent) && isImportExpression(parent.expression) && parent.arguments[0] === node) return 'dynamic import'
}

function diagnosticContext(program: Program, file: SourceFile, diagnostic: Diagnostic, line: number) {
  const { code, pos, end } = diagnostic
  const token = getTokenAtPosition(file, pos)
  if (code === 2307 && isStringLiteralLikeNode(token)) {
    const kind = moduleKind(token)
    if (kind) return [[kind, token.text]]
  }
  // Keep the receiving API and argument position even when the argument
  // is itself a call or a property. Stop before a surrounding test callback.
  const argument = findAncestor(token, node => {
    if (isStatement(node) || isFunctionLike(node)) return 'quit'
    const parent = node.parent
    return node.end >= end && !!parent && (isCallExpression(parent) || isNewExpression(parent)) &&
      !!parent.arguments?.some(arg => arg === node)
  })
  const anchor = findAncestor(token, node => isFunctionLike(node) ? 'quit' : node.end >= end && (
    node === argument || isImportSpecifier(node) || isTypeNode(node) || isParameterDeclaration(node) ||
    (node.parent && (isArrayLiteralExpression(node.parent) || isBindingElement(node.parent))) ||
    (isJsxExpression(node) && !isJsxAttribute(node.parent)) || isBinaryExpression(node) ||
    isCallExpression(node) || isNewExpression(node) || isVariableDeclaration(node) ||
    isPropertyAccessExpression(node) || isPropertyAssignment(node) || isJsxAttribute(node) || isImportDeclaration(node) ||
    isExpressionStatement(node) || isReturnStatement(node)
  ))
  const lines = file.getLineStarts()
  return [
    tokens(file, anchor?.getStart(file) ?? lines[line], pos),
    tokens(file, pos, end),
    tokens(file, end, anchor?.end ?? lines[line + 1] ?? file.end),
    ...bindingPath(program, file, token),
  ]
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
    context = diagnosticContext(program, file, diagnostic, diagnostic.startPosition.line)
  }
  return {
    file: path ?? null,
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

function legacyCompiler(installation: ReturnType<typeof loadInstallation>) {
  const deps = installation.projects.get('bun.lock')?.devDependencies
  const pin = isRecord(deps) ? deps.typescript : undefined
  if (typeof pin !== 'string' || !/^[56]\.\d+\.\d+$/.test(pin)) return
  const entry = installation.inputs['bun.lock'] && lockedPackages('bun.lock').typescript
  if (!Array.isArray(entry) || entry[0] !== 'typescript@' + pin) {
    throw new Error(`Expected historical TypeScript ${pin} in bun.lock`)
  }
  return Number(pin[0])
}

// Keep the historical file selection and path mappings. Only translate the
// legacy root configuration and opt into the candidate's stronger checks.
function loadConfig(api: API, installation: ReturnType<typeof loadInstallation>, optionsFrom?: string) {
  const original = api.parseConfigFile(configFileName)
  if (!optionsFrom) return original
  const targetPath = resolve(optionsFrom)
  const target = api.parseConfigFile(targetPath)
  if (target.errors.length) throw new Error(formatDiagnostics(target.errors, api))
  const expected = compilerOptions(target, dirname(targetPath))
  if (isDeepStrictEqual(compilerOptions(original), expected)) return original
  const options = original.options
  const legacy = legacyCompiler(installation)
  // TS normalizes Windows paths to forward slashes, while process.cwd() uses backslashes.
  if (legacy && 'baseUrl' in options && typeof options.baseUrl === 'string' &&
      configPath(options.baseUrl) === '.' && !('baseUrl' in target.options)) {
    delete options.baseUrl
  }
  if (legacy === 5 && options.strict === undefined && target.options.strict === false) options.strict = false
  // TS 6+ defaults to strict. Mirror explicit and inherited checks only when
  // enabled so removing an existing restriction still fails the comparison.
  for (const key of [
    'strictNullChecks',
    'strictFunctionTypes',
    'strictBindCallApply',
    'strictPropertyInitialization',
    'strictBuiltinIteratorReturn',
    'useUnknownInCatchVariables',
    'noImplicitThis',
    'alwaysStrict',
  ] as const) {
    if (target.options[key] ?? target.options.strict ?? true) {
      options[key] = target.options[key]
    }
  }
  if (legacy && options.allowImportingTsExtensions === undefined && target.options.allowImportingTsExtensions) {
    options.allowImportingTsExtensions = true
  }
  if (options.allowJs && !target.options.allowJs && original.fileNames.some(file => /\.[cm]?jsx?$/.test(file))) {
    throw new Error('Migration would drop project inputs')
  }
  if (!isDeepStrictEqual(compilerOptions(original), expected)) {
    throw new Error('Diagnostic baseline compiler options mismatch during migration')
  }
  console.log(`Comparing baseline sources with compiler options from ${optionsFrom}`)
  return original
}

// TS 7 omits the automatic JSX import from SourceFile.imports. Consult the
// program's own resolution cache so package exports and redirects still apply.
function jsxRuntimeImport(source: SourceFile, options: ParsedCommandLine['options']) {
  if (source.languageVariant !== LanguageVariant.JSX) return
  let moduleName = options.jsxImportSource
  let runtime: string | undefined
  for (const { pos, end, kind } of getLeadingCommentRanges(source.text, 0) ?? []) {
    if (kind !== SyntaxKind.MultiLineCommentTrivia) continue
    const comment = source.text.slice(pos, end)
    for (const [, directive, value] of comment.matchAll(/@jsx(Runtime|ImportSource)\s+([^\s*]+)/gi)) {
      if (directive.toLowerCase() === 'runtime') runtime = value
      else moduleName = value
    }
  }
  const automatic = options.jsx === JsxEmit.ReactJSX || options.jsx === JsxEmit.ReactJSXDev
  if (runtime === 'classic' || (!automatic && !moduleName && runtime !== 'automatic')) return
  const suffix = options.jsx === JsxEmit.ReactJSXDev ? 'jsx-dev-runtime' : 'jsx-runtime'
  return (moduleName ?? 'react') + '/' + suffix
}

// The same two declarations may be loaded on both sides while an unchanged
// re-export starts using a nearer package. Ask the compiler which one it used.
function dependencyResolutions(api: API, config: ParsedCommandLine, program: Program, files: string[]) {
  const resolutions: Record<string, string | null> = {}
  function record(key: string, resolved?: string) {
    const target = resolved ? relativePath(resolved) : null
    // An unresolved request must not start resolving to an installed package.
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
  const moduleKind = config.options.module
  const usesNodeModuleFormat = moduleKind !== undefined && moduleKind >= ModuleKind.Node16 && moduleKind <= ModuleKind.NodeNext
  for (let offset = 0; offset < files.length; offset += 32) {
    const imports: { file: string; name: string; index: number }[] = []
    const runtimes: { file: string; name: string; mode: ModuleKind }[] = []
    const references: { file: string; ref: FileReference }[] = []
    for (const file of files.slice(offset, offset + 32)) {
      const source = program.getSourceFile(file)
      if (!source) throw new Error(`Missing TypeScript source: ${file}`)
      source.imports.forEach((node, index) => {
        if (isStringLiteralLikeNode(node) && !node.text.startsWith('node:')) {
          imports.push({ file, name: node.text, index })
        }
      })
      const runtime = jsxRuntimeImport(source, config.options)
      if (runtime) {
        // An explicit import can populate the other condition in the same cache.
        // Only the emitted JSX import's mode identifies this request.
        const metadata = program.getSourceFileMetadata(file)
        const format = usesNodeModuleFormat || metadata?.packageJsonType || /\.[cm]js$/.test(file)
          ? metadata?.impliedNodeFormat : moduleKind
        const mode = format === ModuleKind.CommonJS ? ModuleKind.CommonJS : ModuleKind.ESNext
        runtimes.push({ file, name: runtime, mode })
        // Bundler resolution can also cache the request without export conditions.
        if (!usesNodeModuleFormat) runtimes.push({ file, name: runtime, mode: ModuleKind.None })
      }
      for (const ref of source.typeReferenceDirectives) references.push({ file, ref })
    }
    api.clearSourceFileCache()
    if (runtimes.length) {
      const results = api.batch(...runtimes.map(({ file, name, mode }) => program.getResolvedModule.gen(file, name, mode)))
      runtimes.forEach(({ file, name, mode }, i) => {
        record(JSON.stringify([file, name, mode, 'jsx']), results[i]?.resolvedFileName)
      })
    }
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

function projectInputs(api: API, config: ParsedCommandLine, program: Program, candidateInstall: ReturnType<typeof loadInstallation>) {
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
    installInputs: candidateInstall.inputs,
    compiler: candidateInstall.compiler,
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

type Fingerprint = ReturnType<typeof fingerprint>
type ProjectInputs = ReturnType<typeof projectInputs>
type Baseline = ProjectInputs & {
  version: number
  typescript: string
  runtime: string
  installation: 'previous' | 'candidate'
  checker: string
  sourceCommit: string
  sourceInstallInputs: Record<string, string>
  diagnostics: Fingerprint[]
}

function readBaseline(path: string, expectedCommit: string | undefined, current: ProjectInputs, installation: Baseline['installation']) {
  const data: Baseline = JSON.parse(readFileSync(path, 'utf8'))
  if (data?.version !== 3 || data.typescript !== version || !Array.isArray(data.diagnostics)) {
    throw new Error(`Expected a v3 diagnostic baseline for TypeScript ${version}. Rebuild with --write-baseline <new-file.json>`)
  }
  if (data.checker !== checker) {
    throw new Error('Different comparison script. Rebuild with --write-baseline using the candidate script')
  }
  if (data.runtime !== runtime) throw new Error(`Expected diagnostic runtime ${runtime}, got ${data.runtime}`)
  if (data.compiler !== current.compiler) throw new Error('Diagnostic baseline native compiler mismatch')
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
  if (data.installation !== installation) {
    throw new Error(`Expected ${installation} installation. Rebuild with ${installation === 'previous' ? '--write-previous-install' : '--write-baseline'}`)
  }
  if (!isDeepStrictEqual(data.project, current.project)) throw new Error('Diagnostic baseline project mismatch')
  if (!isDeepStrictEqual(data.compilerOptions, current.compilerOptions)) throw new Error('Diagnostic baseline compiler options mismatch')
  for (const item of data.diagnostics) {
    if (!validHash(item?.source) || !validHash(item.exact) || !validHash(item.anchor) ||
        (item.file !== null && (typeof item.file !== 'string' || outsideCheckout(item.file) || item.file !== relativePath(item.file)))) {
      throw new Error('Invalid diagnostic fingerprint')
    }
  }
  if (!isRecord(data.sourceInstallInputs) || !Object.values(data.sourceInstallInputs).every(validHash)) {
    throw new Error('Invalid baseline source installation inputs')
  }
  if (!isRecord(data.dependencies)) throw new Error('Invalid baseline dependencies')
  for (const [file, digest] of Object.entries(data.dependencies)) {
    if (outsideCheckout(file) || file !== relativePath(file) || !file.split('/').includes('node_modules') || !validHash(digest)) {
      throw new Error('Invalid dependency digest')
    }
  }
  if (!isRecord(data.resolutions)) throw new Error('Invalid baseline dependency resolutions')
  for (const [key, target] of Object.entries(data.resolutions)) {
    if (target !== null && (typeof target !== 'string' || !Object.hasOwn(data.dependencies, target))) {
      throw new Error(`Invalid baseline dependency resolution: ${key}`)
    }
  }
  return data
}

function checkInputs(data: Baseline, current: ProjectInputs) {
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
  compareFiles('dependencies', Object.keys(data.dependencies), Object.keys(current.dependencies))
  for (const [file, digest] of Object.entries(data.dependencies)) {
    // An import may have gone away. The same installation must still be present.
    const installed = current.dependencies[file] ?? (existsSync(file) ? hash(readFileSync(checkedInputPath(file))) : undefined)
    if (installed !== digest) throw new Error(`Diagnostic baseline dependency mismatch: ${file}`)
  }
  for (const [key, target] of Object.entries(data.resolutions)) {
    const installed = current.resolutions[key]
    if (installed !== undefined && installed !== target) {
      throw new Error(`TypeScript dependency resolution changed: ${key}: ${target} -> ${installed}`)
    }
  }
}

// Each file uses one matching rule. An unchanged caller can acquire the same
// error at a different location when a dependency changes its overloads.
function matchDiagnostics(previous: Fingerprint[], current: Fingerprint[], induced = new Set<Fingerprint>()) {
  const sources = new Set(previous.map(item => item.source))
  const counts = new Map<string, { total: number, induced: number, used: number }>()
  for (const item of previous) {
    for (const key of [item.exact, item.anchor]) {
      const count = counts.get(key) ?? { total: 0, induced: 0, used: 0 }
      count.total++
      if (induced.has(item)) count.induced++
      counts.set(key, count)
    }
  }
  const added = new Set<Fingerprint>()
  const remaining = new Set<Fingerprint>()
  const mixed = new Set<Fingerprint>()
  for (const item of current) {
    const key = sources.has(item.source) ? item.exact : item.anchor
    const count = counts.get(key)
    if (!count || count.used === count.total) {
      added.add(item)
      continue
    }
    count.used++
    if (count.induced === count.total) remaining.add(item)
    // An edit can merge an older error and a newly exposed one under the
    // same anchor. The order of diagnostics cannot identify which survived.
    else if (count.induced) mixed.add(item)
  }
  let minimum = remaining.size
  let ambiguous = 0
  for (const { total, induced, used } of counts.values()) {
    if (!used || !induced || induced === total) continue
    const certain = Math.max(0, used - (total - induced))
    minimum += certain
    ambiguous += Math.min(induced, used) - certain
  }
  return { added, remaining, mixed, minimum, ambiguous }
}

function dependencyChanges(previousPath: string, baseline: Baseline) {
  const previous = readBaseline(previousPath, baseline.sourceCommit, baseline, 'previous')
  if (!isDeepStrictEqual(previous.inputs, baseline.inputs) ||
      !isDeepStrictEqual(previous.sources, baseline.sources) ||
      !isDeepStrictEqual(previous.scope, baseline.scope) ||
      !isDeepStrictEqual(previous.sourceInstallInputs, baseline.sourceInstallInputs)) {
    throw new Error('Previous installation must use the same baseline sources, configuration and manifests')
  }
  if (isDeepStrictEqual(previous.dependencies, baseline.dependencies) &&
      isDeepStrictEqual(previous.resolutions, baseline.resolutions)) {
    throw new Error('No distinct historical dependency inputs. Verify the previous frozen install or use --baseline alone.')
  }
  const { added } = matchDiagnostics(previous.diagnostics, baseline.diagnostics)
  const removed = previous.diagnostics.length + added.size - baseline.diagnostics.length
  return { added, removed }
}

function reportChanges(api: API, program: Program, baseline: Baseline, inputs: ProjectInputs, diagnostics: Diagnostic[], previousPath?: string) {
  const changes = previousPath ? dependencyChanges(previousPath, baseline) : undefined
  const current = diagnostics.map(diagnostic => fingerprint(program, diagnostic))
  const result = matchDiagnostics(baseline.diagnostics, current, changes?.added)
  function show(items: Set<Fingerprint>) {
    if (items.size) console.error(formatDiagnostics(diagnostics.filter((_, i) => items.has(current[i])), api))
  }
  console.log(`TypeScript ${version}: ${diagnostics.length} diagnostics, ${result.added.size} new`)
  show(result.added)
  if (changes) {
    console.log(`Dependency changes: ${changes.added.size} introduced, ${changes.removed} removed, ` +
      `${result.minimum} remaining, ${result.ambiguous} ambiguous`)
    show(result.remaining)
    if (result.mixed.size) {
      console.warn('Review matching diagnostics with mixed origins after source edits:')
      show(result.mixed)
    }
    const files = new Set([...inputs.sources, ...Object.keys(inputs.dependencies)])
    const dropped = [...changes.added].filter(item => item.file && !files.has(item.file))
    const unverified = dropped.filter(item => item.file && baseline.sources.includes(item.file) && existsSync(item.file))
    if (unverified.length) {
      console.error(`${unverified.length} dependency diagnostics unverified in existing source files outside the project`)
      process.exitCode = 1
    }
    if (dropped.length) {
      console.warn(`${dropped.length} dependency diagnostics left the checked files: ` +
        JSON.stringify([...new Set(dropped.map(item => item.file))]))
    }
  } else if (!isDeepStrictEqual(baseline.sourceInstallInputs, baseline.installInputs)) {
    console.warn('Installation inputs changed. Both source revisions use candidate dependencies. ' +
      'Dependency-only diagnostics are unverified. Use --previous-install to compare the previous frozen installation.')
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'dependency_diagnostics=unverified\n')
  }
  if (result.added.size || result.minimum) process.exitCode = 1
}

function check(api: API) {
  const [option, path, flag, reference, extra] = process.argv.slice(2)
  const previous = option === '--write-previous-install'
  const writing = previous || option === '--write-baseline'
  const allowedFlag = writing ? '--compiler-options-from' : '--previous-install'
  if (!path || path.startsWith('--') || extra !== undefined ||
      (flag !== undefined && (flag !== allowedFlag || !reference || reference.startsWith('--'))) ||
      (!writing && option !== '--baseline')) {
    throw new Error('Usage: bun run check:types ((--write-baseline | --write-previous-install) <file.json> [--compiler-options-from <tsconfig>] | --baseline <file.json> [--previous-install <file.json>])')
  }
  const ref = process.env.PR_BASE_REF?.trim()
  const expectedCommit = ref ? resolveCommit(ref) : undefined
  const sourceCommit = writing ? resolveCommit('HEAD') : undefined
  if (sourceCommit && expectedCommit && sourceCommit !== expectedCommit) {
    throw new Error(`Baseline HEAD ${sourceCommit} does not match PR_BASE_REF ${expectedCommit}`)
  }
  if (sourceCommit) checkSource(sourceCommit)
  const candidateInstall = loadInstallation(candidateDirectory)
  const sourceInstall = writing && root !== candidateDirectory ? loadInstallation(root) : candidateInstall
  const config = loadConfig(api, sourceInstall, writing ? reference : undefined)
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
    const current = projectInputs(api, config, program, candidateInstall)
    const baseline = writing ? undefined : readBaseline(path, expectedCommit, current, 'candidate')
    const installation = previous ? sourceInstall : candidateInstall
    if (previous && candidateInstall.compiler) checkCompilerLock(lockedPackages(resolve(candidateDirectory, 'bun.lock')))
    const unchecked = new Set(Object.keys(current.dependencies))
    if (baseline && reference) {
      // C can stop importing a dependency used by B. Its package must still match the candidate lock.
      for (const file of Object.keys(baseline.dependencies)) unchecked.add(file)
    }
    for (const [lock, manifest] of installation.projects) {
      checkInstalledPackages(lock, manifest, current, unchecked, previous)
    }
    if (unchecked.size && (previous || (baseline && reference))) {
      throw new Error('Missing dependency lock for ' + unchecked.values().next().value)
    }
    if (baseline) checkInputs(baseline, current)
    const diagnostics = sortAndDeduplicateDiagnostics([
      ...setup, ...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics(),
      ...(config.options.declaration || config.options.composite ? program.getDeclarationDiagnostics() : []),
    ])
    if (baseline) {
      reportChanges(api, program, baseline, current, diagnostics, reference)
    } else if (sourceCommit) {
      const data: Baseline = {
        version: 3, typescript: version, runtime, checker, sourceCommit, ...current,
        installation: previous ? 'previous' : 'candidate',
        sourceInstallInputs: sourceInstall.inputs,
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
