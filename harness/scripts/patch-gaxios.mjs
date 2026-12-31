import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = dirname(import.meta.dirname)
const version = '7.3.1'
const originalHash = '7b77539db0683e287a0424a8a9eb2255a52054b2a7ba6ec477a67f594293abe0'
const patchedHash = 'aeea22ce693baa80854776666610ea69010dec13066148998741e9cc5fd509e1'

function checkedFile(...parts) {
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    assert(lstatSync(dir).isDirectory(), `Expected a physical directory at ${dir}`)
  }
  const file = join(dir, parts.at(-1))
  assert(lstatSync(file).isFile(), `Expected a regular file at ${file}`)
  return file
}

const pkg = ['node_modules', 'gaxios']
const lock = JSON.parse(readFileSync(checkedFile('package-lock.json'), 'utf8'))
const installed = JSON.parse(readFileSync(checkedFile(...pkg, 'package.json'), 'utf8'))
assert.equal(
  lock.packages?.['node_modules/gaxios']?.version, version,
  `Review the gaxios@${version} patch for the new Harness lockfile`,
)
assert.equal(installed.name, 'gaxios')
assert.equal(
  installed.version, version,
  `Expected gaxios@${version}, found ${installed.version}. Refresh the private Harness install with npm --prefix harness ci`,
)

// Backport the private 8.4.0 call signature. Validate both builds before writing either.
const changes = ['cjs', 'esm'].map(format => {
  const file = checkedFile(...pkg, 'build', format, 'src', 'gaxios.d.ts')
  const bytes = readFileSync(file)
  const digest = hash('sha256', bytes)
  if (digest === patchedHash) return { file }
  assert.equal(digest, originalHash, `Unexpected gaxios@${version} declaration in ${file}`)
  const next = bytes.toString().replace(
    'interface FetchCompliance {\n    fetch: typeof fetch;\n}',
    'interface FetchCompliance {\n    fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;\n}',
  )
  assert.equal(hash('sha256', next), patchedHash, `Unexpected patch output for ${file}`)
  return { file, next }
})

// Replace each directory entry atomically so hard-linked checkouts keep their own bytes.
for (const { file, next } of changes) {
  if (next === undefined) continue
  const tmp = mkdtempSync(join(dirname(file), '.gaxios-'))
  try {
    const stage = join(tmp, 'gaxios.d.ts')
    writeFileSync(stage, next, { flag: 'wx', mode: lstatSync(file).mode & 0o777 })
    renameSync(stage, file)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
for (const { file } of changes) {
  assert.equal(hash('sha256', readFileSync(file)), patchedHash, `Failed to verify ${file}`)
}
