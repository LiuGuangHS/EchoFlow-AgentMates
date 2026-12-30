import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { assertHeld } from '../../utils/lockfile.js'
import { projectRemoteSettings, validateRemoteSettingsPatch } from '../remoteBrowserPolicy.js'
import { CreateProviderSchema, type SavedProvider } from '../types/provider.js'
import { getMarketSkillsDir, MARKET_META_FILENAME, parseMarketMeta } from './market/marketService.js'
import { sanitizeDirName } from './market/types.js'
import { inspectMcpHostCommand } from './mcpHostPreflight.js'
import { portableMcp as restrictedMcp } from './remoteMcpPreflight.js'
import { normalizeJsonObject, replaceSnapshot } from './recoverableJsonFile.js'
import { assertNoPendingSkillReplacement, portableSkillName, readSkillDocument, syncSkillBundle } from './remoteHostSkillSync.js'
import { SYNC_CATALOG_CURSOR, SYNC_CATALOG_PAGE_SIZE, type RemoteSyncEntry, type RemoteSyncStatus } from './remoteHostProtocol.js'

const entry = z.strictObject({
  kind: z.enum(['provider', 'settings', 'skill', 'mcp']),
  name: z.string().trim().min(1).max(160), data: z.unknown(),
})
const portableName = /^[a-z0-9_-][\w.-]{0,99}$/i
const maxEntryBytes = 2 * 1024 * 1024
const maxPageBytes = 4 * 1024 * 1024

function portableEndpoint(value: unknown) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search &&
      !/^(?:localhost$|0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/.test(host) &&
      !host.endsWith('.localhost') && !host.endsWith('.local')
  } catch { return false }
}

/** Only explicit API-key records transfer. Account references, probes, headers and proxy credentials stay on the source. */
export function portableProvider(saved: SavedProvider) {
  if (saved.credentialSource || !saved.apiKey?.trim() || !portableEndpoint(saved.baseUrl) ||
      (saved.runtimeKind && saved.runtimeKind !== 'anthropic_compatible') ||
      /^(?:official|magpie|ollama|lmstudio|echoflow|.*[-_]oauth)/i.test(saved.presetId)) return
  const { presetId, name, apiKey, baseUrl, models, apiFormat, authStrategy, model1mSupport, modelContextWindows,
    modelMaxOutputTokens, autoCompactWindow, toolSearchEnabled, disableExperimentalBetas, supportsNestedToolResultMedia } = saved
  const result = CreateProviderSchema.safeParse({
    presetId, name, apiKey, baseUrl, models, apiFormat, authStrategy, model1mSupport, modelContextWindows,
    modelMaxOutputTokens, autoCompactWindow, toolSearchEnabled, disableExperimentalBetas, supportsNestedToolResultMedia,
  })
  if (result.success) return result.data
}

function portableMcp(raw: unknown) {
  if (!raw || typeof raw !== 'object') return false
  const value = raw as Record<string, unknown>
  if (value.type === 'http' || value.type === 'sse') {
    return Object.keys(value).every(key => key === 'type' || key === 'url') && portableEndpoint(value.url)
  }
  if ((value.type !== undefined && value.type !== 'stdio') ||
      !Object.keys(value).every(key => key === 'type' || key === 'command' || key === 'args') ||
      typeof value.command !== 'string' || !portableName.test(value.command)) return false
  if (value.args === undefined) return true
  if (!Array.isArray(value.args)) return false
  // Free-form command lines can contain credentials, environment assignments or local paths.
  const args = value.args.filter(arg => arg !== '--stdio')
  if (!args.length) return true
  if (!['npx', 'bunx', 'uvx'].includes(value.command)) return false
  if (args[0] === '-y' || args[0] === '--yes') args.shift()
  return args.length === 1 && typeof args[0] === 'string' &&
    /^(?:@[\w-]+\/)?[\w][\w.-]*(?:@[\w.-]+)?$/.test(args[0])
}

async function syncInventory(signal: AbortSignal) {
  signal.throwIfAborted()
  const { SettingsService } = await import('./settingsService.js')
  const { ProviderService } = await import('./providerService.js')
  const { enableConfigs, getGlobalConfig } = await import('../../utils/config.js')
  const items: RemoteSyncEntry[] = []
  const settings = projectRemoteSettings(await new SettingsService().getUserSettings())
  const data = Object.fromEntries(Object.entries(settings).filter(([key, value]) => validateRemoteSettingsPatch({ [key]: value })))
  if (Object.keys(data).length) items.push({ kind: 'settings', name: 'preferences', data })
  const saved = await new ProviderService().listProviders()
  for (const provider of saved.providers) {
    const data = portableProvider(provider)
    if (data) items.push({ kind: 'provider', name: data.name, data })
  }
  enableConfigs()
  for (const [name, config] of Object.entries(getGlobalConfig().mcpServers ?? {})) {
    if (portableName.test(name)) items.push({ kind: 'mcp', name, data: restrictedMcp(config) ? config : null })
  }
  const root = getMarketSkillsDir()
  const stat = await lstat(root).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  })
  if (stat?.isDirectory()) {
    const directories = await readdir(root, { withFileTypes: true })
    const names = directories.filter(dir => dir.isDirectory() && portableSkillName(dir.name)).map(dir => dir.name)
    for (const name of names.sort()) items.push({ kind: 'skill', name, data: null })
  }
  signal.throwIfAborted()
  return items
}

async function skillExport(name: string, compact: boolean, signal: AbortSignal) {
  const folder = join(getMarketSkillsDir(), name)
  try {
    if (!(await lstat(folder)).isDirectory()) return null
    const files = await readdir(folder)
    if (files.includes(MARKET_META_FILENAME)) {
      const { readMarketSyncMeta } = await import('./market/installationIdentity.js')
      return await readMarketSyncMeta(name, signal) ?? null
    }
    if (!files.includes('SKILL.md')) return null
    if (files.length > 1) return (await lstat(join(folder, 'SKILL.md'))).isFile() ? { action: 'select' } : null
    const file = await readSkillDocument(name, signal)
    if (!file) return null
    // Even a small UTF-8 file can exceed the apply limit once JSON escapes it.
    const bytes = Buffer.byteLength(JSON.stringify({ kind: 'skill', name, data: file.text }))
    if (bytes > maxEntryBytes) return { action: 'select' }
    return compact ? { action: 'file', digest: file.digest } : file.text
  } catch {
    signal.throwIfAborted()
    return null
  }
}

/** Older desktops receive the original one-shot payload without a catalog header. */
export async function exportRemoteSync(signal = new AbortController().signal) {
  const items = await syncInventory(signal)
  for (const item of items) {
    signal.throwIfAborted()
    if (item.kind === 'skill') item.data = await skillExport(item.name, false, signal)
  }
  signal.throwIfAborted()
  return items
}

export async function exportSyncPage(cursor: string, signal: AbortSignal) {
  const position = SYNC_CATALOG_CURSOR.exec(cursor)
  if (!position && cursor !== '1') throw new Error('Invalid sync cursor')
  const inventory = await syncInventory(signal)
  // Bind offsets to the ordered inventory. Read skill contents only for this
  // page, then require the same digest again when a document is selected.
  const revision = createHash('sha256').update(JSON.stringify(inventory)).digest('hex')
  const start = position ? Number(position[2]) : 0
  if (position && (position[1] !== revision || start >= inventory.length)) throw new Error('Sync inventory changed')
  const items: RemoteSyncEntry[] = []
  let used = 0
  for (const item of inventory.slice(start, start + SYNC_CATALOG_PAGE_SIZE)) {
    signal.throwIfAborted()
    if (item.kind === 'skill') item.data = await skillExport(item.name, true, signal)
    let size = Buffer.byteLength(JSON.stringify(item))
    if (size > maxEntryBytes) {
      item.data = null
      size = Buffer.byteLength(JSON.stringify(item))
    }
    if (used + size > maxPageBytes) break
    used += size
    items.push(item)
  }
  signal.throwIfAborted()
  const end = start + items.length
  const next = end < inventory.length ? revision + ':' + end : undefined
  return { catalog: 1, revision, total: inventory.length, items, next }
}

async function syncSkill(
  name: string, data: unknown, apply: boolean, signal: AbortSignal, isCurrent?: () => boolean,
): Promise<RemoteSyncStatus> {
  if (!portableSkillName(name)) return 'unsupported'
  const root = getMarketSkillsDir()
  if ((await lstat(root).catch(() => null))?.isSymbolicLink()) return 'unsupported'
  const target = join(root, name)
  const meta = parseMarketMeta(data)
  if (meta) {
    if (sanitizeDirName(meta.slug) !== name || (meta.source === 'clawhub' && !meta.owner) ||
        (meta.version !== undefined && !meta.version.trim())) return 'unsupported'
  } else if (typeof data !== 'string' || !data.trim() || Buffer.byteLength(data) > 512 * 1024) {
    return 'unsupported'
  }
  try {
    await lstat(target)
    return 'conflict'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await assertNoPendingSkillReplacement(root, name)
  const { assertNoPendingMarketRemoval, withInstallationLock } = await import('./market/installationIdentity.js')
  await assertNoPendingMarketRemoval(name)
  const current = () => getMarketSkillsDir() === root && isCurrent?.() !== false
  signal.throwIfAborted()
  if (!current()) return 'failed'
  if (!apply) return 'ready'
  if (meta) {
    const { installMarketSkill } = await import('./market/installService.js')
    signal.throwIfAborted()
    await installMarketSkill(meta.source, meta.slug, meta.owner, signal, { expectedVersion: meta.version, isCurrent: current })
    return 'added'
  }
  return withInstallationLock<RemoteSyncStatus>(name.toLowerCase(), async () => {
    const { clearSkillCaches } = await import('../../skills/loadSkillsDir.js')
    signal.throwIfAborted()
    if (!current()) return 'failed'
    await mkdir(root, { recursive: true, mode: 0o700 })
    signal.throwIfAborted()
    try {
      await mkdir(target, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'conflict'
      throw error
    }
    const temporary = join(target, '.' + randomUUID())
    let published = false
    try {
      await writeFile(temporary, data as string, { flag: 'wx', mode: 0o600, signal })
      await assertNoPendingSkillReplacement(root, name)
      signal.throwIfAborted()
      if (!current()) return 'failed'
      assertHeld()
      await link(temporary, join(target, 'SKILL.md'))
      published = true
      clearSkillCaches()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'conflict'
      throw error
    } finally {
      await unlink(temporary).catch(() => {})
      // An external writer can populate the new directory before publication.
      if (!published) await rmdir(target).catch(() => {})
    }
    return 'added'
  }, 'sync', signal)
}

async function syncOne(
  apply: boolean, item: RemoteSyncEntry, signal: AbortSignal, extensions?: AbortSignal,
  isCurrent?: () => boolean,
): Promise<RemoteSyncStatus> {
  const { kind, data, name } = item
  if (kind === 'settings') {
    const settings = normalizeJsonObject(data)
    if (!settings || !validateRemoteSettingsPatch(settings)) return 'unsupported'
    if (!apply) return 'ready'
    const { saveUserSettings } = await import('../api/settings.js')
    signal.throwIfAborted()
    await saveUserSettings(settings, update => replaceSnapshot({
      ...update,
      beforePublish() {
        if (isCurrent?.() === false) throw new Error('Settings import target changed')
      },
    }, signal))
    return 'added'
  }
  if (kind === 'provider') {
    const input = CreateProviderSchema.safeParse(data)
    if (!input.success || input.data.name !== name) return 'unsupported'
    const provider = portableProvider({ ...input.data, id: '' })
    if (!provider) return 'unsupported'
    const { ProviderService } = await import('./providerService.js')
    const service = new ProviderService()
    if (!apply) {
      const { providers } = await service.listProviders()
      return providers.some(it => it.name.trim() === name) ? 'conflict' : 'ready'
    }
    signal.throwIfAborted()
    const imported = await service.importProviders([provider], signal, { skipExistingNames: true, isCurrent })
    return imported.length ? 'added' : 'conflict'
  }
  if (!extensions || extensions.aborted) return 'unsupported'
  const allowed = AbortSignal.any([signal, extensions])
  if (kind === 'skill') return syncSkill(name, data, apply, allowed, isCurrent)
  if (!portableName.test(name) || !portableMcp(data)) return 'unsupported'
  const { importMcpServers } = await import('../api/mcpImport.js')
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
  allowed.throwIfAborted()
  const canWrite = () => {
    try {
      return !allowed.aborted && isCurrent?.() !== false
    } catch {
      return false
    }
  }
  const result = await importMcpServers(apply ? 'apply' : 'preview', {
    scope: 'user', config: { mcpServers: { [name]: data } },
  }, async (_, config, cwd) => {
    const ready = 'command' in config && (await inspectMcpHostCommand(config.command, cwd)).ok
    return ready && canWrite()
  }, canWrite)
  const { items } = await result.json() as { items: { status: string }[] }
  switch (items[0]?.status) {
    case 'add': return 'ready'
    case 'added': return 'added'
    case 'conflict': return 'conflict'
    case 'invalid': return 'unsupported'
    default: return 'failed'
  }
}

// Each explicit apply is checked against the latest destination even after another import.
let pending = Promise.resolve()
export async function applyRemoteSync(
  apply: boolean, input: unknown, signal: AbortSignal, extensions?: AbortSignal, isCurrent?: () => boolean,
) {
  const item = entry.parse(input)
  const run = async () => {
    signal.throwIfAborted()
    if (isCurrent?.() === false) return { status: 'failed' as const }
    if (item.kind === 'mcp' && item.data && typeof item.data === 'object' && 'action' in item.data) {
      if (!extensions || extensions.aborted) return { status: 'unsupported' as const }
      const { syncRemoteMcp } = await import('./remoteHostMcpSync.js')
      return syncRemoteMcp(apply, item.name, item.data, AbortSignal.any([signal, extensions]), extensions)
        .catch(() => ({ status: 'failed' as const }))
    }
    if (item.kind === 'skill' && item.data && typeof item.data === 'object' && 'action' in item.data) {
      if (!extensions || extensions.aborted || (input as RemoteSyncEntry).name !== item.name) {
        return { status: 'unsupported' as const }
      }
      return syncSkillBundle(item.name, item.data, apply, AbortSignal.any([signal, extensions]), extensions, isCurrent)
        .catch(() => ({ status: 'failed' as const }))
    }
    const status = await syncOne(apply, item, signal, extensions, isCurrent).catch(() => 'failed' as const)
    return { status }
  }
  if (!apply) return run()
  const result = pending.then(run)
  pending = result.then(() => {}, () => {})
  return result
}
