import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { decodeJsonText, parseStoredJson, preserveStoredNumber } from '../../utils/jsonRead.js'
import { ProvidersIndexSchema } from '../types/provider.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  assertJsonFileUnchanged, normalizeJsonObject, readOptionalBytes, replaceSnapshot, withJsonFileLease, type JsonFileUpdate,
} from './recoverableJsonFile.js'

// The index rename is the commit point. An interrupted operation may restore
// only its own exact settings bytes. No pathname is taken from the receipt.
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const settingsBackup = z.object({
  before: z.string().nullable(),
  beforeHash: digest.nullable(),
  afterHash: digest,
}).strict()
const receiptSchema = z.object({
  version: z.literal(1),
  beforeIndex: digest.nullable(),
  afterIndex: digest,
  managed: settingsBackup.optional(),
  user: settingsBackup.optional(),
}).strict()

function paths(root: string) {
  const dir = getEchoFlowInternalDir(root)
  return {
    receipt: join(dir, 'providers.json.pending'),
    index: join(dir, 'providers.json'),
    managed: join(dir, 'settings.json'),
    user: join(root, 'settings.json'),
  }
}

function hash(data: Buffer | undefined) {
  return data === undefined ? null : createHash('sha256').update(data).digest('hex')
}

function backup(update?: JsonFileUpdate) {
  if (!update) return
  return {
    before: update.previous?.toString('base64') ?? null,
    beforeHash: hash(update.previous),
    afterHash: hash(update.contents)!,
  }
}

function settingsObject(data: Buffer | undefined) {
  const text = data && decodeJsonText(data)
  if (!text?.trim()) return {}
  const value = normalizeJsonObject(parseStoredJson(text))
  if (!value) throw new Error('Invalid provider settings snapshot')
  return value
}

function decodeBackup(saved: z.infer<typeof settingsBackup>) {
  const before = saved.before === null ? undefined : Buffer.from(saved.before, 'base64')
  if (hash(before) !== saved.beforeHash || (before && before.toString('base64') !== saved.before)) {
    throw new Error('Invalid provider recovery snapshot')
  }
  settingsObject(before)
  return before
}

async function removeSnapshot(filePath: string, expected: Buffer) {
  await assertJsonFileUnchanged(filePath, expected)
  await unlink(filePath)
}

async function restore(
  filePath: string, current: Buffer, previous: Buffer | undefined, verify: () => Promise<void>,
) {
  if (previous === undefined) {
    await verify()
    return removeSnapshot(filePath, current)
  }
  await replaceSnapshot({ filePath, previous: current, contents: previous }, undefined, verify)
}

export async function recoverProviderSettings(root: string): Promise<void> {
  const files = paths(root)
  if (!await readOptionalBytes(files.receipt)) return
  await withJsonFileLease(files.index, async () => {
    const raw = await readOptionalBytes(files.receipt)
    if (!raw) return
    const receipt = receiptSchema.parse(parseStoredJson(decodeJsonText(raw)))
    if (!receipt.managed && !receipt.user) throw new Error('Missing provider settings recovery data')
    const index = await readOptionalBytes(files.index)
    const current = hash(index)
    if (current !== receipt.beforeIndex && current !== receipt.afterIndex) {
      throw ApiError.conflict('Provider index changed during recovery. Preserve the pending update for inspection.')
    }
    const recover = async () => {
      const changes = []
      for (const key of ['managed', 'user'] as const) {
        const saved = receipt[key]
        if (!saved) continue
        const before = decodeBackup(saved)
        const filePath = files[key]
        const data = await readOptionalBytes(filePath)
        const actual = hash(data)
        if (actual === saved.afterHash && data) changes.push({ filePath, data, before })
        else if (actual !== saved.beforeHash) throw ApiError.conflict('Settings changed during provider recovery.')
      }
      // Re-selecting the same index can still change the current model. All
      // requested files already published means that update also completed.
      const published = changes.length === Number(!!receipt.managed) + Number(!!receipt.user)
      if (current !== receipt.beforeIndex && !published) {
        throw ApiError.conflict('Committed provider settings changed during recovery.')
      }
      if (current !== receipt.afterIndex || !published) {
        for (const change of changes.reverse()) {
          await restore(change.filePath, change.data, change.before, async () => {
            await assertJsonFileUnchanged(files.receipt, raw)
            await assertJsonFileUnchanged(files.index, index)
          })
        }
      }
      await assertJsonFileUnchanged(files.index, index)
      await removeSnapshot(files.receipt, raw)
    }
    const recoverUser = () => receipt.user ? withJsonFileLease(files.user, recover) : recover()
    await (receipt.managed ? withJsonFileLease(files.managed, recoverUser) : recoverUser())
  })
}

export async function assertProviderSettingsReady(root: string): Promise<void> {
  if (await readOptionalBytes(paths(root).receipt)) {
    throw ApiError.conflict('A provider update is pending. Reload before retrying.')
  }
}

// An older editor may have merged its changes into a published settings file.
// Compare JSON paths, including array indices. An unchanged sibling can
// distinguish a retained deletion from an unrelated replacement.
function publishedOverlap(before: unknown, after: unknown, current: unknown): 'changed' | 'unchanged' | 'none' {
  if (isDeepStrictEqual(after, current)) return isDeepStrictEqual(before, after) ? 'unchanged' : 'changed'
  if (!after || typeof after !== 'object' || !current || typeof current !== 'object' ||
      Array.isArray(after) !== Array.isArray(current)) return 'none'

  const previous = before && typeof before === 'object' ? before : {}
  const entries = Object.entries(after)
  let retained = false
  for (const [key, value] of entries) {
    if (!Object.hasOwn(current, key)) continue
    const original = Object.hasOwn(previous, key) ? Reflect.get(previous, key) : undefined
    const overlap = publishedOverlap(original, value, Reflect.get(current, key))
    if (overlap === 'changed') return 'changed'
    if (overlap === 'unchanged') retained = true
  }
  // An empty published object has no siblings to confirm a deletion.
  if (retained || entries.length === 0) {
    const deleted = Object.keys(previous).some(key => !Object.hasOwn(after, key) && !Object.hasOwn(current, key))
    if (deleted) return 'changed'
  }
  return retained ? 'unchanged' : 'none'
}

// A live writer still owns the original bytes. It can undo its own settings
// after an unrelated index extension, but never after a route or schema change.
// Crash recovery only has hashes and must still require an exact match.
async function rollbackIndexSnapshot(index: JsonFileUpdate) {
  const current = await readOptionalBytes(index.filePath)
  if (current === undefined && index.previous === undefined) return
  const conflict = () => ApiError.conflict('Provider index changed during the update.')
  if (!index.previous || !current) throw conflict()
  if (current.equals(index.previous)) return current
  const parse = (data: Buffer) => {
    try {
      return normalizeJsonObject(parseStoredJson(decodeJsonText(data), { reviver: preserveStoredNumber }))
    } catch {
      // A partial or ambiguous external edit cannot establish ownership for rollback.
      throw conflict()
    }
  }
  const before = parse(index.previous)
  const latest = parse(current)
  if (!before || !latest) throw conflict()
  const fields = new Set([...Object.keys(before), ...Object.keys(ProvidersIndexSchema.shape), 'activeProviderId'])
  for (const key of fields) {
    if (!isDeepStrictEqual(before[key], latest[key])) throw conflict()
  }
  return current
}

/** Called with leases held in index → managed → user order. */
export async function commitProviderSettings(
  root: string,
  index: JsonFileUpdate,
  managed: JsonFileUpdate | undefined,
  user: JsonFileUpdate | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const files = paths(root)
  if (index.filePath !== files.index || (managed && managed.filePath !== files.managed) ||
      (user && user.filePath !== files.user)) throw ApiError.conflict('Provider storage changed.')
  await assertProviderSettingsReady(root)
  if (!managed && !user) return replaceSnapshot(index, signal)
  const receipt = Buffer.from(JSON.stringify({
    version: 1,
    beforeIndex: hash(index.previous),
    afterIndex: hash(index.contents),
    managed: backup(managed),
    user: backup(user),
  }))
  await assertJsonFileUnchanged(files.index, index.previous)
  await replaceSnapshot({ filePath: files.receipt, previous: undefined, contents: receipt }, signal)
  const published: JsonFileUpdate[] = []
  try {
    for (const update of [managed, user]) {
      if (!update) continue
      await replaceSnapshot(update, signal)
      published.push(update)
    }
    await replaceSnapshot(index, signal, async () => {
      for (const update of published) await assertJsonFileUnchanged(update.filePath, update.contents)
      await assertJsonFileUnchanged(files.receipt, receipt)
    })
  } catch (error) {
    let unresolved = false
    const snapshot = published.length ? await rollbackIndexSnapshot(index) : index.previous
    const verify = async () => {
      await assertJsonFileUnchanged(files.receipt, receipt)
      await assertJsonFileUnchanged(files.index, snapshot)
    }
    for (const update of published.reverse()) {
      // A newer edit belongs to another writer, even if it ignored our lease.
      const data = await readOptionalBytes(update.filePath)
      if (!data || update.previous?.equals(data)) continue
      if (data.equals(update.contents)) {
        await restore(update.filePath, data, update.previous, verify)
        continue
      }
      const overlap = publishedOverlap(settingsObject(update.previous), settingsObject(update.contents), settingsObject(data))
      if (overlap === 'changed') unresolved = true
    }
    if (!unresolved) {
      if (published.length) await assertJsonFileUnchanged(files.index, snapshot)
      await removeSnapshot(files.receipt, receipt)
    }
    throw error
  }
  // Cleanup errors cannot undo a committed change or suppress revocations.
  await removeSnapshot(files.receipt, receipt).catch(() => {
    console.warn('[provider] Committed settings. Pending receipt cleanup will retry on recovery.')
  })
}
