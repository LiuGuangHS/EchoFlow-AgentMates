import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { ProviderService, type ProviderProcessBinding } from '../services/providerService.js'
import { ManagedSettingsService } from '../services/managedSettingsService.js'
import { SettingsService } from '../services/settingsService.js'
import { readActiveProviderManagedEnv } from '../services/providerRuntimeEnv.js'
import { getImageGenerationRuntimeConfig } from '../../services/imageGeneration/config.js'
import { completeStorageMigration, recoverStorageMigration, type StorageMigrationResult } from '../../services/storageMigration'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../../utils/echoFlowConfigRoot'
import { decodeJsonText } from '../../utils/jsonRead.js'
import {
  CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
  ensurePersistentStorageUpgraded,
  resetPersistentStorageMigrationsForTests,
} from '../services/persistentStorageMigrations.js'
import { readEnvWithLegacy } from '../../shared/brandCompatibility.js'

let tempDir: string
let sandboxDir: string
let originalHome: string | undefined
let originalConfigDir: string | undefined
let fixtureHome: string

async function listFiles(dir: string) {
  try {
    return await fs.readdir(dir)
  } catch {
    return []
  }
}

describe('persistent storage upgrade migrations', () => {
  beforeEach(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmates-persistence-'))
    tempDir = path.join(sandboxDir, 'current')
    await fs.mkdir(tempDir)
    originalHome = process.env.HOME
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    // Historical shared HOME is a migration input, not part of the selected root.
    fixtureHome = path.join(sandboxDir, 'home')
    process.env.HOME = fixtureHome
    process.env.CLAUDE_CONFIG_DIR = tempDir
    resetPersistentStorageMigrationsForTests()
  })

  afterEach(async () => {
    resetPersistentStorageMigrationsForTests()
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    await fs.rm(sandboxDir, { recursive: true, force: true })
  })

  async function migrateLegacyInFixtureHome(): Promise<StorageMigrationResult> {
    await fs.writeFile(path.join(tempDir, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      const { executeStorageMigration } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../services/storageMigration.ts'))})
      const { resolveStorageBinding } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/echoFlowConfigRoot.ts'))})
      const { upgradePersistentStorageValue } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/persistentStorageMigrations.ts'))})
      console.log(JSON.stringify(await executeStorageMigration({
        binding: resolveStorageBinding(),
        sources: [{ directory: ${JSON.stringify(path.join(fixtureHome, '.claude', 'echoflow-code'))}, markerRoot: ${JSON.stringify(path.join(fixtureHome, '.claude'))}, destination: 'echoflow-code', ownership: 'legacy-internal' }],
        hooks: { assertQuiescent: async () => {}, upgradeJson: upgradePersistentStorageValue, platform: 'linux' },
      })))
    `], {
      env: { ...process.env, HOME: fixtureHome, CLAUDE_CONFIG_DIR: tempDir },
      stdout: 'pipe', stderr: 'pipe',
    })
    const output = await new Response(proc.stdout).text()
    const errors = await new Response(proc.stderr).text()
    expect(await proc.exited, errors).toBe(0)
    return JSON.parse(output)
  }

  test('imports a historical EchoFlow subtree through the shared transaction, preserving shared sentinels and original backups', async () => {
    const source = path.join(fixtureHome, '.claude', 'echoflow-code')
    await fs.mkdir(source, { recursive: true })
    const raw = JSON.stringify({ activeProviderId: 'old', futureRoot: 'keep', providers: [{
      id: 'old', presetId: 'custom', name: 'Old', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
      models: { main: 'model', haiku: '', sonnet: '', opus: '' }, futureProvider: true,
    }] })
    await fs.writeFile(path.join(source, 'providers.json'), raw)
    await fs.writeFile(path.join(source, 'settings.json'), JSON.stringify({ future: true, env: { UNKNOWN_ENV: 'keep' } }))
    await fs.writeFile(path.join(source, 'sentinel'), 'untouched')
    const shared = path.join(fixtureHome, '.claude', 'settings.json')
    await fs.writeFile(shared, 'shared sentinel')
    // Schema upgrades alone must never become a second legacy import owner.
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    const targetDir = path.join(tempDir, 'echoflow-code')
    expect(await fs.exists(path.join(targetDir, 'providers.json'))).toBe(false)
    const result = await migrateLegacyInFixtureHome()
    expect(result.state, result.issues.join('\n')).toBe('validation-required')
    const migrated = JSON.parse(await fs.readFile(path.join(targetDir, 'providers.json'), 'utf8'))
    expect(migrated.activeId).toBe('old')
    expect(migrated.futureRoot).toBe('keep')
    expect(migrated.providers[0].futureProvider).toBe(true)
    expect(await fs.readFile(path.join(source, 'providers.json'), 'utf8')).toBe(raw)
    expect(await fs.readFile(path.join(source, 'sentinel'), 'utf8')).toBe('untouched')
    expect(await fs.readFile(path.join(targetDir, 'migrations', result.id!, 'sources/0/providers.json'), 'utf8')).toBe(raw)
    const binding = resolveStorageBinding()
    expect((await completeStorageMigration(binding, result.id!, { assertQuiescent: async () => {} })).state).toBe('ready')
    expect(await fs.exists(source)).toBe(false)
    expect(await fs.readFile(path.join(targetDir, 'sentinel'), 'utf8')).toBe('untouched')
    expect(await fs.readFile(shared, 'utf8')).toBe('shared sentinel')
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).migratedEntries).toEqual([])
    expect((await recoverStorageMigration(binding, { assertQuiescent: async () => {} })).state).toBe('ready')
  })

  test('blocks a malformed target instead of silently replacing it from a historical source', async () => {
    const source = path.join(fixtureHome, '.claude', 'echoflow-code')
    const target = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(source, { recursive: true })
    await fs.mkdir(target, { recursive: true })
    const raw = JSON.stringify({ future: 'keep', env: { SENTINEL: 'source' } })
    await fs.writeFile(path.join(source, 'providers.json'), JSON.stringify({ activeId: null, providers: [] }))
    await fs.writeFile(path.join(source, 'settings.json'), raw)
    await fs.writeFile(path.join(target, 'settings.json'), '{broken-target')
    const result = await migrateLegacyInFixtureHome()
    expect(result.state).toBe('blocked')
    expect(await fs.readFile(path.join(target, 'settings.json'), 'utf8')).toBe('{broken-target')
    expect(await fs.readFile(path.join(source, 'settings.json'), 'utf8')).toBe(raw)
    expect(await fs.readFile(path.join(target, 'migrations', result.id!, 'sources/0/settings.json'), 'utf8')).toBe(raw)
  })

  test('retains valid targets and reports legacy conflicts and malformed source JSON', async () => {
    const source = path.join(fixtureHome, '.claude', 'echoflow-code')
    const target = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(source, { recursive: true })
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(path.join(source, 'providers.json'), '{broken')
    await fs.writeFile(path.join(source, 'settings.json'), JSON.stringify({ env: { SENTINEL: 'legacy' } }))
    const raw = JSON.stringify({ env: { SENTINEL: 'target' }, future: 'keep' })
    await fs.writeFile(path.join(target, 'settings.json'), raw)
    expect((await migrateLegacyInFixtureHome()).state).toBe('blocked')
    expect(await fs.readFile(path.join(source, 'providers.json'), 'utf8')).toBe('{broken')
    await fs.writeFile(path.join(source, 'providers.json'), JSON.stringify({ activeId: null, providers: [] }))
    const conflict = await migrateLegacyInFixtureHome()
    expect(conflict.state).toBe('blocked')
    expect(conflict.issues.some(value => value.includes('Conflicting') && value.includes('settings.json'))).toBe(true)
    expect(await fs.readFile(path.join(target, 'settings.json'), 'utf8')).toBe(raw)
    expect(await fs.readFile(path.join(source, 'settings.json'), 'utf8')).toBe('{"env":{"SENTINEL":"legacy"}}')
  })

  test('upgrades v6 image settings to an explicit protocol and preserves unknown fields on later edits', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, 'providers.json')
    await fs.mkdir(dir, { recursive: true })
    const fixture = {
      presetId: 'custom', name: 'Fixture', apiKey: 'fixture-key',
      baseUrl: 'https://images.example.test', apiFormat: 'anthropic',
      runtimeKind: 'anthropic_compatible', toolSearchEnabled: false,
      models: { main: 'chat-model', haiku: 'chat-model', sonnet: 'chat-model', opus: 'chat-model' },
    }
    const legacy = {
      schemaVersion: 6, activeId: 'legacy', futureRoot: { keep: true },
      officialProviderModels: {},
      providerOrder: ['legacy', 'native', 'future', 'claude-official', 'openai-official', 'grok-official'],
      providers: [
        { ...fixture, id: 'legacy', futureProvider: 'keep', imageGeneration: { model: 'image-model', futureImage: { keep: true } } },
        { ...fixture, id: 'native', imageGeneration: { model: 'gemini-image', protocol: 'gemini_native' } },
        { ...fixture, id: 'future', imageGeneration: { model: 'future-image', protocol: 'future_protocol' } },
      ],
    }
    await fs.writeFile(file, JSON.stringify(legacy))
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated.schemaVersion).toBeGreaterThan(6)
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers[0].imageGeneration).toEqual({ ...legacy.providers[0]!.imageGeneration, protocol: 'openai_images' })
    expect(migrated.providers[1].imageGeneration.protocol).toBe('gemini_native')
    expect(migrated.providers[2].imageGeneration.protocol).toBe('future_protocol')
    const backups = (await listFiles(dir)).filter(name => name.startsWith('providers.json.bak-before-migration-'))
    expect(backups).toHaveLength(1)
    expect(JSON.parse(await fs.readFile(path.join(dir, backups[0]!), 'utf8'))).toEqual(legacy)
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).migratedEntries).toEqual([])
    const service = new ProviderService()
    await service.updateProvider('legacy', { name: 'Renamed' })
    const rewritten = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(rewritten.futureRoot).toEqual({ keep: true })
    expect(rewritten.providers[0].futureProvider).toBe('keep')
    expect(rewritten.providers[0].imageGeneration.futureImage).toEqual({ keep: true })
    await service.activateProvider('future')
    const env = readActiveProviderManagedEnv(tempDir)
    if (!env) throw new Error('Missing environment for the activated provider')
    expect(readEnvWithLegacy(env, 'IMAGE_PROTOCOL')).toBe('future_protocol')
    expect(getImageGenerationRuntimeConfig(env)).toBeNull()
  })

  test.each([
    [undefined, 'Legacy token provider'],
    ['', 'Legacy token provider'],
    ['   ', 'Legacy token provider'],
    ['Saved token name', 'Saved token name'],
  ])('upgrades a legacy EchoFlow credential source with tokenName %p and keeps the provider readable', async (tokenName, expectedName) => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, 'providers.json')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 9,
      activeId: 'legacy-token-provider',
      providers: [{
        id: 'legacy-token-provider', presetId: 'custom', name: 'Legacy token provider',
        apiKey: 'fixture-key', baseUrl: 'https://example.test',
        models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
        credentialSource: { kind: 'echoflow-token', endpoint: 'dedicated', tokenId: 'token-123', tokenName, futureSource: { keep: true } },
      }],
      providerOrder: ['legacy-token-provider'], officialProviderModels: {},
    }))

    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers[0].credentialSource).toEqual({
      kind: 'echoflow-token', endpoint: 'dedicated', tokenId: 'token-123', tokenName: expectedName, futureSource: { keep: true },
    })
    const service = new ProviderService()
    const { providers } = await service.listProviders()
    expect(providers).toHaveLength(1)
    expect(providers[0]?.credentialSource).toMatchObject({ kind: 'echoflow-token', tokenName: expectedName })
    await service.updateProvider('legacy-token-provider', { name: 'Renamed token provider' })
    const rewritten = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(rewritten.providers[0].credentialSource.tokenName).toBe(expectedName)
  })

  test('upgrades the provider index v9 fixture and preserves its existing provider data', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, 'providers.json')
    await fs.mkdir(dir, { recursive: true })
    const legacy = {
      schemaVersion: 9,
      activeId: null,
      providers: [{
        id: 'legacy', presetId: 'custom', name: 'Legacy', apiKey: 'fixture-key',
        baseUrl: 'https://example.test', apiFormat: 'anthropic',
        runtimeKind: 'anthropic_compatible', toolSearchEnabled: false,
        models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
      }],
      providerOrder: ['legacy', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      officialProviderModels: {},
    }
    await fs.writeFile(file, JSON.stringify(legacy))

    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers).toEqual(legacy.providers)
    expect(JSON.parse(await fs.readFile(path.join(dir, (await listFiles(dir)).find(name => name.startsWith('providers.json.bak-before-migration-'))!), 'utf8'))).toEqual(legacy)
  })

  test('upgrades legacy team preferences on read and preserves the original settings on save', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const managedDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(managedDir, { recursive: true })
    const legacy = {
      env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', LEGACY_OTHER_ENV: 'preserved' },
      unknownFuturePreference: { keep: true },
    }
    const original = JSON.stringify(legacy)
    await fs.writeFile(userPath, original)
    await fs.writeFile(path.join(managedDir, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0' },
    }))
    const service = new SettingsService()
    expect(await service.getAgentTeamsEnabled()).toBe(false)
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
    await service.updateUserSettings({ agentTeamsEnabled: true })
    expect(await new SettingsService().getAgentTeamsEnabled()).toBe(true)
    expect(JSON.parse(await fs.readFile(userPath, 'utf-8'))).toEqual({ ...legacy, agentTeamsEnabled: true })
    await service.updateUserSettings({ agentTeamsEnabled: false })
    expect(await new SettingsService().getAgentTeamsEnabled()).toBe(false)
  })

  test('upgrades the legacy lean mode preference on read without rewriting shared user settings', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const legacy = {
      env: { UNKNOWN_ENV: 'preserved' },
      updateProxy: { mode: 'manual', url: 'http://127.0.0.1:7890' },
      unknownFuturePreference: { keep: true },
    }
    const original = JSON.stringify(legacy)
    await fs.writeFile(userPath, original)
    const service = new SettingsService()

    expect(await service.getLeanModeEnabled()).toBe(false)
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
    await service.updateUserSettings({ leanModeEnabled: false })

    expect(await new SettingsService().getLeanModeEnabled()).toBe(false)
    expect(JSON.parse(await fs.readFile(userPath, 'utf-8'))).toEqual({ ...legacy, leanModeEnabled: false })
    await service.updateUserSettings({ leanModeEnabled: true })
    expect(await new SettingsService().getLeanModeEnabled()).toBe(true)
  })

  test('rejects a non-boolean lean mode choice without changing the settings file', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const original = JSON.stringify({ leanModeEnabled: false, unknownFuturePreference: 'keep' })
    await fs.writeFile(userPath, original)

    await expect(new SettingsService().updateUserSettings({ leanModeEnabled: 'false' })).rejects.toThrow('leanModeEnabled must be a boolean')
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
  })

  test('upgrades the legacy automatic update preference on read without rewriting shared user settings', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const legacy = {
      env: { UNKNOWN_ENV: 'preserved' },
      updateProxy: { mode: 'manual', url: 'http://127.0.0.1:7890' },
      unknownFuturePreference: { keep: true },
    }
    const original = JSON.stringify(legacy)
    await fs.writeFile(userPath, original)
    const service = new SettingsService()

    expect(await service.getAutoUpdateEnabled()).toBe(true)
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
    await service.updateUserSettings({ autoUpdateEnabled: false })

    expect(await new SettingsService().getAutoUpdateEnabled()).toBe(false)
    expect(JSON.parse(await fs.readFile(userPath, 'utf-8'))).toEqual({ ...legacy, autoUpdateEnabled: false })
    await service.updateUserSettings({ autoUpdateEnabled: true })
    expect(await new SettingsService().getAutoUpdateEnabled()).toBe(true)
  })

  test('rejects a non-boolean automatic update choice without changing the settings file', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const original = JSON.stringify({ autoUpdateEnabled: false, unknownFuturePreference: 'keep' })
    await fs.writeFile(userPath, original)

    await expect(new SettingsService().updateUserSettings({ autoUpdateEnabled: 'false' })).rejects.toThrow('autoUpdateEnabled must be a boolean')
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
  })

  test('旧配置读取为不限，保存并发上限再恢复不限时保留未知设置', async () => {
    const userPath = path.join(tempDir, 'settings.json')
    const legacy = {
      env: { UNKNOWN_ENV: 'preserved' },
      unknownFuturePreference: { keep: true },
    }
    const original = JSON.stringify(legacy)
    await fs.writeFile(userPath, original)
    const service = new SettingsService()

    expect(await service.getMaxConcurrentSubagents()).toBeNull()
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
    for (const limit of [3, 1, null]) {
      await service.updateUserSettings({ maxConcurrentSubagents: limit })
      expect(await new SettingsService().getMaxConcurrentSubagents()).toBe(limit)
      expect(JSON.parse(await fs.readFile(userPath, 'utf-8'))).toEqual({ ...legacy, maxConcurrentSubagents: limit })
    }
  })

  test.each([0, -1, 1.5, '3', false, Number.MAX_SAFE_INTEGER + 1])('拒绝非法并发上限 %j 且不改写旧设置', async value => {
    const userPath = path.join(tempDir, 'settings.json')
    const original = JSON.stringify({ maxConcurrentSubagents: 2, unknownFuturePreference: 'keep' })
    await fs.writeFile(userPath, original)

    await expect(new SettingsService().updateUserSettings({ maxConcurrentSubagents: value })).rejects.toThrow(
      'maxConcurrentSubagents must be null or a positive safe integer',
    )
    expect(await fs.readFile(userPath, 'utf-8')).toBe(original)
  })

  test('migrates legacy providers index and writes a backup before changing it', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        activeProviderId: 'provider-1',
        rootFutureField: { keep: true },
        providers: [{
          id: 'provider-1',
          presetId: 'custom',
          name: 'Legacy Provider',
          apiKey: 'token',
          baseUrl: 'https://example.test',
          models: { main: 'model-main', haiku: '', sonnet: '', opus: '' },
          extraFutureField: 'keep-me',
        }],
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('echoflow-code/providers.json')

    const migrated = JSON.parse(await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8')) as {
      schemaVersion?: number
      activeId?: string | null
      activeProviderId?: string
      providerOrder?: string[]
      rootFutureField?: unknown
      providers?: Array<Record<string, unknown>>
    }
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.activeId).toBe('provider-1')
    expect(migrated.providerOrder).toEqual(['provider-1', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account'])
    expect(migrated.activeProviderId).toBeUndefined()
    expect(migrated.rootFutureField).toEqual({ keep: true })
    expect(migrated.providers?.[0]?.extraFutureField).toBe('keep-me')

    const backups = (await listFiles(internalDir)).filter((file) => file.startsWith('providers.json.bak-before-migration-'))
    expect(backups.length).toBe(1)

    const service = new ProviderService()
    const { providers, activeId } = await service.listProviders()
    expect(providers).toHaveLength(1)
    expect(activeId).toBe('provider-1')

    await service.updateProvider('provider-1', { name: 'Renamed Provider' })
    const rewritten = JSON.parse(await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8')) as {
      rootFutureField?: unknown
      providers?: Array<Record<string, unknown>>
    }
    expect(rewritten.rootFutureField).toEqual({ keep: true })
    expect(rewritten.providers?.[0]?.extraFutureField).toBe('keep-me')
  })

  test('keeps DeepSeek Account active and its model mapping across a provider index upgrade', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: 4,
        activeId: 'deepseek-account',
        providers: [],
        providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
        officialProviderModels: {
          'deepseek-account': {
            main: 'deepseek-v4-flash',
            haiku: 'deepseek-v4-flash',
            sonnet: 'deepseek-v4-flash',
            opus: 'deepseek-v4-flash',
          },
        },
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    const migrated = JSON.parse(
      await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'),
    ) as {
      activeId: string | null
      officialProviderModels: Record<string, { main: string }>
    }
    // Falling back to null here silently switched the user to Claude Official
    // on the next start while the managed env still pointed at DeepSeek.
    expect(migrated.activeId).toBe('deepseek-account')
    expect(migrated.officialProviderModels['deepseek-account']?.main).toBe('deepseek-flash')
  })

  test('points a saved DeepSeek Account mapping at the flash model the account lists', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    const savedMapping = {
      main: 'deepseek-v4-pro[1m]',
      haiku: 'deepseek-v4-flash',
      sonnet: ' deepseek-v4-flash ',
      opus: 'deepseek-v4-pro[1m]',
      futureSlot: 'keep-me',
    }
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: 7,
        activeId: 'deepseek-account',
        providers: [],
        officialProviderModels: {
          'deepseek-account': savedMapping,
          // Only the account mapping moves to the account's listed flash model.
          'openai-official': {
            main: 'deepseek-v4-flash',
            haiku: 'deepseek-v4-flash',
            sonnet: 'deepseek-v4-flash',
            opus: 'deepseek-v4-flash',
          },
        },
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('echoflow-code/providers.json')
    const migrated = JSON.parse(
      await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'),
    ) as {
      schemaVersion: number
      officialProviderModels: Record<string, Record<string, string>>
    }
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.officialProviderModels['deepseek-account']).toEqual({
      main: 'deepseek-v4-pro[1m]',
      haiku: 'deepseek-flash',
      sonnet: 'deepseek-flash',
      opus: 'deepseek-v4-pro[1m]',
      futureSlot: 'keep-me',
    })
    expect(migrated.officialProviderModels['openai-official']?.haiku).toBe('deepseek-v4-flash')
    const backups = (await fs.readdir(internalDir)).filter((name) =>
      name.startsWith('providers.json.bak-before-migration-'))
    expect(backups).toHaveLength(1)
    expect(JSON.parse(await fs.readFile(path.join(internalDir, backups[0]!), 'utf-8'))
      .officialProviderModels['deepseek-account']).toEqual(savedMapping)
  })

  test('leaves a DeepSeek Account mapping saved under the current schema as the user chose it', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    const current = {
      schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
      activeId: 'deepseek-account',
      providers: [],
      providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      officialProviderModels: {
        'deepseek-account': {
          main: 'deepseek-v4-flash',
          haiku: 'deepseek-v4-flash',
          sonnet: 'deepseek-v4-flash',
          opus: 'deepseek-v4-flash',
        },
      },
    }
    await fs.writeFile(path.join(internalDir, 'providers.json'), JSON.stringify(current, null, 2), 'utf-8')

    const report = await ensurePersistentStorageUpgraded()

    expect(report.migratedEntries).not.toContain('echoflow-code/providers.json')
    expect(JSON.parse(await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'))).toEqual(current)
  })

  test('upgrades a version 2 provider fixture without inventing image credentials', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: 2,
        activeId: 'provider-v2',
        providers: [{
          id: 'provider-v2',
          presetId: 'custom',
          name: 'Version 2 Provider',
          apiKey: 'chat-token',
          baseUrl: 'https://v2.example.test',
          apiFormat: 'anthropic',
          models: {
            main: 'chat-model',
            haiku: 'chat-model',
            sonnet: 'chat-model',
            opus: 'chat-model',
          },
          futureField: { preserved: true },
        }],
        providerOrder: ['provider-v2', 'claude-official', 'openai-official', 'grok-official'],
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    const migrated = JSON.parse(
      await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'),
    ) as { schemaVersion: number; providers: Array<Record<string, unknown>> }
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers[0]?.imageGeneration).toBeUndefined()
    expect(migrated.providers[0]?.futureField).toEqual({ preserved: true })
  })

  test('turns legacy default Tool Search on into a safe opt-out during upgrade', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: 3,
        activeId: 'provider-v3',
        providers: [{
          id: 'provider-v3',
          presetId: 'custom',
          name: 'Version 3 Provider',
          apiKey: 'chat-token',
          baseUrl: 'https://v3.example.test',
          apiFormat: 'anthropic',
          toolSearchEnabled: true,
          models: {
            main: 'chat-model',
            haiku: 'chat-model',
            sonnet: 'chat-model',
            opus: 'chat-model',
          },
          futureField: { preserved: true },
        }],
        providerOrder: ['provider-v3', 'claude-official', 'openai-official', 'grok-official'],
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('echoflow-code/providers.json')
    const migrated = JSON.parse(
      await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'),
    ) as { schemaVersion: number; providers: Array<Record<string, unknown>> }
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers[0]?.toolSearchEnabled).toBe(false)
    expect(migrated.providers[0]?.futureField).toEqual({ preserved: true })
  })

  test('preserves Tool Search after explicit opt-in on the current provider schema', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
        activeId: 'provider-current',
        providers: [{
          id: 'provider-current',
          presetId: 'custom',
          name: 'Current Provider',
          apiKey: 'chat-token',
          baseUrl: 'https://current.example.test',
          apiFormat: 'anthropic',
          toolSearchEnabled: true,
          models: {
            main: 'chat-model',
            haiku: 'chat-model',
            sonnet: 'chat-model',
            opus: 'chat-model',
          },
        }],
        providerOrder: ['provider-current', 'claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
        officialProviderModels: {},
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).not.toContain('echoflow-code/providers.json')
    const current = JSON.parse(
      await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8'),
    ) as { providers: Array<Record<string, unknown>> }
    expect(current.providers[0]?.toolSearchEnabled).toBe(true)
  })

  test('does not import another product root provider configuration', async () => {
    const foreignDir = path.join(tempDir, 'cc-haha')
    await fs.mkdir(foreignDir, { recursive: true })
    const foreign = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'foreign-fake-token' }, sentinel: true })
    await fs.writeFile(path.join(foreignDir, 'settings.json'), foreign)
    await fs.writeFile(
      path.join(tempDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        activeModel: 'legacy-sonnet',
        providers: [{
          id: 'legacy-provider',
          name: 'Legacy Root Provider',
          baseUrl: 'https://legacy.example.test',
          apiKey: 'legacy-token',
          models: [
            { id: 'legacy-haiku', name: 'Legacy Haiku' },
            { id: 'legacy-sonnet', name: 'Legacy Sonnet' },
          ],
          isActive: true,
          createdAt: 1,
          updatedAt: 2,
          notes: 'keep note',
        }],
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toEqual([])
    expect(await fs.exists(path.join(tempDir, 'echoflow-code', 'providers.json'))).toBe(false)
    expect(await fs.exists(path.join(tempDir, 'echoflow-code', 'settings.json'))).toBe(false)
    expect(await fs.readFile(path.join(foreignDir, 'settings.json'), 'utf8')).toBe(foreign)
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'providers.json'), 'utf-8'))).toMatchObject({
      version: 1,
      activeModel: 'legacy-sonnet',
    })

    const { providers, activeId } = await new ProviderService().listProviders()
    expect(activeId).toBeNull()
    expect(providers).toEqual([])
  })

  test('does not overwrite current cc-haha provider storage with a legacy root config', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(tempDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        activeModel: 'legacy-model',
        providers: [{
          id: 'legacy-provider',
          name: 'Legacy Root Provider',
          baseUrl: 'https://legacy.example.test',
          apiKey: 'legacy-token',
          models: [{ id: 'legacy-model' }],
          isActive: true,
        }],
      }, null, 2),
      'utf-8',
    )
    await fs.writeFile(
      path.join(internalDir, 'providers.json'),
      JSON.stringify({
        schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
        activeId: null,
        providers: [],
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).not.toContain('providers.json -> echoflow-code/providers.json')
    const current = JSON.parse(await fs.readFile(path.join(internalDir, 'providers.json'), 'utf-8')) as {
      activeId?: string | null
      providerOrder?: string[]
      providers?: unknown[]
    }
    expect(current.activeId).toBeNull()
    expect(current.providerOrder).toEqual(['claude-official', 'openai-official', 'grok-official', 'deepseek-account'])
    expect(current.providers).toEqual([])
  })

  test('does not write repo-owned schema metadata into shared user settings', async () => {
    await fs.writeFile(
      path.join(tempDir, 'settings.json'),
      JSON.stringify({
        defaultMode: 'acceptEdits',
        userOwnedFutureField: { nested: true },
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    const settings = JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf-8')) as Record<string, unknown>
    expect(settings.schemaVersion).toBeUndefined()
    expect(settings.userOwnedFutureField).toEqual({ nested: true })
  })

  test.each([
    { schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION + 1, providers: { newer: true } },
    { schemaVersion: '1', providers: [] },
    { schemaVersion: null, providers: [] },
    { schemaVersion: -1, providers: [] },
    { schemaVersion: 1.5, providers: [] },
  ])('preserves a provider schema introduced after startup, including new shapes: %j', async saved => {
    const service = new ProviderService()
    await service.listProviders()
    const file = path.join(tempDir, 'echoflow-code', 'providers.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    const original = JSON.stringify({ ...saved, custom: true })
    await fs.writeFile(file, original)
    await expect(service.listProviders()).rejects.toThrow(/unsupported/i)
    await expect(service.reorderProviders([])).rejects.toThrow(/unsupported/i)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
    expect((await listFiles(path.dirname(file))).filter(name => name.startsWith('providers.json'))).toEqual(['providers.json'])
  })

  test.each([CURRENT_PROVIDER_INDEX_SCHEMA_VERSION, CURRENT_PROVIDER_INDEX_SCHEMA_VERSION + 1])(
    'a concurrent provider replacement at schema %i survives an already staged write', async schemaVersion => {
      const service = new ProviderService()
      await service.listProviders()
      const file = path.join(tempDir, 'echoflow-code', 'providers.json')
      const original = JSON.stringify({ schemaVersion, activeId: null, providers: [], extension: 'new' })
      const write = fs.writeFile
      const intercept = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        await write(...args)
        if (String(args[0]).startsWith(file + '.tmp.')) await write(file, original)
      })
      try {
        await expect(service.addProvider({
          presetId: 'custom', name: 'Fixture', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
          apiFormat: 'anthropic', models: { main: 'model', haiku: '', sonnet: '', opus: '' },
        })).rejects.toThrow(/changed|unsupported/i)
      } finally { intercept.mockRestore() }
      expect(await fs.readFile(file, 'utf8')).toBe(original)
      expect((await listFiles(path.dirname(file))).filter(name => name.startsWith('providers.json'))).toEqual(['providers.json'])
      if (schemaVersion === CURRENT_PROVIDER_INDEX_SCHEMA_VERSION) {
        await service.reorderProviders([])
        expect(JSON.parse(await fs.readFile(file, 'utf8')).extension).toBe('new')
      }
    },
  )

  const fixtureModels = { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' }
  test.each(['settings.json', 'providers.json'])(
    'a failed migration of %s fences the dependent service until recovery succeeds', async name => {
      const dir = path.join(tempDir, 'echoflow-code')
      await fs.mkdir(dir, { recursive: true })
      const file = path.join(dir, name)
      const service = new ProviderService()
      const legacy = name === 'settings.json' ? '{"env":' : JSON.stringify({
        schemaVersion: 9,
        providers: [
          { id: 'valid', name: 'Legacy', baseUrl: 'http://127.0.0.1', presetId: 'custom', apiKey: 'fake', models: fixtureModels },
          { id: 'incomplete', extension: true },
        ],
      })
      await fs.writeFile(file, legacy)
      const write = fs.writeFile
      const failBackup = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        if (String(args[0]).startsWith(file + '.bak-') || String(args[0]).startsWith(file + '.invalid-')) {
          throw new Error('fixture backup unavailable')
        }
        return write(...args)
      })
      const change = async () => {
        if (name === 'settings.json') {
          await service.getManagedSettings()
          await service.updateManagedSettings({ model: 'edited' })
        } else {
          await service.updateProvider('valid', { name: 'edited' })
        }
      }
      try {
        expect((await ensurePersistentStorageUpgraded()).failures).toHaveLength(1)
        await expect(change()).rejects.toThrow(/migration|backup/i)
        expect(await fs.readFile(file, 'utf8')).toBe(legacy)
        expect((await listFiles(dir)).filter(entry => entry.startsWith(name))).toEqual([name])
      } finally { failBackup.mockRestore() }
      await change()
      const copy = (await listFiles(dir)).find(entry => entry.startsWith(name + '.bak-') || entry.startsWith(name + '.invalid-'))
      expect(await fs.readFile(path.join(dir, copy!), 'utf8')).toBe(legacy)
      expect(await fs.readFile(file, 'utf8')).toContain('edited')
    },
  )

  test('preserves PowerShell JSON fields on provider migration and subsequent settings edits', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'providers.json'), '\uFEFF{"providers":[],"custom":"index"}')
    await fs.writeFile(path.join(dir, 'settings.json'), '\uFEFF{"custom":"managed"}')
    await fs.writeFile(path.join(tempDir, 'settings.json'), '\uFEFF{"custom":"user"}')
    const service = new ProviderService()
    await createFixtureProvider(service)
    await service.updateManagedSettings({ model: 'edited' })
    await new SettingsService().updateUserSettings({ model: 'edited' })
    expect(JSON.parse(await fs.readFile(path.join(dir, 'providers.json'), 'utf8')).custom).toBe('index')
    expect((await service.getManagedSettings()).custom).toBe('managed')
    expect((await new SettingsService().getUserSettings()).custom).toBe('user')
    expect((await fs.readdir(dir)).some(name => name.includes('.invalid-'))).toBe(false)
    expect((await fs.readdir(tempDir)).some(name => name.includes('.invalid-'))).toBe(false)
  })

  test.each(['user', 'managed', 'index'])('PowerShell UTF-16LE survives %s startup and subsequent edits', async scope => {
    const dir = scope === 'user' ? tempDir : path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, scope === 'index' ? 'providers.json' : 'settings.json')
    const custom = { label: '原始偏好 📂 \uFFFD' }
    const original = { ...(scope === 'index' && { providers: [] }), custom }
    const bytes = Buffer.from('\uFEFF' + JSON.stringify(original), 'utf16le')
    await fs.writeFile(file, bytes)

    const service = new ProviderService()
    if (scope === 'index') await createFixtureProvider(service)
    if (scope === 'managed') await service.updateManagedSettings({ model: 'edited' })
    if (scope === 'user') await new SettingsService().updateUserSettings({ model: 'edited' })

    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(saved.custom).toEqual(custom)
    if (scope === 'index') expect(saved.providers).toHaveLength(1)
    else expect(saved.model).toBe('edited')
    expect((await fs.readdir(dir)).some(name => name.includes('.invalid-'))).toBe(false)
  })

  test('re-reads precise PowerShell UTF-16LE index extensions written after startup', async () => {
    const service = new ProviderService()
    await service.listProviders()
    const dir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'providers.json')
    const raw = '\uFEFF{"providers":[],"custom":{"id":9007199254740993,"ratio":0.10000000000000001}}'
    await fs.writeFile(file, raw, 'utf16le')
    const provider = await createFixtureProvider(service)
    const saved = await fs.readFile(file, 'utf8')
    expect(saved).toContain('9007199254740993')
    expect(saved).toContain('0.10000000000000001')
    expect((await service.listProviders()).providers.map(row => row.id)).toEqual([provider.id])
    expect((await fs.readdir(dir)).some(name => name.includes('.invalid-'))).toBe(false)
  })

  test('retains a PowerShell BOM only when requested by a metadata reader', () => {
    const text = '\uFEFF{"label":"\uFEFF保留"}'
    for (const encoding of ['utf8', 'utf16le'] as const) {
      const bytes = Buffer.from(text, encoding)
      expect(decodeJsonText(bytes)).toBe(text.slice(1))
      expect(decodeJsonText(bytes, { preserveBOM: true })).toBe(text)
    }
  })

  test.each([
    ['trailing byte', Buffer.concat([Buffer.from('\uFEFF{"custom":true}', 'utf16le'), Buffer.from([0])])],
    ['unpaired surrogate', Buffer.from('\uFEFF{"custom":"\uD800"}', 'utf16le')],
    ['repeated BOM', Buffer.from('\uFEFF\uFEFF{"custom":true}', 'utf16le')],
    ['reversed BOM', Buffer.from('\uFEFF{"custom":true}', 'utf16le').swap16()],
    ['missing BOM', Buffer.from('{"custom":true}', 'utf16le')],
  ] as const)('quarantines invalid UTF-16 settings byte-for-byte (%s)', async (_reason, bytes) => {
    const file = path.join(tempDir, 'settings.json')
    await fs.writeFile(file, bytes)
    await new SettingsService().updateUserSettings({ model: 'edited' })
    const copies = (await fs.readdir(tempDir)).filter(name => name.startsWith('settings.json.invalid-'))
    expect(copies).toHaveLength(1)
    expect(await fs.readFile(path.join(tempDir, copies[0]!))).toEqual(bytes)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ model: 'edited' })
  })

  test.each([
    ['duplicate key', '{"schemaVersion":999,"\\u0073chemaVersion":1}'],
    ['rounded version', '{"schemaVersion":1.0000000000000001}'],
  ])('blocks a UTF-16LE managed edit with a %s without quarantining the original', async (_reason, raw) => {
    await ensurePersistentStorageUpgraded()
    const dir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'settings.json')
    const bytes = Buffer.from('\uFEFF' + raw, 'utf16le')
    await fs.writeFile(file, bytes)
    await expect(new ProviderService().updateManagedSettings({ model: 'edited' })).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(bytes)
    expect((await fs.readdir(dir)).filter(name => name.startsWith('settings.json'))).toEqual(['settings.json'])
  })

  test.each(['user', 'managed', 'index'])('preserves precise JSON extension values during a %s write', async scope => {
    const internal = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internal, { recursive: true })
    const file = path.join(scope === 'user' ? tempDir : internal, scope === 'index' ? 'providers.json' : 'settings.json')
    const raw = '{"future":[{"id":9007199254740993,"ratio":0.10000000000000001}],"providers":[]}'
    await fs.writeFile(file, raw)
    const service = new ProviderService()
    if (scope === 'index') await createFixtureProvider(service)
    if (scope === 'managed') await service.updateManagedSettings({ model: 'edited' })
    if (scope === 'user') {
      const user = new SettingsService()
      expect((await user.getUserSettings()).future).toEqual(JSON.parse(raw).future)
      await user.updateUserSettings({ model: 'edited' })
    }
    const saved = await fs.readFile(file, 'utf8')
    expect(saved).toContain('9007199254740993')
    expect(saved).toContain('0.10000000000000001')
    if (scope === 'index') expect(JSON.parse(saved).providers).toHaveLength(1)
    else expect(JSON.parse(saved).model).toBe('edited')
  })

  test('precise provider extensions follow the surviving record after deletion', async () => {
    const service = new ProviderService()
    const first = await createFixtureProvider(service)
    const second = await service.addProvider({
      presetId: 'custom', name: 'Second', apiKey: 'fake2', baseUrl: 'http://127.0.0.1/fixture',
      apiFormat: 'anthropic', models: fixtureModels,
    })
    const file = path.join(tempDir, 'echoflow-code', 'providers.json')
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    data.activeId = null
    for (const row of data.providers) row.futureId = row.id === first.id ? 'first-id' : 'second-id'
    await fs.writeFile(file, JSON.stringify(data).replace('"first-id"', '9007199254740992').replace('"second-id"', '9007199254740993'))
    await service.deleteProvider(first.id)
    const saved = await fs.readFile(file, 'utf8')
    expect(JSON.parse(saved).providers.map((row: { id: string }) => row.id)).toEqual([second.id])
    expect(saved).toContain('9007199254740993')
    expect(saved).not.toContain('9007199254740992')
  })

  test.each(['user', 'managed', 'index'])('a duplicate key cannot hide future %s data from a writer', async scope => {
    const internal = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internal, { recursive: true })
    const file = path.join(scope === 'user' ? tempDir : internal, scope === 'index' ? 'providers.json' : 'settings.json')
    const raw = scope === 'user'
      ? '{"permissions":{"allow":["Read"],"\\u0061llow":["Write"]}}'
      : '{"schemaVersion":999,"\\u0073chemaVersion":1,"providers":[]}'
    await fs.writeFile(file, raw)
    const service = new ProviderService()
    const change = scope === 'index' ? createFixtureProvider(service)
      : scope === 'managed' ? service.updateManagedSettings({ model: 'edited' })
        : new SettingsService().updateUserSettings({ model: 'edited' })
    await expect(change).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
    expect((await fs.readdir(path.dirname(file))).some(name => name.includes('.invalid-') || name.includes('.bak-'))).toBe(false)
  })

  test('a rounded schema cannot authorize a managed edit, but equivalent decimal versions remain readable', async () => {
    const internal = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internal, { recursive: true })
    const file = path.join(internal, 'settings.json')
    const service = new ProviderService()
    for (const version of ['1.0000000000000001', '1e-999']) {
      const raw = '{"schemaVersion":' + version + ',"extra":true}'
      await fs.writeFile(file, raw)
      await expect(service.updateManagedSettings({ model: 'edited' })).rejects.toThrow()
      expect(await fs.readFile(file, 'utf8')).toBe(raw)
    }
    await fs.writeFile(file, '{"schemaVersion":0.10e1,"extra":true}')
    await service.updateManagedSettings({ model: 'edited' })
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ schemaVersion: 1, extra: true, model: 'edited' })
  })

  test('a duplicate recovery version cannot authorize a provider rollback', async () => {
    const internal = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internal, { recursive: true })
    const file = path.join(internal, 'providers.json.pending')
    const managed = path.join(internal, 'settings.json')
    const current = '{"model":"keep"}'
    const raw = JSON.stringify({
      version: 1, beforeIndex: null, afterIndex: 'a'.repeat(64),
      managed: { before: null, beforeHash: null, afterHash: createHash('sha256').update(current).digest('hex') },
    }).replace('{', '{"version":99,')
    await fs.writeFile(file, raw)
    await fs.writeFile(managed, current)
    await expect(ensurePersistentStorageUpgraded()).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
    expect(await fs.readFile(managed, 'utf8')).toBe(current)
  })

  test.each(['user', 'managed', 'startup'])('preserves invalid UTF-8 inside a %s JSON string', async kind => {
    const dir = kind === 'user' ? tempDir : path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    if (kind !== 'startup') await ensurePersistentStorageUpgraded()
    const file = path.join(dir, 'settings.json')
    const bytes = Buffer.concat([Buffer.from('{"custom":"'), Buffer.from([0xff]), Buffer.from('"}')])
    await fs.writeFile(file, bytes)
    if (kind === 'user') await new SettingsService().updateUserSettings({ model: 'test' })
    else await new ManagedSettingsService().updateSettings(() => ({ settings: { model: 'test' }, result: undefined }))
    const copies = (await listFiles(dir)).filter(entry => entry.startsWith('settings.json.invalid-'))
    expect(copies).toHaveLength(1)
    expect(await fs.readFile(path.join(dir, copies[0]!))).toEqual(bytes)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ model: 'test' })
  })

  async function createFixtureProvider(service: ProviderService) {
    return service.addProvider({
      presetId: 'custom', name: 'Fixture', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
      apiFormat: 'anthropic', models: fixtureModels,
    })
  }

  test.each(['sihub', 'free'])('%s catalog sync preserves unknown model metadata', async kind => {
    const service = new ProviderService()
    const signal = new AbortController().signal
    const sync = (main: string) => kind === 'free'
      ? service.configureEchoFlowMainFree({
        kind: 'echoflow-main-free', freeModels: ['first', 'second'], tokenId: 'fixture', tokenName: 'fixture',
      }, main, signal, undefined)
      : service.configureEchoFlowSiHub({
        kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
        models: [{ id: main, protocol: 'anthropic_messages' }],
      }, main, signal, 'select')
    await sync('first')
    const index = path.join(tempDir, 'echoflow-code', 'providers.json')
    const saved = JSON.parse(await fs.readFile(index, 'utf8'))
    saved.providers[0].models.extra = { retained: false }
    saved.providers[0].models.fable = 'retired'
    await fs.writeFile(index, JSON.stringify(saved))
    await sync('second')
    const { providers } = await service.listProviders()
    expect(providers).toHaveLength(1)
    const expectedModels = {
      main: 'second', opus: 'second', haiku: 'second', sonnet: 'second', extra: { retained: false },
    }
    expect(providers[0]!.models).toEqual(expectedModels)
  })

  test('a provider activation interrupted by another writer retains ambiguous evidence and blocks the derived route', async () => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    const dir = path.join(tempDir, 'echoflow-code')
    const managed = path.join(dir, 'settings.json')
    const index = path.join(dir, 'providers.json')
    const rename = fs.rename
    const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination)
      if (destination === managed) {
        const newer = JSON.parse(await fs.readFile(managed, 'utf8'))
        newer.traceCapture = { enabled: false, extension: true }
        await fs.writeFile(managed, JSON.stringify(newer))
      }
    })
    try {
      await expect(service.activateProvider(id)).rejects.toThrow()
    } finally { trap.mockRestore() }
    expect(JSON.parse(await fs.readFile(index, 'utf8')).activeId).toBeNull()
    expect(await fs.exists(index + '.pending')).toBe(true)
    await expect(service.getManagedSettings()).rejects.toThrow()
    resetPersistentStorageMigrationsForTests()
    await expect(ensurePersistentStorageUpgraded()).rejects.toThrow()
    expect(JSON.parse(await fs.readFile(managed, 'utf8')).traceCapture.extension).toBe(true)
    expect(await fs.exists(index + '.pending')).toBe(true)
  })

  test.each(['receipt', 'index'])(
    'pending provider edit rechecks the %s during recovery staging and retries idempotently', async target => {
      const service = new ProviderService()
      const { id } = await createFixtureProvider(service)
      const dir = path.join(tempDir, 'echoflow-code')
      const managed = path.join(dir, 'settings.json')
      const index = path.join(dir, 'providers.json')
      const pending = index + '.pending'
      const original = '{"custom":"previous"}'
      await fs.writeFile(managed, original)
      const rename = fs.rename
      let published = false
      const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        if (destination === index || (destination === managed && published)) throw new Error('fixture interruption')
        await rename(source, destination)
        if (destination === managed) published = true
      })
      try {
        await expect(service.activateProvider(id)).rejects.toThrow('fixture interruption')
      } finally { trap.mockRestore() }
      const staged = await fs.readFile(managed)
      const participant = target === 'receipt' ? pending : index
      const previous = await fs.readFile(participant)
      const changed = Buffer.concat([previous, Buffer.from('\n')])
      const write = fs.writeFile
      const race = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        await write(...args)
        if (String(args[0]).startsWith(managed + '.tmp.')) await write(participant, changed)
      })
      try {
        await expect(service.listProviders()).rejects.toMatchObject({ statusCode: 409 })
      } finally { race.mockRestore() }
      expect(await fs.readFile(participant)).toEqual(changed)
      expect(await fs.readFile(managed)).toEqual(staged)
      await fs.writeFile(participant, previous)
      expect((await service.listProviders()).activeId).toBeNull()
      expect(await fs.exists(pending)).toBe(false)
      expect((await new ProviderService().listProviders()).activeId).toBeNull()
      expect(await fs.readFile(managed, 'utf8')).toBe(original)
    },
  )

  test('official activation rechecks managed bytes after staging the provider index', async () => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    await service.activateProvider(id)
    const dir = path.join(tempDir, 'echoflow-code')
    const managed = path.join(dir, 'settings.json')
    const index = path.join(dir, 'providers.json')
    const previous = await fs.readFile(managed)
    const write = fs.writeFile
    const trap = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await write(...args)
      if (String(args[0]).startsWith(index + '.tmp.')) await write(managed, previous)
    })
    try {
      await expect(service.activateOfficial()).rejects.toThrow()
    } finally { trap.mockRestore() }
    expect((await service.listProviders()).activeId).toBe(id)
    expect(await fs.readFile(managed)).toEqual(previous)
    expect(await fs.exists(path.join(tempDir, 'settings.json'))).toBe(false)
  })

  test.each(['user', 'managed'])('a %s reader cannot return the uncommitted provider snapshot', async kind => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    if (kind === 'user') await service.activateProvider(id)
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(kind === 'user' ? tempDir : dir, 'settings.json')
    const index = path.join(dir, 'providers.json')
    await fs.writeFile(file, '{"model":"previous"}')
    const read = fs.readFile
    const rename = fs.rename
    let targetRead = true
    const started = Promise.withResolvers<void>()
    const published = Promise.withResolvers<void>()
    const rollback = Promise.withResolvers<void>()
    const onRead = spyOn(fs, 'readFile').mockImplementation(new Proxy(read, {
      async apply(target, receiver, args) {
        if (args[0] === file && targetRead) {
          targetRead = false
          started.resolve()
          await published.promise
        }
        return Reflect.apply(target, receiver, args)
      },
    }))
    const onRename = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (destination === index) {
        published.resolve()
        await rollback.promise
        throw new Error('fixture index unavailable')
      }
      await rename(source, destination)
    })
    const reader = kind === 'user' ? new SettingsService().getUserSettings() : service.getManagedSettings()
    await started.promise
    const switcher = kind === 'user' ? service.activateOfficial() : service.activateProvider('openai-official')
    try {
      await expect(reader).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      rollback.resolve()
      await Promise.allSettled([reader, switcher])
      onRead.mockRestore()
      onRename.mockRestore()
    }
    await expect(switcher).rejects.toThrow()
    expect(JSON.parse(await fs.readFile(file, 'utf8')).model).toBe('previous')
  })

  test('a rejected provider migration can be retried after the source is repaired', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'providers.json')
    await fs.writeFile(file, '{"schemaVersion":987,"extension":true}')
    await expect(ensurePersistentStorageUpgraded()).rejects.toThrow(/unsupported/i)
    await fs.writeFile(file, '{"providers":[],"extension":true}')
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    expect(JSON.parse(await fs.readFile(file, 'utf8')).extension).toBe(true)
  })

  test.each(['user', 'index'])('an error releasing the %s lease cannot undo a committed selection', async lock => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    await service.activateProvider(id)
    const dir = path.join(tempDir, 'echoflow-code')
    const index = path.join(dir, 'providers.json')
    const target = lock === 'user' ? path.join(tempDir, 'settings.json') : index
    const rename = fs.rename
    const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination)
      if (destination === index) await fs.writeFile(target + '.lock/fixture', 'unexpected occupant')
    })
    try {
      await service.activateOfficial()
      expect(JSON.parse(await fs.readFile(index, 'utf8')).activeId).toBeNull()
      expect((await new SettingsService().getUserSettings()).model).toBeTruthy()
      expect((await service.getManagedSettings()).env).toBeUndefined()
      expect(await fs.readFile(target + '.lock/fixture', 'utf8')).toBe('unexpected occupant')
    } finally {
      trap.mockRestore()
    }
  })

  test('clearing a credential still retires the old process after an index unlock error', async () => {
    const service = new ProviderService()
    const { id } = await service.addProvider({
      presetId: 'custom', name: 'Fixture', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
      apiFormat: 'openai_chat', models: fixtureModels,
    })
    const capture: { binding?: ProviderProcessBinding } = {}
    await service.resolveProcessProvider(id, capture)
    expect(capture.binding?.controller.signal.aborted).toBe(false)
    const index = path.join(tempDir, 'echoflow-code', 'providers.json')
    const rename = fs.rename
    const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination)
      if (destination === index) await fs.writeFile(index + '.lock/fixture', 'leave in place')
    })
    try {
      await service.updateProvider(id, { apiKey: '' })
      expect((await service.getProvider(id)).apiKey).toBe('')
      expect(capture.binding?.controller.signal.aborted).toBe(true)
    } finally {
      trap.mockRestore()
      capture.binding?.controller.abort()
    }
  })

  test('a model selection cancelled while queued for managed settings is never published', async () => {
    const service = new ProviderService()
    const source = {
      kind: 'echoflow-main-free' as const, freeModels: ['first', 'second'], tokenId: 'fixture', tokenName: 'fixture',
    }
    const controller = new AbortController()
    const id = await service.configureEchoFlowMainFree(source, 'first', controller.signal, undefined)
    await service.activateProvider(id)
    const file = path.join(tempDir, 'echoflow-code', 'settings.json')
    const original = await fs.readFile(file)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const previous = new ManagedSettingsService().updateSettings(async settings => {
      entered.resolve()
      await release.promise
      return { settings, result: undefined }
    })
    await entered.promise
    const waiting = spyOn(ManagedSettingsService.prototype, 'updateSettings')
    const rename = fs.rename
    const values: unknown[] = []
    const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination)
      if (destination === file) values.push(JSON.parse(await fs.readFile(file, 'utf8')).model)
    })
    const operation = service.configureEchoFlowMainFree(source, 'second', controller.signal, undefined)
    try {
      for (let i = 0; !waiting.mock.calls.length && i < 100; i++) await Bun.sleep(5)
      expect(waiting).toHaveBeenCalledTimes(1)
      controller.abort()
      release.resolve()
      await previous
      await expect(operation).rejects.toThrow()
      expect(values).not.toContain('second')
      expect(await fs.readFile(file)).toEqual(original)
      expect((await service.getProvider(id)).models.main).toBe('first')
    } finally {
      controller.abort()
      release.resolve()
      await Promise.allSettled([operation, previous])
      trap.mockRestore()
      waiting.mockRestore()
    }
  })

  test.each(['providers.json', 'settings.json'])('losing the %s lease after staging cannot publish or release another writer', async name => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    const dir = path.join(tempDir, 'echoflow-code')
    const index = path.join(dir, 'providers.json')
    const settings = path.join(dir, 'settings.json')
    const original = await fs.readFile(index, 'utf8')
    const lease = path.join(dir, name + '.lock')
    const rename = fs.rename
    const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination)
      if (destination === settings) {
        await rename(lease, lease + '.retired')
        await fs.mkdir(lease)
      }
    })
    try {
      await expect(service.activateProvider(id)).rejects.toThrow()
      expect(await fs.readFile(index, 'utf8')).toBe(original)
      expect((await fs.stat(lease)).isDirectory()).toBe(true)
    } finally { trap.mockRestore() }
    await fs.rmdir(lease)
    expect((await service.listProviders()).activeId).toBeNull()
    expect(await fs.exists(settings)).toBe(false)
    await service.activateProvider(id)
    expect((await service.listProviders()).activeId).toBe(id)
  })

  test.each(['managed', 'shared', 'committed'])('a process exit after the %s rename recovers a coherent provider choice', async stop => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    if (stop === 'shared') await service.activateProvider(id)
    const dir = path.join(tempDir, 'echoflow-code')
    const managed = path.join(dir, 'settings.json')
    const user = path.join(tempDir, 'settings.json')
    const index = path.join(dir, 'providers.json')
    await fs.writeFile(user, '{"model":"previous","userExtension":true}')
    await service.updateManagedSettings({ retained: 42 })
    const before = await Promise.all([managed, user, index].map(file => fs.readFile(file)))
    const target = stop === 'managed' ? managed : stop === 'shared' ? user : index
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      import * as fs from 'node:fs/promises'
      import { spyOn } from 'bun:test'
      const { ProviderService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/providerService.ts'))})
      const rename = fs.rename
      spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        await rename(source, destination)
        if (destination === ${JSON.stringify(target)}) process.exit(42)
      })
      const service = new ProviderService()
      if (${stop === 'shared'}) await service.activateOfficial()
      else await service.activateProvider(${JSON.stringify(id)})
    `], { env: { ...process.env, HOME: fixtureHome, CLAUDE_CONFIG_DIR: tempDir }, stderr: 'pipe', stdout: 'ignore' })
    const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status, error).toBe(42)
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).failures).toEqual([])
    if (stop === 'committed') {
      expect((await service.listProviders()).activeId).toBe(id)
      expect(await service.getManagedSettings()).toMatchObject({ retained: 42, env: { ANTHROPIC_MODEL: 'model' } })
    } else {
      const after = await Promise.all([managed, user, index].map(file => fs.readFile(file)))
      expect(after).toEqual(before)
    }
    expect((await listFiles(dir)).filter(name => name.includes('.tmp.') || name.endsWith('.pending'))).toEqual([])
  })

  test.each(['activate', 'official', 'edit', 'oauth', 'mapping'])(
    'provider %s keeps the previous selection when managed settings reject the write', async action => {
      const service = new ProviderService()
      const provider = await createFixtureProvider(service)
      if (action === 'official' || action === 'edit') await service.activateProvider(provider.id)
      if (action === 'mapping') await service.activateProvider('openai-official')
      const dir = path.join(tempDir, 'echoflow-code')
      const index = path.join(dir, 'providers.json')
      const managed = path.join(dir, 'settings.json')
      const original = await fs.readFile(index, 'utf8')
      const newer = JSON.stringify({ schemaVersion: 2, extra: 'preserved' })
      await fs.writeFile(managed, newer)
      const change = async () => {
        if (action === 'official') return service.activateOfficial()
        if (action === 'edit') return service.updateProvider(provider.id, { apiKey: 'changed' })
        if (action === 'mapping') return service.updateOfficialProviderModels('openai-official', fixtureModels)
        return service.activateProvider(action === 'oauth' ? 'openai-official' : provider.id)
      }
      await expect(change()).rejects.toThrow(/unsupported/i)
      expect(await fs.readFile(index, 'utf8')).toBe(original)
      expect(await fs.readFile(managed, 'utf8')).toBe(newer)
      expect(await fs.exists(path.join(tempDir, 'settings.json'))).toBe(false)
    },
  )

  test.each(['index', 'user', 'managed', 'user-concurrent', 'managed-concurrent'])(
    'official activation preserves the three files after %s failure', async failure => {
      const service = new ProviderService()
      const { id } = await createFixtureProvider(service)
      await service.activateProvider(id)
      const dir = path.join(tempDir, 'echoflow-code')
      const index = path.join(dir, 'providers.json')
      const managed = path.join(dir, 'settings.json')
      const user = path.join(tempDir, 'settings.json')
      await fs.writeFile(user, '{"env":{"LOCAL":"kept"},"extra":true}')
      const files = [index, managed, user]
      const original = await Promise.all(files.map(file => fs.readFile(file, 'utf8')))
      const rename = fs.rename
      const target = failure === 'user' ? user : failure === 'managed' ? managed : index
      const replacement = failure === 'user-concurrent' ? user : failure === 'managed-concurrent' ? managed : undefined
      const intercept = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === target) {
          if (replacement) await fs.writeFile(replacement, '{"extra":"concurrent"}')
          throw new Error('fixture disk failure')
        }
        return rename(from, to)
      })
      try {
        await expect(service.activateOfficial()).rejects.toThrow()
      } finally { intercept.mockRestore() }
      for (const [i, file] of files.entries()) {
        expect(await fs.readFile(file, 'utf8')).toBe(file === replacement ? '{"extra":"concurrent"}' : original[i]!)
      }
      expect((await new ProviderService().listProviders()).activeId).toBe(id)
      expect((await listFiles(dir)).filter(name => name.endsWith('.lock') || name.includes('.tmp.'))).toEqual([])
      await service.activateOfficial()
      expect((await service.listProviders()).activeId).toBeNull()
      expect((await new SettingsService().getUserSettings()).extra).toBe(replacement === user ? 'concurrent' : true)
    },
  )

  test('first activation leaves no stale derived settings if the index cannot be published', async () => {
    const service = new ProviderService()
    const { id } = await createFixtureProvider(service)
    const dir = path.join(tempDir, 'echoflow-code')
    const rename = fs.rename
    const intercept = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(dir, 'providers.json')) throw new Error('fixture disk failure')
      return rename(from, to)
    })
    try {
      await expect(service.activateProvider(id)).rejects.toThrow()
    } finally { intercept.mockRestore() }
    expect(await fs.exists(path.join(dir, 'settings.json'))).toBe(false)
    expect((await new ProviderService().listProviders()).activeId).toBeNull()
  })

  test.each([2, -1, '1', null])('rejects managed schema %p introduced after startup without replacing it', async schemaVersion => {
    const service = new ProviderService()
    const file = path.join(tempDir, 'echoflow-code', 'settings.json')
    await service.updateManagedSettings({ schemaVersion: 1, model: 'original', keep: 1 })
    const original = JSON.stringify({ schemaVersion, model: 'newer', keep: 2 })
    await fs.writeFile(file, original)
    await expect(service.updateManagedSettings({ model: 'wrong' })).rejects.toThrow(/unsupported/i)
    await expect(service.getManagedSettings()).rejects.toThrow(/unsupported/i)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
    expect((await listFiles(path.dirname(file))).filter(name => name.startsWith('settings.json'))).toEqual(['settings.json'])
  })

  test('managed settings refuse a version sent by an incompatible client and a replacement during mutation', async () => {
    const file = path.join(tempDir, 'echoflow-code', 'settings.json')
    const service = new ProviderService()
    await service.updateManagedSettings({ model: 'original', keep: true })
    await expect(service.updateManagedSettings({ schemaVersion: 2 })).rejects.toThrow(/unsupported/i)
    expect(await service.getManagedSettings()).toEqual({ model: 'original', keep: true })
    const original = JSON.stringify({ schemaVersion: 2, model: 'newer' })
    let committed = false
    await expect(new ManagedSettingsService().updateSettings(async current => {
      await fs.writeFile(file, original)
      return { settings: { ...current, model: 'wrong' }, result: undefined }
    }, () => { committed = true })).rejects.toThrow()
    expect(committed).toBe(false)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
  })

  test.each([
    ['providers.json', '{"providers":[]}', CURRENT_PROVIDER_INDEX_SCHEMA_VERSION + 1],
    ['settings.json', '{"env":42}', 2],
    ['settings.json', '{"env":', 2],
  ] as const)('startup migration preserves a concurrent replacement of %s when staging %s', async (name, raw, schemaVersion) => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, name)
    const newer = JSON.stringify({ schemaVersion, next: 'preserved' })
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, raw)
    const write = fs.writeFile
    const intercept = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await write(...args)
      if (String(args[0]).startsWith(file + '.tmp.')) await write(file, newer)
    })
    try {
      const report = await ensurePersistentStorageUpgraded()
      expect(await fs.readFile(file, 'utf8')).toBe(newer)
      expect(report.migratedEntries).toEqual([])
      expect(report.failures).toHaveLength(1)
      expect(report.failures[0]).toContain(name)
    } finally { intercept.mockRestore() }
    const files = await listFiles(dir)
    expect(files.filter(file => file.endsWith('.lock') || file.includes('.tmp.'))).toEqual([])
    const backup = files.find(entry => entry.startsWith(name + '.invalid-') || entry.startsWith(name + '.bak-before-migration-'))
    expect(await fs.readFile(path.join(dir, backup!), 'utf8')).toBe(raw)
  })

  test('startup migration retains a malformed source in place when staging recovery fails', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'settings.json')
    const original = Buffer.from([0xff, 0xf1, 0x7b])
    await fs.writeFile(file, original)
    const write = fs.writeFile
    const intercept = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(file + '.tmp.')) throw new Error('fixture write failure')
      await write(...args)
    })
    try {
      expect((await ensurePersistentStorageUpgraded()).failures[0]).toContain('fixture write failure')
      expect(await fs.readFile(file)).toEqual(original)
    } finally { intercept.mockRestore() }
    const backup = (await listFiles(dir)).find(name => name.startsWith('settings.json.invalid-'))
    expect(await fs.readFile(path.join(dir, backup!))).toEqual(original)
  })

  test('quarantines malformed managed settings instead of blocking startup', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(path.join(internalDir, 'settings.json'), '{"env":', 'utf-8')

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('echoflow-code/settings.json')
    expect(JSON.parse(await fs.readFile(path.join(internalDir, 'settings.json'), 'utf-8'))).toEqual({})
    const quarantined = (await listFiles(internalDir)).filter((file) => file.startsWith('settings.json.invalid-'))
    expect(quarantined.length).toBe(1)
  })

  test('upgrades existing DeepSeek managed env to follow global thinking settings', async () => {
    const internalDir = path.join(tempDir, 'echoflow-code')
    await fs.mkdir(internalDir, { recursive: true })
    await fs.writeFile(
      path.join(internalDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'test-token',
          ANTHROPIC_MODEL: 'deepseek-v4-pro',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro',
          ECHOFLOW_SEND_DISABLED_THINKING: '1',
          USER_CUSTOM_ENV: 'keep-me',
        },
      }, null, 2),
      'utf-8',
    )

    const report = await ensurePersistentStorageUpgraded()

    expect(report.failures).toEqual([])
    expect(report.migratedEntries).toContain('echoflow-code/settings.json')

    const migrated = JSON.parse(await fs.readFile(path.join(internalDir, 'settings.json'), 'utf-8')) as {
      env?: Record<string, string>
    }
    expect(migrated.env?.ECHOFLOW_SEND_DISABLED_THINKING).toBeUndefined()
    expect(migrated.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(
      'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
    )
    expect(migrated.env?.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe(
      'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
    )
    expect(migrated.env?.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe(
      'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
    )
    expect(migrated.env?.USER_CUSTOM_ENV).toBe('keep-me')

    const backups = (await listFiles(internalDir)).filter((file) => file.startsWith('settings.json.bak-before-migration-'))
    expect(backups.length).toBe(1)
  })
  test.each(['name', 'models', 'proxy', 'support', 'official'])('%s edit retains only unrelated nested provider extensions', async edit => {
    const file = path.join(tempDir, 'echoflow-code', 'providers.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    const models = { ...fixtureModels, fable: 'old', extra: false }
    const support = { main: false, haiku: false, sonnet: false, opus: false, fable: false }
    await fs.writeFile(file, JSON.stringify({
      providers: [{
        id: 'custom', presetId: 'custom', name: 'Before', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
        models, model1mSupport: { ...support, extra: false }, proxy: { mode: 'manual', url: 'http://127.0.0.1', extra: 0 },
      }],
      officialProviderModels: { 'openai-official': models },
    }))
    const service = new ProviderService()
    if (edit === 'official') await service.updateOfficialProviderModels('openai-official', fixtureModels)
    else if (edit === 'proxy') await service.updateProvider('custom', { proxy: { mode: 'direct' } })
    else if (edit === 'models') await service.updateProvider('custom', { models: fixtureModels })
    else if (edit === 'support') await service.updateProvider('custom', { model1mSupport: { ...support, main: true } })
    else await service.updateProvider('custom', { name: 'After' })
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    const provider = saved.providers[0]
    expect(provider.models.extra).toBe(false)
    expect(provider.proxy.extra).toBe(0)
    expect(provider.model1mSupport?.extra).toBe(false)
    expect(saved.officialProviderModels['openai-official'].extra).toBe(false)
    if (edit === 'proxy') expect(provider.proxy.url).toBeUndefined()
    if (edit === 'models') expect(provider.models.fable).toBeUndefined()
    if (edit === 'official') expect(saved.officialProviderModels['openai-official'].fable).toBeUndefined()
  })

  test('a display-name edit preserves stored extensions without bringing back retired model or proxy fields', async () => {
    const file = path.join(tempDir, 'echoflow-code', 'providers.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    const mapping = { main: 'fixture', haiku: '', sonnet: '', opus: '', extension: { keep: true } }
    const support = { main: true, haiku: false, sonnet: false, opus: false, extension: 'keep' }
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 9,
      providers: [{
        id: 'old', presetId: 'custom', name: 'Before', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
        models: { ...mapping, fable: ' ' }, model1mSupport: support,
        proxy: { mode: 'direct', extension: 'keep' },
      }],
      officialProviderModels: { 'openai-official': mapping },
    }))
    await new ProviderService().updateProvider('old', { name: 'After' })
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(saved.providers[0]).toMatchObject({
      name: 'After', models: { extension: mapping.extension }, model1mSupport: support,
      proxy: { mode: 'direct', extension: 'keep' },
    })
    expect(saved.providers[0].models.fable).toBeUndefined()
    expect(saved.officialProviderModels['openai-official'].extension).toEqual(mapping.extension)
  })

  test('upgrades v4 providers to automatic defaults with a backup and preserves unknown fields', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, 'providers.json')
    await fs.mkdir(dir, { recursive: true })
    const fixture = {
      presetId: 'custom', name: 'Fixture provider', apiKey: 'fake-test-token',
      baseUrl: 'https://provider.example.test/v1', apiFormat: 'openai_chat',
      models: { main: 'fixture-model', haiku: '', sonnet: '', opus: '' },
    }
    const compatibility = { maxOutputTokens: 96_000, outputTokenLimit: 128_000 }
    const legacy = {
      schemaVersion: 4,
      activeId: 'old',
      futureRoot: { keep: true },
      providers: [
        { ...fixture, id: 'old', toolSearchEnabled: true, futureProvider: 'keep' },
        { ...fixture, id: 'future', requestCompatibility: { ...compatibility, futureParameter: 'keep' } },
      ],
    }
    await fs.writeFile(file, JSON.stringify(legacy))
    const report = await ensurePersistentStorageUpgraded()
    expect(report.failures).toEqual([])
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated.schemaVersion).toBeGreaterThan(4)
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.providers[0].requestCompatibility).toBeUndefined()
    expect(migrated.providers[0].toolSearchEnabled).toBe(true)
    expect(migrated.providers[0].futureProvider).toBe('keep')
    expect(migrated.futureRoot).toEqual({ keep: true })
    expect(migrated.providers[1].requestCompatibility.futureParameter).toBe('keep')
    expect(migrated.officialProviderModels).toEqual({})
    const backups = (await fs.readdir(dir)).filter(name => name.startsWith('providers.json.bak-before-migration-'))
    expect(backups).toHaveLength(1)
    expect(JSON.parse(await fs.readFile(path.join(dir, backups[0]!), 'utf8'))).toEqual(legacy)
    resetPersistentStorageMigrationsForTests()
    expect((await ensurePersistentStorageUpgraded()).migratedEntries).toEqual([])
    const service = new ProviderService()
    await service.updateProvider('old', { name: 'Renamed fixture' })
    const rewritten = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(rewritten.providers[1].requestCompatibility.futureParameter).toBe('keep')
    expect(rewritten.providers[0].futureProvider).toBe('keep')
  })

  test('preserves valid OAuth model mappings and unknown future entries while dropping malformed known entries', async () => {
    const dir = path.join(tempDir, 'echoflow-code')
    const file = path.join(dir, 'providers.json')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 5,
      activeId: 'openai-official',
      providers: [],
      providerOrder: ['openai-official'],
      officialProviderModels: {
        'openai-official': {
          main: 'gpt-6-astra',
          haiku: 'gpt-6-luna',
          sonnet: 'gpt-6-sol',
          opus: 'gpt-6-astra',
        },
        'grok-official': { main: 42 },
        'future-official': { main: 'future-model' },
      },
    }))

    const report = await ensurePersistentStorageUpgraded()
    expect(report.failures).toEqual([])
    const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(migrated.schemaVersion).toBe(CURRENT_PROVIDER_INDEX_SCHEMA_VERSION)
    expect(migrated.officialProviderModels).toEqual({
      'openai-official': {
        main: 'gpt-6-astra',
        haiku: 'gpt-6-luna',
        sonnet: 'gpt-6-sol',
        opus: 'gpt-6-astra',
      },
      'future-official': { main: 'future-model' },
    })
  })
})
