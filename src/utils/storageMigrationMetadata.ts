import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { applyEdits, visit, type Edit } from 'jsonc-parser/lib/esm/main.js'
import { CONNECTORS } from '../services/connectors/catalog.js'
import type { ConnectorInstallation } from '../services/connectors/types.js'
import { renderNativeConnectorSkill } from '../services/connectors/nativeConnectorSkill.js'
import { LEGACY_CONNECTOR_MARKETPLACE, connectorPluginName } from '../services/connectors/pluginIdentity.js'
import { parseStorageRelocations } from './storageRelocations.js'
import { ECHOFLOW_INTERNAL_DIR, ECHOFLOW_MARKER_FILE, isEchoFlowOwnershipMarker, type StorageBinding } from './echoFlowConfigRoot.js'
import { LEGACY_INTERNAL_DIRNAMES } from '../shared/brandCompatibility.js'
import { decodeJsonText, parseStoredJson, preserveStoredNumber, stripBOM } from './jsonRead.js'

type JsonObject = Record<string, unknown>

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`)
  return value as JsonObject
}

function inside(root: string, candidate: string): boolean {
  const child = relative(root, candidate)
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

/** Never follow a staged descendant link when editing the copied metadata. */
async function assertStagedPath(stage: string, file: string): Promise<void> {
  const root = resolve(stage)
  const target = resolve(file)
  if (!inside(root, target)) throw new Error('Storage metadata path escaped staging directory')
  let current = root
  for (const segment of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, segment)
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink()) throw new Error('Linked storage metadata cannot be migrated')
      if (current === target && (!info.isFile() || info.nlink !== 1)) throw new Error('Storage metadata must be a regular independent file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }
}

async function optionalBytes(stage: string, file: string): Promise<Buffer | null> {
  await assertStagedPath(stage, file)
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

type Registry = { text: string; bom: boolean; encoding: 'utf8' | 'utf16le'; value: JsonObject }

async function readRegistry(stage: string, file: string): Promise<Registry | null> {
  const bytes = await optionalBytes(stage, file)
  if (bytes === null) return null
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8'
  const original = decodeJsonText(bytes, { preserveBOM: true })
  const text = stripBOM(original)
  return { text, bom: text !== original, encoding, value: object(parseStoredJson(text), 'storage metadata') }
}

// Startup applies settings after migration. Read the explicit override without
// applying environment changes or consulting any project configuration.
async function readPluginCacheOverride(root: string, file: string): Promise<string | undefined> {
  const bytes = await optionalBytes(root, join(root, file))
  if (!bytes) return
  try {
    const settings = object(parseStoredJson(decodeJsonText(bytes)), 'settings')
    if (settings.schemaVersion !== undefined && settings.schemaVersion !== 0 && settings.schemaVersion !== 1) return
    if (!settings.env) return
    const cache = object(settings.env, 'settings environment').CLAUDE_CODE_PLUGIN_CACHE_DIR
    if (typeof cache === 'string') return cache
  } catch {
    // Opaque or ambiguous settings cannot identify a managed registry.
    return
  }
}

/** Only path strings change. Re-serializing the registry would round unknown numeric IDs. */
async function saveRegistry(stage: string, file: string, { text, bom, encoding, value }: Registry): Promise<void> {
  const edits: Edit[] = []
  visit(text, {
    onLiteralValue(original, offset, length, _line, _column, path) {
      if (typeof original !== 'string') return
      let current: unknown = value
      for (const key of path()) current = (current as JsonObject)[key]
      if (current !== original) edits.push({ offset, length, content: JSON.stringify(current) })
    },
    onError() { throw new Error('Invalid storage metadata') },
  })
  if (edits.length) {
    const updated = (bom ? '\uFEFF' : '') + applyEdits(text, edits)
    await saveFile(stage, file, Buffer.from(updated, encoding))
  }
}

async function saveFile(stage: string, file: string, content: string | Buffer): Promise<void> {
  await assertStagedPath(stage, file)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { mode: 0o600, flush: true })
  await rename(temporary, file)
}

/** Transform only the private staged copy. Stored conversation bytes are never rewritten. */
export async function relocateManagedData(sourceDir: string, targetDir: string, stagedDir: string, options?: {
  internalDirectory: 'echoflow-code'
  sourceInternalDirectory?: (typeof LEGACY_INTERNAL_DIRNAMES)[number]
  internalOnly?: boolean
  selected?: StorageBinding
  writeRelocations?: boolean
}): Promise<void> {
  const source = resolve(sourceDir)
  const target = resolve(targetDir)
  const stage = resolve(stagedDir)
  const sourceRoots = [source]
  try {
    const canonical = await realpath(source)
    if (relative(source, canonical) !== '') sourceRoots.push(canonical)
  } catch (error) {
    // Offline recovery fixtures and metadata-only upgrades may no longer have
    // the old directory. The stored root still supplies its original mapping.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const rebase = (value: unknown): unknown => {
    if (typeof value !== 'string' || !isAbsolute(value)) return value
    const root = sourceRoots.find(candidate => inside(candidate, resolve(value)))
    if (!root) return value
    const child = relative(root, resolve(value))
    if (options?.internalOnly) return join(target, options.internalDirectory, child)
    if (options?.sourceInternalDirectory && (child === options.sourceInternalDirectory || child.startsWith(`${options.sourceInternalDirectory}${sep}`))) {
      return join(target, options.internalDirectory, relative(options.sourceInternalDirectory, child))
    }
    return join(target, child)
  }
  const stagedPath = (finalPath: string): string => {
    if (!inside(target, resolve(finalPath))) throw new Error('Managed connector path escaped migration target')
    return join(stage, relative(target, resolve(finalPath)))
  }
  const mappingPath = join(stage, options?.internalDirectory ?? LEGACY_INTERNAL_DIRNAMES[0], 'storage-relocations.json')
  const mappingBytes = await optionalBytes(stage, mappingPath)
  const mapping = parseStorageRelocations(mappingBytes === null
    ? { version: 1, previousRoots: [] }
    : parseStoredJson(decodeJsonText(mappingBytes), { reviver: preserveStoredNumber }))
  const roots = [...mapping.previousRoots, ...sourceRoots]
  const previousRoots: string[] = []
  for (const root of roots) {
    const normalized = resolve(root)
    if (!options && (inside(target, normalized) || inside(normalized, target))) {
      throw new Error('Previous storage root overlaps the migration target')
    }
    const comparable = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (!previousRoots.some(existing => (process.platform === 'win32' ? existing.toLowerCase() : existing) === comparable)) previousRoots.push(normalized)
  }

  const installations = new Map<string, { installation: ConnectorInstallation, version?: string }>()
  const connectorPath = join(stage, 'connectors', 'state.json')
  const connectorRegistry = await readRegistry(stage, connectorPath)
  if (connectorRegistry) {
    const connectorState = connectorRegistry.value
    if (connectorState.schemaVersion !== undefined && connectorState.schemaVersion !== 0 && connectorState.schemaVersion !== 1) {
      throw new Error('Unsupported connector state version')
    }
    const records = object(connectorState.connectors, 'connector records')
    for (const [id, value] of Object.entries(records)) {
      const record = object(value, 'connector record')
      if (!record.installation) continue
      const installation = object(record.installation, 'connector installation')
      if (typeof installation.directory !== 'string' || typeof installation.command !== 'string' ||
        !Array.isArray(installation.args) || !installation.args.every(arg => typeof arg === 'string')) {
        throw new Error('Invalid connector installation paths')
      }
      const env = object(installation.env, 'connector installation environment')
      installation.directory = rebase(installation.directory)
      installation.command = rebase(installation.command)
      installation.args = installation.args.map(rebase)
      for (const key of ['DWS_CONFIG_DIR', 'DWS_KEYCHAIN_DIR']) {
        if (env[key] !== undefined && typeof env[key] !== 'string') throw new Error('Invalid connector account path')
        if (env[key] !== undefined) env[key] = rebase(env[key])
      }
      installations.set(id, {
        installation: installation as ConnectorInstallation,
        version: typeof record.installedVersion === 'string' ? record.installedVersion : undefined,
      })
    }
    await saveRegistry(stage, connectorPath, connectorRegistry)
  }

  const pluginFolders = new Set(['plugins', 'cowork_plugins'])
  // In-place upgrades stage only the old namespace. The marker and user
  // settings stay at the selected root. Never consult another shared parent.
  const profile = options?.internalOnly ? target : stage
  const sameProfile = !options?.internalOnly || source === join(target, LEGACY_INTERNAL_DIRNAMES[0])
  const marker = sameProfile && await readRegistry(profile, join(profile, ECHOFLOW_MARKER_FILE))
  const selected = options?.internalOnly ? options.selected : undefined
  if (marker && isEchoFlowOwnershipMarker(marker.value, options?.internalOnly ? target : source, selected)) {
    const overrides = [
      process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR,
      await readPluginCacheOverride(profile, 'settings.json'),
      await readPluginCacheOverride(profile, 'cowork_settings.json'),
      await readPluginCacheOverride(stage, join(ECHOFLOW_INTERNAL_DIR, 'settings.json')),
    ]
    for (const configured of overrides) {
      if (!configured || configured.includes('\0')) continue
      // Use the loader's home expansion without initializing the plugin runtime.
      const cache = configured === '~' || configured.startsWith('~/') || configured.startsWith(`~${sep}`)
        ? homedir() + configured.slice(1) : configured
      const moved = rebase(cache)
      if (typeof moved !== 'string' || moved === cache || !inside(target, moved)) continue
      if (inside(join(target, ECHOFLOW_INTERNAL_DIR, 'migration-history'), moved)) continue
      pluginFolders.add(relative(target, moved))
    }
  }

  const ownedSkills = new Map<string, string>()
  for (const folder of pluginFolders) {
    const marketplacesPath = join(stage, folder, 'known_marketplaces.json')
    const marketplaces = await readRegistry(stage, marketplacesPath)
    let legacyMarketplaceOwned = false
    if (marketplaces) {
      for (const [name, value] of Object.entries(marketplaces.value)) {
        const entry = object(value, 'marketplace')
        if (typeof entry.installLocation !== 'string') throw new Error('Invalid marketplace install location')
        entry.installLocation = rebase(entry.installLocation)
        const location = object(entry.source, 'marketplace source')
        if (location.source === 'file' || location.source === 'directory') {
          if (typeof location.path !== 'string') throw new Error('Invalid local marketplace source')
          location.path = rebase(location.path)
        }
        if (name === LEGACY_CONNECTOR_MARKETPLACE && location.source === 'directory') {
          const managedMarketplace = join(target, 'connectors', 'marketplace')
          legacyMarketplaceOwned = resolve(entry.installLocation as string) === managedMarketplace && resolve(location.path as string) === managedMarketplace
        }
      }
      await saveRegistry(stage, marketplacesPath, marketplaces)
    }
    for (const filename of ['installed_plugins.json', 'installed_plugins_v2.json']) {
      const pluginsPath = join(stage, folder, filename)
      const registry = await readRegistry(stage, pluginsPath)
      if (!registry) continue
      const plugins = registry.value
      if (plugins.version !== undefined && plugins.version !== 1 && plugins.version !== 2) throw new Error('Unsupported installed plugins version')
      for (const [id, value] of Object.entries(object(plugins.plugins, 'installed plugins'))) {
        for (const item of Array.isArray(value) ? value : [value]) {
          const entry = object(item, 'installed plugin')
          if (typeof entry.installPath !== 'string') throw new Error('Invalid installed plugin path')
          entry.installPath = rebase(entry.installPath)
          const definition = CONNECTORS.find(def => def.pluginId === id || (
            legacyMarketplaceOwned && id === `${connectorPluginName(def)}@${LEGACY_CONNECTOR_MARKETPLACE}` &&
            inside(join(target, folder, 'cache', LEGACY_CONNECTOR_MARKETPLACE, connectorPluginName(def)), resolve(entry.installPath as string))
          ))
          if (definition && inside(target, resolve(entry.installPath as string))) {
            ownedSkills.set(join(entry.installPath as string, 'skills', `office-${definition.id}`, 'SKILL.md'), definition.id)
          }
        }
      }
      await saveRegistry(stage, pluginsPath, registry)
    }
  }
  for (const definition of CONNECTORS) {
    ownedSkills.set(join(target, 'connectors', 'marketplace', 'plugins', `office-${definition.id}`, 'skills', `office-${definition.id}`, 'SKILL.md'), definition.id)
  }
  for (const [finalPath, id] of ownedSkills) {
    const managed = installations.get(id)
    if (!managed || !inside(join(target, 'connectors'), resolve(managed.installation.directory))) continue
    const file = stagedPath(finalPath)
    await assertStagedPath(stage, file)
    try { await lstat(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const definition = CONNECTORS.find(def => def.id === id)!
    const version = managed.version ?? basename(managed.installation.directory).match(/^(.+)-(?:darwin|win32|linux)-(?:x64|arm64)$/)?.[1] ?? definition.version
    await saveFile(stage, file, renderNativeConnectorSkill({ ...definition, version }, managed.installation))
  }
  if (options?.writeRelocations !== false) await saveFile(stage, mappingPath, JSON.stringify({ ...mapping, previousRoots }, null, 2) + '\n')
}
