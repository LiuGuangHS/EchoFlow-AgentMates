import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/v4'
import type { McpServerConfig } from '../../services/mcp/types.js'
import { enableConfigs, getGlobalConfig, refreshGlobalConfigFromDisk, saveGlobalConfig } from '../../utils/config.js'
import { getGlobalClaudeFile } from '../../utils/env.js'
import { portableMcp, preflightMcp } from './remoteMcpPreflight.js'

const command = z.union([
  z.strictObject({
    action: z.literal('preflight'), scope: z.literal('user'), config: z.unknown(), recoverAddition: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.enum(['apply', 'replace', 'rollback']), scope: z.literal('user'), receipt: z.uuid(),
  }),
])

type Receipt = {
  name: string
  before?: McpServerConfig
  after: McpServerConfig
  state: 'pending' | 'added' | 'restored'
  expires: number
  recoverAddition: boolean
  revision?: string | McpServerConfig
}

const sessions = new WeakMap<AbortSignal, Map<string, Receipt>>()
const targetChecks = new WeakMap<AbortSignal, () => boolean>()
const diskWrites = new Set<WeakRef<Receipt>>()
const receiptLifetime = 15 * 60_000

// Keep the original extension grant as the lifetime ceiling. A new target must
// get its own set of receipts even when the paired device is still connected.
export function createMcpSyncGrant(extensions: AbortSignal, sameTarget: () => boolean) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([extensions, lifetime.signal])
  const check = () => {
    if (signal.aborted) return false
    try {
      if (sameTarget()) return true
    } catch { /* An unreadable identity cannot authorize a write. */ }
    lifetime.abort()
    return false
  }
  targetChecks.set(signal, check)
  return { signal, check }
}

function receipts(grant: AbortSignal) {
  targetChecks.get(grant)?.()
  grant.throwIfAborted()
  let entries = sessions.get(grant)
  if (!entries) {
    entries = new Map()
    sessions.set(grant, entries)
    grant.addEventListener('abort', () => sessions.delete(grant), { once: true })
  }
  for (const [key, entry] of entries) {
    if (entry.expires <= Date.now()) entries.delete(key)
  }
  return entries
}

function current(name: string) {
  return getGlobalConfig().mcpServers?.[name]
}

function validServers(value: unknown) {
  return value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value))
}

function fileRevision() {
  const file = getGlobalClaudeFile()
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
  if (stat) return `${file}:${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

function matchesWrite(entry: Receipt, revision: string | undefined) {
  if (entry.state !== 'added') return true
  // In-memory stores retain the entry object. Equal values alone cannot prove ownership.
  return entry.revision !== undefined && entry.revision === (revision ?? current(entry.name))
}

// One file holds every server. Carry forward only receipts for other names whose
// version we observed under the write lock. An unaccounted-for rewrite breaks that chain.
function recordWrite(entry: Receipt, previous: string | undefined) {
  const next = fileRevision()
  for (const ref of diskWrites) {
    const other = ref.deref()
    if (other && other.name !== entry.name && other.expires > Date.now() && other.revision === previous && next) {
      other.revision = next
    } else {
      if (other) other.revision = undefined
      diskWrites.delete(ref)
    }
  }
  if (entry.state === 'added') {
    entry.revision = next ?? current(entry.name)
    if (next) diskWrites.add(new WeakRef(entry))
  }
}

async function preview(
  name: string, input: Extract<z.infer<typeof command>, { action: 'preflight' }>, signal: AbortSignal, grant: AbortSignal,
) {
  const { config, checks } = await preflightMcp(name, input.config, signal)
  // A host change must retire earlier receipts even when this probe failed.
  if (targetChecks.get(grant)?.() === false) return { status: 'failed' }
  if (!config) return { status: 'unsupported', checks }
  if (checks.connection !== 'ok') return { status: 'failed', checks }
  refreshGlobalConfigFromDisk()
  const servers = getGlobalConfig().mcpServers
  if (!validServers(servers)) return { status: 'unsupported', checks }
  const before = servers?.[name]
  const revision = fileRevision()
  const entries = receipts(grant)
  let undo: string | undefined
  for (const [key, entry] of entries) {
    if (entry.name !== name) continue
    if (entry.state === 'pending' || (entry.state === 'added' &&
        (!isDeepStrictEqual(entry.after, before) || !matchesWrite(entry, revision)))) {
      entries.delete(key)
    } else if (entry.state === 'added' && (entry.before || (input.recoverAddition && entry.recoverAddition))) {
      undo = key
    }
  }
  if (before !== undefined && !portableMcp(before)) return { status: 'unsupported', checks }
  if (isDeepStrictEqual(before, config)) {
    return undo ? { status: 'added', checks, receipt: undo } : { status: 'added', checks }
  }
  const changes = ['type', 'command', 'args', 'env', 'url', 'headers'].filter(key =>
    !isDeepStrictEqual(Reflect.get(before ?? {}, key), Reflect.get(config, key)))
  if (entries.size >= 100) return { status: 'failed', checks }
  const receipt = randomUUID()
  entries.set(receipt, {
    name, before: structuredClone(before), after: config, state: 'pending', expires: Date.now() + receiptLifetime,
    recoverAddition: !before && input.recoverAddition === true,
  })
  return { status: before ? 'conflict' : 'ready', checks, changes, receipt }
}

export async function syncRemoteMcp(
  apply: boolean, name: string, raw: unknown, signal: AbortSignal, grant: AbortSignal,
) {
  const input = command.safeParse(raw).data
  if (!input || !/^[a-z0-9_-]{1,100}$/i.test(name)) return { status: 'unsupported' }
  enableConfigs()
  signal.throwIfAborted()
  if (input.action === 'preflight') {
    if (apply) return { status: 'unsupported' }
    return preview(name, input, signal, grant)
  }
  const entries = receipts(grant)
  const entry = entries.get(input.receipt)
  if (!apply || !entry || entry.name !== name) return { status: 'unsupported' }
  const rollback = input.action === 'rollback'
  if (rollback && entry.state === 'pending') return { status: 'unsupported' }
  if (!rollback && (entry.state === 'restored' || Boolean(entry.before) !== (input.action === 'replace'))) {
    return { status: 'unsupported' }
  }
  const expected = rollback ? entry.after : entry.before
  const desired = rollback ? entry.before : entry.after
  const state = rollback ? 'restored' : 'added'
  if (entry.state === state) {
    refreshGlobalConfigFromDisk()
    return { status: matchesWrite(entry, fileRevision()) && isDeepStrictEqual(current(name), desired) ? state : 'conflict' }
  }
  const initialState = entry.state
  const { validateMcpConfigForWrite, isMcpServerDisabledForExecution } = await import('../../services/mcp/config.js')
  await validateMcpConfigForWrite(name, desired ?? entry.after)
  signal.throwIfAborted()
  if ((!rollback || !entry.before) && isMcpServerDisabledForExecution(name)) return { status: 'unsupported' }
  if (entries.get(input.receipt) !== entry || Date.now() >= entry.expires) return { status: 'unsupported' }
  // Another request may have consumed this same receipt while validation waited.
  if (entry.state !== initialState) return { status: 'conflict' }
  let matched = false
  let previousRevision: string | undefined
  saveGlobalConfig(config => {
    // The request can wait behind another sync, policy validation and the file lock.
    if (signal.aborted || grant.aborted || targetChecks.get(grant)?.() === false || Date.now() >= entry.expires) {
      return config
    }
    previousRevision = fileRevision()
    matched = validServers(config.mcpServers) && matchesWrite(entry, previousRevision) &&
      isDeepStrictEqual(config.mcpServers?.[name], expected)
    if (!matched) return config
    const mcpServers = { ...config.mcpServers }
    if (desired) mcpServers[name] = structuredClone(desired)
    else delete mcpServers[name]
    return { ...config, mcpServers }
  })
  if (!matched) {
    if (rollback || !entry.before) entries.delete(input.receipt)
    return { status: 'conflict' }
  }
  if (!isDeepStrictEqual(current(name), desired)) return { status: 'failed' }
  for (const [key, previous] of entries) {
    if (previous !== entry && previous.name === name && previous.state === 'added') entries.delete(key)
  }
  entry.state = state
  entry.expires = Date.now() + receiptLifetime
  recordWrite(entry, previousRevision)
  return { status: state }
}
