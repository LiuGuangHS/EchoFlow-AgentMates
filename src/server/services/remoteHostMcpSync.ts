import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/v4'
import type { McpServerConfig } from '../../services/mcp/types.js'
import { enableConfigs, getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { portableMcp, preflightMcp } from './remoteMcpPreflight.js'

const command = z.union([
  z.strictObject({ action: z.literal('preflight'), scope: z.literal('user'), config: z.unknown() }),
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
}

const sessions = new WeakMap<AbortSignal, Map<string, Receipt>>()
const receiptLifetime = 15 * 60_000

function receipts(grant: AbortSignal) {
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

async function preview(name: string, raw: unknown, signal: AbortSignal, grant: AbortSignal) {
  const { config, checks } = await preflightMcp(name, raw, signal)
  if (!config) return { status: 'unsupported', checks }
  if (checks.connection !== 'ok') return { status: 'failed', checks }
  const before = current(name)
  const entries = receipts(grant)
  let replacement: string | undefined
  for (const [key, entry] of entries) {
    if (entry.name !== name) continue
    if (entry.state === 'pending' || (entry.state === 'added' && !isDeepStrictEqual(entry.after, before))) {
      entries.delete(key)
    } else if (entry.state === 'added' && entry.before) {
      replacement = key
    }
  }
  if (before && !portableMcp(before)) return { status: 'unsupported', checks }
  if (isDeepStrictEqual(before, config)) {
    return replacement ? { status: 'added', checks, receipt: replacement } : { status: 'added', checks }
  }
  const changes = ['type', 'command', 'args', 'env', 'url', 'headers'].filter(key =>
    !isDeepStrictEqual(Reflect.get(before ?? {}, key), Reflect.get(config, key)))
  if (entries.size >= 100) return { status: 'failed', checks }
  const receipt = randomUUID()
  entries.set(receipt, { name, before, after: config, state: 'pending', expires: Date.now() + receiptLifetime })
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
    return preview(name, input.config, signal, grant)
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
  if (entry.state === state) return { status: isDeepStrictEqual(current(name), desired) ? state : 'conflict' }
  const { validateMcpConfigForWrite, isMcpServerDisabledForExecution } = await import('../../services/mcp/config.js')
  if (desired) await validateMcpConfigForWrite(name, desired)
  signal.throwIfAborted()
  if (!rollback && isMcpServerDisabledForExecution(name)) return { status: 'unsupported' }
  if (entries.get(input.receipt) !== entry || Date.now() >= entry.expires) return { status: 'unsupported' }
  let matched = false
  saveGlobalConfig(config => {
    matched = isDeepStrictEqual(config.mcpServers?.[name], expected)
    if (!matched || signal.aborted || grant.aborted || Date.now() >= entry.expires) return config
    const mcpServers = { ...config.mcpServers }
    if (desired) mcpServers[name] = desired
    else delete mcpServers[name]
    return { ...config, mcpServers }
  })
  if (!matched) return { status: 'conflict' }
  if (!isDeepStrictEqual(current(name), desired)) return { status: 'failed' }
  for (const [key, previous] of entries) {
    if (previous !== entry && previous.name === name && previous.state === 'added') entries.delete(key)
  }
  entry.state = state
  entry.expires = Date.now() + receiptLifetime
  return { status: state }
}
