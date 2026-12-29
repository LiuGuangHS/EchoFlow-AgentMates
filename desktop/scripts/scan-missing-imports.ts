/**
 * Sidecar 打包使用 --check，只读检查 src/ 和 adapters/ 的相对导入。
 * 无参数入口仅供历史源码恢复，保留旧版占位生成行为。
 */

import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { parseSync, Visitor } from 'vite'

const repoRoot = path.resolve(import.meta.dir, '../..')
const srcRoot = path.join(repoRoot, 'src')
const adaptersRoot = path.join(repoRoot, 'adapters')

// 扫描 + 创建 stub 时允许的根目录。stub 写到这些目录之外会被拒绝，
// 防止意外往 node_modules / 系统路径写文件。
const ALLOWED_STUB_ROOTS = [srcRoot, adaptersRoot]

const STUB_MARKER_TS = '// @generated stub from scan-missing-imports'
const STUB_MARKER_TEXT = '<!-- @generated stub from scan-missing-imports -->'

const TS_STUB_CONTENT = `${STUB_MARKER_TS}
// 该文件自动生成，对应 ant-internal 的 feature() gated 模块。
// 所有外部 build 的代码路径在 DCE 后都不会真的执行这里的代码，这只是
// bun build resolver 的占位符。
const __target = function noop() {}
const __handler: ProxyHandler<any> = {
  get(_t, prop) {
    if (prop === '__esModule') return true
    if (prop === 'default') return new Proxy(__target, __handler)
    if (prop === Symbol.toPrimitive) return () => undefined
    if (prop === Symbol.iterator) return function* () {}
    if (prop === Symbol.asyncIterator) return async function* () {}
    if (prop === 'then') return undefined
    return new Proxy(__target, __handler)
  },
  apply() {
    return new Proxy(__target, __handler)
  },
  construct() {
    return new Proxy(__target, __handler)
  },
}
const stub: any = new Proxy(__target, __handler)
export default stub
export const __stubMissing = true
// 兼容常见的命名导出 —— 没列在这里的也会通过 default Proxy 兜底
export const createCachedMCState = stub
export const isCachedMicrocompactEnabled = stub
export const isModelSupportedForCacheEditing = stub
export const getCachedMCConfig = stub
export const markToolsSentToAPI = stub
export const resetCachedMCState = stub
export const checkProtectedNamespace = stub
export const getCoordinatorUserContext = stub
`

// 文本类资源（.md / .txt / .json 等）通过 Bun 的 text/json loader 内联，
// stub 内容只要是合法的对应格式且非空即可。
const TEXT_STUB_CONTENT = `${STUB_MARKER_TEXT}\nstub\n`
const JSON_STUB_CONTENT = `{"__stubMissing": true}\n`

const TEXT_EXTS = new Set(['.md', '.markdown', '.txt'])
const JSON_EXTS = new Set(['.json', '.json5'])

const parsers = {
  ts: new Bun.Transpiler({ loader: 'ts' }),
  tsx: new Bun.Transpiler({ loader: 'tsx' }),
}

function relativeImports(file: string, contents: string) {
  const loader = file.endsWith('x') ? 'tsx' : 'ts'
  const imports = new Set(parsers[loader].scanImports(contents).map(entry => entry.path))

  // Bun erases type-only edges. Read their syntax before resolving them with Bun.
  if (contents.includes('import') || contents.includes('export')) {
    const parsed = parseSync(file, contents, { lang: loader })
    const [error] = parsed.errors
    if (error) throw new Error(`[scan] ${path.relative(repoRoot, file)}: ${error.message}`)
    const visitor = new Visitor({
      ImportDeclaration(node) { imports.add(node.source.value) },
      ExportAllDeclaration(node) { imports.add(node.source.value) },
      ExportNamedDeclaration(node) {
        if (node.source) imports.add(node.source.value)
      },
      TSImportType(node) { imports.add(node.source.value) },
      TSExternalModuleReference(node) { imports.add(node.expression.value) },
    })
    visitor.visit(parsed.program)
  }
  return [...imports].filter(spec => spec.startsWith('./') || spec.startsWith('../'))
}

const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'])
// 测试文件不会被编进 sidecar；它们还会在子进程源码字符串里写相对仓库根的
// import('./src/...')，按测试文件目录解析会在 src/ 下生成假 stub。
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.name === 'node_modules') continue
    if (entry.name === '__tests__') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      yield* walk(full)
    } else if (
      entry.isFile() &&
      SOURCE_EXT.has(path.extname(entry.name)) &&
      !TEST_FILE.test(entry.name)
    ) {
      yield full
    }
  }
}

function pickStubPath(importer: string, spec: string): string {
  const importerDir = path.dirname(importer)
  const base = path.resolve(importerDir, spec)
  // 把 .js 还原成 .ts —— TS 源里写 .js 是 ESM-on-Node 的惯例
  if (base.endsWith('.js')) return base.slice(0, -3) + '.ts'
  if (base.endsWith('.jsx')) return base.slice(0, -4) + '.tsx'
  if (path.extname(base) === '') return base + '.ts'
  return base
}

function pickStubContent(stubPath: string): { content: string; marker: string } {
  const ext = path.extname(stubPath).toLowerCase()
  if (TEXT_EXTS.has(ext)) {
    return { content: TEXT_STUB_CONTENT, marker: STUB_MARKER_TEXT }
  }
  if (JSON_EXTS.has(ext)) {
    return { content: JSON_STUB_CONTENT, marker: '"__stubMissing"' }
  }
  return { content: TS_STUB_CONTENT, marker: STUB_MARKER_TS }
}

async function* walkRoots(roots: string[]): AsyncGenerator<string> {
  for (const root of roots) {
    if (!existsSync(root)) continue
    yield* walk(root)
  }
}

async function main() {
  const args = process.argv.slice(2)
  const check = args.length === 1 && args[0] === '--check'
  if (args.length && !check) throw new Error('Usage: scan-missing-imports.ts [--check]')
  const missing = new Map<string, Set<string>>()
  let scannedFiles = 0

  for await (const file of walkRoots([srcRoot, adaptersRoot])) {
    scannedFiles++
    const contents = await readFile(file, 'utf8')
    for (const spec of relativeImports(file, contents)) {
      try {
        Bun.resolveSync(spec, path.dirname(file))
        continue
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND')) throw error
      }
      const importer = path.relative(repoRoot, file)
      if (check) console.error(`[scan] missing import: ${importer} -> ${spec}`)
      const stubPath = pickStubPath(file, spec)
      const importers = missing.get(stubPath) ?? new Set<string>()
      importers.add(importer)
      missing.set(stubPath, importers)
    }
  }

  console.log(`[scan] scanned ${scannedFiles} source files`)
  if (check) {
    if (missing.size) process.exitCode = 1
    return
  }
  console.log(`[scan] missing ${missing.size} stub targets`)

  let createdCount = 0
  let skippedCount = 0
  for (const [stubPath, importers] of missing) {
    // 安全检查：只在 ALLOWED_STUB_ROOTS（src/、adapters/）下创建，
    // 且如果文件已存在但不是 stub 就跳过
    const isAllowed = ALLOWED_STUB_ROOTS.some(
      (root) => stubPath.startsWith(root + path.sep),
    )
    if (!isAllowed) {
      console.warn(`[scan] skip out-of-tree stub target: ${stubPath}`)
      continue
    }
    const { content, marker } = pickStubContent(stubPath)
    if (existsSync(stubPath)) {
      try {
        const existing = await readFile(stubPath, 'utf8')
        if (!existing.includes(marker) && !existing.includes(STUB_MARKER_TS)) {
          console.warn(
            `[scan] skip non-stub existing file: ${path.relative(repoRoot, stubPath)}`,
          )
          skippedCount++
          continue
        }
      } catch {
        // ignore
      }
    }
    await mkdir(path.dirname(stubPath), { recursive: true })
    await writeFile(stubPath, content, 'utf8')
    createdCount++
    const rel = path.relative(repoRoot, stubPath)
    const sample = [...importers].slice(0, 2).join(', ')
    console.log(
      `[scan] stub: ${rel} (referenced from ${sample}${importers.size > 2 ? `, +${importers.size - 2}` : ''})`,
    )
  }
  console.log(`[scan] created ${createdCount} stubs, skipped ${skippedCount}`)
}

await main()
