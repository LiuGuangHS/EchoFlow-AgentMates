import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeJsonText } from '../../utils/jsonRead.js'
import { handleProvidersApi } from '../api/providers.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { resetPersistentStorageMigrationsForTests } from '../services/persistentStorageMigrations.js'
import { assertProviderIndexWritable, providerEnvForWrite } from '../services/providerRuntimeEnv.js'
import { ProviderService } from '../services/providerService.js'

let root: string
let previousHome: string | undefined
let previousConfig: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'provider-write-guard-'))
  previousHome = process.env.HOME
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  resetPersistentStorageMigrationsForTests()
})

afterEach(async () => {
  resetPersistentStorageMigrationsForTests()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(root, { recursive: true, force: true })
})

function renameProvider(id: string) {
  const url = new URL('/api/providers/' + id, 'http://127.0.0.1')
  const request = new Request(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Renamed' }),
  })
  return handleProvidersApi(request, url, url.pathname.split('/').filter(Boolean))
}

test('provider write guard accepts legacy snapshots and distinguishes missing from malformed env', () => {
  const legacy = {
    id: 'old', presetId: 'custom', name: 'Old', apiKey: '', baseUrl: 'http://127.0.0.1',
    models: { main: 'fixture', haiku: '', sonnet: '', opus: '' },
    toolSearchEnabled: 'off',
  }
  const snapshot = (provider: unknown) => Buffer.from(JSON.stringify({ activeProviderId: 'old', providers: [provider] }))
  expect(() => assertProviderIndexWritable(snapshot(legacy))).not.toThrow()
  expect(() => assertProviderIndexWritable(snapshot({ ...legacy, proxy: { mode: 'future' } }))).toThrow()
  expect(providerEnvForWrite(undefined)).toEqual({})
  for (const value of ['oops', [], null]) expect(() => providerEnvForWrite(value)).toThrow()
})

const input = {
  presetId: 'custom', apiKey: 'fake', baseUrl: 'http://127.0.0.1',
  models: { main: 'fixture', haiku: '', sonnet: '', opus: '' },
}

test.each(['unknown proxy mode', 'string env'])('provider write guard preserves a post-startup %s', async problem => {
  const service = new ProviderService()
  const first = await service.addProvider({ ...input, name: 'A' })
  const second = await service.addProvider({ ...input, name: 'B' })
  await service.activateProvider(first.id)
  const dir = getEchoFlowInternalDir(root)
  const indexPath = join(dir, 'providers.json')
  const settingsPath = join(dir, 'settings.json')
  const index = JSON.parse(await readFile(indexPath, 'utf8'))
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'))
  index.providers[1].proxy = { mode: 'direct', extension: 'keep' }
  settings.env.CUSTOM = 'keep'
  const validIndex = '\uFEFF' + JSON.stringify(index)
  const validSettings = JSON.stringify(settings)
  const badProxy = problem === 'unknown proxy mode'
  if (badProxy) index.providers[1].proxy.mode = 'future'
  else settings.env = 'oops'
  const originalIndex = '\uFEFF' + JSON.stringify(index)
  const originalSettings = JSON.stringify(settings)
  await writeFile(indexPath, originalIndex)
  await writeFile(settingsPath, originalSettings)

  const { providers } = await service.listProviders()
  expect(providers.map(provider => provider.id)).toEqual(badProxy ? [first.id] : [first.id, second.id])
  expect(await service.getManagedSettings()).toEqual(settings)
  const response = await renameProvider(first.id)
  const storedIndex = JSON.parse(decodeJsonText(await readFile(indexPath)))
  const storedSettings = JSON.parse(await readFile(settingsPath, 'utf8'))
  expect({
    status: response.status,
    records: storedIndex.providers.length,
    env: storedSettings.env,
  }).toEqual({ status: 409, records: 2, env: settings.env })
  expect(await readFile(indexPath, 'utf8')).toBe(originalIndex)
  expect(await readFile(settingsPath, 'utf8')).toBe(originalSettings)
  expect(await readdir(dir)).not.toContain('providers.json.pending')

  if (badProxy) await writeFile(indexPath, validIndex)
  else await writeFile(settingsPath, validSettings)
  expect((await renameProvider(first.id)).status).toBe(200)
  const saved = JSON.parse(await readFile(indexPath, 'utf8'))
  expect(saved.providers).toMatchObject([
    { id: first.id, name: 'Renamed' },
    { id: second.id, proxy: { mode: 'direct', extension: 'keep' } },
  ])
  expect(await service.getManagedSettings()).toMatchObject({ env: { CUSTOM: 'keep' } })
})

test('provider write guard keeps a filtered record during cc-switch import and allows retry after repair', async () => {
  const service = new ProviderService()
  const existing = await service.addProvider({ ...input, name: 'Existing' })
  const dir = getEchoFlowInternalDir(root)
  const file = join(dir, 'providers.json')
  const index = JSON.parse(await readFile(file, 'utf8'))
  index.providers[0].proxy = { mode: 'future', extension: 'keep' }
  const original = JSON.stringify(index)
  await writeFile(file, original)
  expect((await service.listProviders()).providers).toEqual([])

  const batch = [{ ...input, name: 'Imported A' }, { ...input, name: 'Imported B' }]
  await expect(service.importProviders(batch)).rejects.toMatchObject({ statusCode: 409 })
  expect(await readFile(file, 'utf8')).toBe(original)
  expect(await readdir(dir)).not.toContain('providers.json.pending')

  index.providers[0].proxy.mode = 'direct'
  await writeFile(file, JSON.stringify(index))
  const imported = await service.importProviders(batch)
  expect(imported).toHaveLength(2)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(saved.providers).toEqual([
    { ...existing, proxy: { mode: 'direct', extension: 'keep' } },
    ...imported,
  ])
})

test('provider write guard rejects a model selection over a malformed stored env', async () => {
  const service = new ProviderService()
  const provider = await service.addProvider({ ...input, name: 'Existing' })
  await service.activateProvider(provider.id)
  const file = join(getEchoFlowInternalDir(root), 'settings.json')
  const settings = JSON.parse(await readFile(file, 'utf8'))
  const original = JSON.stringify({ ...settings, env: ['unrecognized'] })
  await writeFile(file, original)
  await expect(service.setCurrentModel('new-model', provider.id)).rejects.toMatchObject({ statusCode: 409 })
  expect(await readFile(file, 'utf8')).toBe(original)

  await writeFile(file, JSON.stringify(settings))
  await service.setCurrentModel('new-model', provider.id)
  expect(await service.getManagedSettings()).toMatchObject({ model: 'new-model', env: settings.env })
})
