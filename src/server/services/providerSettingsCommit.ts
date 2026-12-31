import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { decodeJsonText, isRawJsonValue, parseStoredJson, preserveStoredNumber } from '../../utils/jsonRead.js'
import { ProvidersIndexSchema } from '../types/provider.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  assertJsonFileUnchanged, assertSettingsTargetUnchanged, normalizeJsonObject, readOptionalBytes, replaceSnapshot,
  resolveSettingsTarget, withJsonFileLease, type JsonFileUpdate, type SettingsTarget,
} from './recoverableJsonFile.js'

// The index rename is the commit point. An interrupted operation may restore
// only its own exact settings bytes. No pathname is taken from the receipt.
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const settingsBackup = z.object({
  before: z.string().nullable(),
  beforeHash: digest.nullable(),
  afterHash: digest,
  // An older receipt has no identity. Null means this participant is still waiting to stage.
  afterIdentity: digest.nullable().optional(),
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

function backup(update?: JsonFileUpdate): z.infer<typeof settingsBackup> | undefined {
  if (!update) return
  return {
    before: update.previous?.toString('base64') ?? null,
    beforeHash: hash(update.previous),
    afterHash: hash(update.contents)!,
    afterIdentity: null,
  }
}

function publicationIdentity(target: SettingsTarget, identity: string) {
  return createHash('sha256').update(JSON.stringify([target.path, target.linkIdentity, identity])).digest('hex')
}

async function publishedTarget(filePath: string, expected: string | undefined) {
  const target = await resolveSettingsTarget(filePath)
  // A byte-only receipt cannot authorize following a replacement link.
  if (!target.identity || (expected === undefined
    ? target.linkIdentity !== undefined
    : publicationIdentity(target, target.identity) !== expected)) {
    throw ApiError.conflict('Provider settings target changed. Preserve the pending update for inspection.')
  }
  return target
}

function settingsRecord(value: unknown) {
  return isRawJsonValue(value) ? null : normalizeJsonObject(value)
}

function settingsObject(data: Buffer | undefined) {
  const text = data && decodeJsonText(data)
  if (!text?.trim()) return {}
  const value = settingsRecord(parseStoredJson(text, { reviver: preserveStoredNumber }))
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
  filePath: string, identity: string | undefined, current: Buffer, previous: Buffer | undefined, verify: () => Promise<void>,
) {
  const target = await publishedTarget(filePath, identity)
  if (previous === undefined) {
    await verify()
    await assertJsonFileUnchanged(filePath, current)
    await assertSettingsTargetUnchanged(filePath, target)
    return unlink(target.path)
  }
  await replaceSnapshot({ filePath, settingsTarget: target, previous: current, contents: previous }, undefined, verify)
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
      const changes: Array<{
        filePath: string
        identity: string | undefined
        data: Buffer
        before: Buffer | undefined
      }> = []
      let published = true
      for (const key of ['managed', 'user'] as const) {
        const saved = receipt[key]
        if (!saved) continue
        const before = decodeBackup(saved)
        const filePath = files[key]
        const data = await readOptionalBytes(filePath)
        const actual = hash(data)
        if (actual === saved.afterHash && data && saved.afterIdentity !== null) {
          // A no-op can still have the opening inode if the process stopped
          // after persisting the receipt but before renaming the settings.
          if (actual !== saved.beforeHash) changes.push({ filePath, identity: saved.afterIdentity, data, before })
        } else {
          if (actual !== saved.beforeHash) throw ApiError.conflict('Settings changed during provider recovery.')
          published = false
        }
      }
      // Re-selecting the same index can still change the current model. All
      // requested files already published means that update also completed.
      if (current !== receipt.beforeIndex && !published) {
        throw ApiError.conflict('Committed provider settings changed during recovery.')
      }
      if (current !== receipt.afterIndex || !published) {
        for (const change of changes.reverse()) {
          await restore(change.filePath, change.identity, change.data, change.before, async () => {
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
// An unchanged sibling can distinguish a retained deletion from an unrelated replacement.
function publishedOverlap(before: unknown, after: unknown, current: unknown): 'changed' | 'unchanged' | 'none' {
  // The editor replaces arrays as a whole. Rows can move, share names or
  // retain just a nested fragment. Only the original array rules out overlap
  // when both writers supplied an array at this path.
  if (Array.isArray(after) && Array.isArray(current)) {
    return isDeepStrictEqual(before, after) || isDeepStrictEqual(before, current) ? 'unchanged' : 'changed'
  }
  if (isDeepStrictEqual(after, current)) return isDeepStrictEqual(before, after) ? 'unchanged' : 'changed'
  const published = settingsRecord(after)
  const latest = settingsRecord(current)
  if (!published || !latest) return 'none'

  const previous = settingsRecord(before) ?? {}
  const entries = Object.entries(published)
  let retained = false
  for (const [key, value] of entries) {
    if (!Object.hasOwn(latest, key)) continue
    const original = Object.hasOwn(previous, key) ? previous[key] : undefined
    const overlap = publishedOverlap(original, value, latest[key])
    if (overlap === 'changed') return 'changed'
    if (overlap === 'unchanged') retained = true
  }
  // An empty published object has no siblings to confirm a deletion.
  if (retained || entries.length === 0) {
    const deleted = Object.keys(previous).some(key => !Object.hasOwn(published, key) && !Object.hasOwn(latest, key))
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
  const transaction = {
    version: 1,
    beforeIndex: hash(index.previous),
    afterIndex: hash(index.contents),
    managed: backup(managed),
    user: backup(user),
  }
  let receipt: Buffer | undefined
  const published: { update: JsonFileUpdate; identity: string }[] = []
  try {
    for (const [key, update] of [['managed', managed], ['user', user]] as const) {
      const saved = transaction[key]
      if (!update || !saved) continue
      const target = update.settingsTarget ?? await resolveSettingsTarget(update.filePath)
      const bound = { ...update, settingsTarget: target }
      await replaceSnapshot(bound, signal, async stagedPath => {
        // Persist the staged inode before rename so restart and live rollback
        // both recognize our publication even if another writer copies its bytes.
        const staged = await resolveSettingsTarget(stagedPath)
        if (!staged.identity || staged.linkIdentity) throw ApiError.conflict('Provider settings staging file changed.')
        saved.afterIdentity = publicationIdentity(target, staged.identity)
        const next = Buffer.from(JSON.stringify(transaction))
        await assertJsonFileUnchanged(files.index, index.previous)
        await replaceSnapshot({ filePath: files.receipt, previous: receipt, contents: next }, signal)
        receipt = next
      })
      published.push({ update: bound, identity: saved.afterIdentity! })
    }
    await replaceSnapshot(index, signal, async () => {
      for (const { update, identity } of published) {
        await assertJsonFileUnchanged(update.filePath, update.contents)
        await publishedTarget(update.filePath, identity)
      }
      await assertJsonFileUnchanged(files.receipt, receipt)
    })
  } catch (error) {
    if (!receipt) throw error
    let unresolved = false
    const snapshot = published.length ? await rollbackIndexSnapshot(index) : index.previous
    const verify = async () => {
      await assertJsonFileUnchanged(files.receipt, receipt)
      await assertJsonFileUnchanged(files.index, snapshot)
    }
    for (const { update, identity } of published.reverse()) {
      // A newer edit belongs to another writer, even if it ignored our lease.
      const data = await readOptionalBytes(update.filePath)
      if (data?.equals(update.contents) && !update.previous?.equals(data)) {
        await restore(update.filePath, identity, data, update.previous, verify)
        continue
      }
      // A redirect can hide the whole publication, even when the new file
      // has no fields in common with it. Keep the receipt for a later retry.
      if (update.settingsTarget?.linkIdentity) {
        const current = await resolveSettingsTarget(update.filePath)
        if (current.linkIdentity !== update.settingsTarget.linkIdentity || current.path !== update.settingsTarget.path) {
          throw ApiError.conflict('Provider settings link changed during rollback.')
        }
      }
      if (!data || update.previous?.equals(data)) continue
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
  await removeSnapshot(files.receipt, receipt!).catch(() => {
    console.warn('[provider] Committed settings. Pending receipt cleanup will retry on recovery.')
  })
}
