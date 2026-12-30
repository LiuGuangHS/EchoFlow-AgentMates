import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isENOENT } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { assertUnambiguousJson, decodeJsonText, preserveStoredNumber } from '../jsonRead.js'
import { lockDirectoryGuard, lockSync } from '../lockfile.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'

/** A duplicate key can hide a newer schema or an installed version from cleanup. */
export function parsePluginRegistry(bytes: Uint8Array): unknown {
  const text = decodeJsonText(bytes)
  assertUnambiguousJson(text)
  return jsonParse(text, preserveStoredNumber)
}

export function readPluginRegistry(file: string): Buffer | undefined {
  const fs = getFsImplementation()
  try {
    return fs.readFileBytesSync(file)
  } catch (error) {
    if (!isENOENT(error)) throw error
    return undefined
  }
}

function assertUnchanged(file: string, original: Buffer | undefined) {
  const fs = getFsImplementation()
  try {
    const stat = fs.lstatSync(file)
    if (stat.isFile() && stat.nlink === 1 && original?.equals(fs.readFileBytesSync(file))) return
  } catch (error) {
    if (!isENOENT(error)) throw error
    if (!original) return
  }
  throw new Error('Plugin registry changed or cannot be safely replaced')
}

/** Commit the snapshot we actually read. Async catalog lookups may outlive other writers. */
export function commitPluginRegistry(
  file: string,
  original: Buffer | undefined,
  change: { data: unknown } | { promote: string, contents: Buffer },
): Buffer {
  const fs = getFsImplementation()
  fs.mkdirSync(dirname(file))
  const lockfilePath = file + '.lock'
  const guard = lockDirectoryGuard(lockfilePath)
  const release = lockSync(file, { realpath: false, lockfilePath, fs: guard.fs })
  const temporary = file + '.' + randomUUID() + '.tmp'
  let created = false
  try {
    guard.claim()
    if ('promote' in change) {
      assertUnchanged(file, original)
      assertUnchanged(change.promote, change.contents)
      guard.inspect()
      fs.renameSync(change.promote, file)
      return change.contents
    }
    const contents = Buffer.from(jsonStringify(change.data, null, 2))
    try {
      writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx', flush: true })
      created = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') fs.rmSync(temporary, { force: true })
      throw error
    }
    assertUnchanged(file, original)
    guard.inspect()
    fs.renameSync(temporary, file)
    created = false
    return contents
  } finally {
    try {
      if (created) fs.rmSync(temporary, { force: true })
    } finally {
      release()
    }
  }
}
