import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { createServerTestSandbox, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { getRuntimeSettings } from '../ws/handler.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ManagedSettingsService } from './managedSettingsService.js'
import { providerEditRevision, ProviderService } from './providerService.js'
import { SettingsService } from './settingsService.js'

const draft = {
  presetId: 'custom', name: 'Existing', apiKey: 'fixture-only', baseUrl: 'https://fixture.invalid',
  models: { main: 'local:7b', haiku: '', sonnet: '', opus: '' },
}
let sandbox: string
let indexPath: string
let originalHome: string | undefined
let originalConfig: string | undefined

beforeEach(async () => {
  sandbox = await createServerTestSandbox()
  originalHome = process.env.HOME
  originalConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.HOME = sandbox
  process.env.CLAUDE_CONFIG_DIR = sandbox
  indexPath = join(getEchoFlowInternalDir(sandbox), 'providers.json')
  resetSettingsCache()
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  resetSettingsCache()
  removeTestSandbox(sandbox, 'provider transactions')
})

test.each([false, true])('a default launch rejects a model read during a provider switch (switched back=%s)', async switchedBack => {
  const service = new ProviderService()
  const first = await service.addProvider(draft)
  const next = await service.addProvider({ ...draft, name: 'Other', models: { ...draft.models, main: 'other' } })
  await service.activateProvider(first.id, undefined, 'first:1m')
  const read = ManagedSettingsService.prototype.readSettings
  const trap = spyOn(ManagedSettingsService.prototype, 'readSettings').mockImplementationOnce(async (...args) => {
    await service.activateProvider(next.id, undefined, 'next:1m')
    const result = await read.call(new ManagedSettingsService(), ...args)
    if (switchedBack) await service.activateProvider(first.id, undefined, 'first:1m')
    return result
  })
  try {
    await expect(getRuntimeSettings()).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    trap.mockRestore()
  }
  expect(await getRuntimeSettings()).toMatchObject(switchedBack
    ? { providerId: first.id, model: 'first:1m' }
    : { providerId: next.id, model: 'next:1m' })
})

test('a default launch rechecks the managed model after async preparation even for the same provider', async () => {
  const service = new ProviderService()
  const provider = await service.addProvider({ ...draft, activateOnSave: true })
  await service.setCurrentModel('local:7b:1m', provider.id)
  const permission = spyOn(SettingsService.prototype, 'getPermissionMode').mockImplementationOnce(async () => {
    await service.setCurrentModel('replacement:1m', provider.id)
    return 'default'
  })
  try {
    await expect(getRuntimeSettings()).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    permission.mockRestore()
  }
  expect(await getRuntimeSettings()).toMatchObject({ providerId: provider.id, model: 'replacement:1m' })
})

test('a remote batch reserves trimmed names inside the index lease and skips a fully duplicated write', async () => {
  const service = new ProviderService()
  const local = await service.addProvider(draft)
  const incoming = { ...draft, name: ' New ', apiKey: 'remote-fixture' }
  const batch = [{ ...incoming, name: ' Existing ' }, incoming, { ...incoming, name: 'New' }]
  const options = { skipExistingNames: true }
  const imported = await service.importProviders(batch, undefined, options)
  expect(imported.map(provider => provider.name)).toEqual([' New '])
  expect((await service.getProvider(local.id)).apiKey).toBe(draft.apiKey)
  const before = await fs.stat(indexPath)
  expect(await service.importProviders(batch, undefined, options)).toEqual([])
  expect((await fs.stat(indexPath)).ino).toBe(before.ino)
  expect(await service.importProviders([incoming, incoming])).toHaveLength(2)
  const saved = await new ProviderService().listProviders()
  expect(saved.activeId).toBeNull()
  expect(saved.providers.map(provider => provider.name)).toEqual(['Existing', ' New ', ' New ', ' New '])
})

test('a queued import checks the destination again before using an updated index', async () => {
  const service = new ProviderService()
  let current = true
  const local = service.addProvider(draft)
  const imported = service.importProviders([{ ...draft, name: 'Remote' }], undefined, {
    skipExistingNames: true, isCurrent: () => current,
  })
  current = false
  await local
  await expect(imported).rejects.toMatchObject({ statusCode: 409 })
  expect((await service.listProviders()).providers.map(provider => provider.name)).toEqual(['Existing'])
})

test('a combined edit keeps the active route and rejects changes to either opening snapshot', async () => {
  const service = new ProviderService()
  const active = await service.addProvider({ ...draft, activateOnSave: true })
  const appearance = { dark: true, nested: { keep: true, size: 1 }, colors: ['blue'] }
  await service.updateManagedSettings({ appearance }, { EXTRA: 'initial' })
  const inactive = await service.addProvider({ ...draft, name: 'Other', apiKey: 'other-key' }, undefined, [
    { key: 'appearance', previous: appearance, value: { nested: { size: 3 }, colors: ['red'] } },
    { env: true, key: 'EXTRA', previous: 'initial', value: 'new' },
  ])
  expect(await service.getManagedSettings()).toMatchObject({
    appearance: { dark: true, nested: { keep: true, size: 3 }, colors: ['red'] },
    env: { EXTRA: 'new', ANTHROPIC_MODEL: draft.models.main },
  })
  expect((await service.listProviders()).activeId).toBe(active.id)
  const expectedRevision = providerEditRevision(await service.getProvider(inactive.id))
  const before = await fs.readFile(indexPath)
  const managed = await service.getManagedSettings()
  await expect(service.updateProviderWithReceipt(inactive.id, { name: 'Stale', expectedRevision }, undefined, [
    { key: 'appearance', previous: appearance, value: { dark: false } },
  ])).rejects.toMatchObject({ statusCode: 409 })
  await expect(service.updateProviderWithReceipt(inactive.id, { name: 'Stale', expectedRevision: '0'.repeat(64) }, undefined, [
    { key: 'ignored', value: true },
  ])).rejects.toMatchObject({ statusCode: 409 })
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect(await service.getManagedSettings()).toEqual(managed)
  const updated = await service.updateProviderWithReceipt(inactive.id, { expectedRevision, activateOnSave: true }, undefined, [
    { env: true, key: 'EXTRA', previous: 'new', value: 'activated' },
  ])
  expect(updated.committedModelId).toBe(draft.models.main)
  expect((await service.getManagedSettings()).env).toMatchObject({ EXTRA: 'activated' })
  expect((await service.listProviders()).activeId).toBe(inactive.id)
})

test.each([
  { key: 'model', value: 'forced' }, { key: 'schemaVersion', value: 2 },
  { env: true, key: 'anthropic_api_key', value: 'replaced' }, { env: true, key: 'EXTRA', value: 42 },
])('a combined edit refuses protected or invalid fields before publishing %j', async change => {
  const service = new ProviderService()
  await expect(service.addProvider(draft, undefined, [change])).rejects.toMatchObject({ statusCode: 400 })
  expect((await service.listProviders()).providers).toEqual([])
  expect(await service.getManagedSettings()).toEqual({})
})

test('cancelled save and use restores both the selection and the index after settings publication', async () => {
  const service = new ProviderService()
  const active = await service.addProvider(draft)
  await service.activateProvider(active.id)
  const previousIndex = await fs.readFile(indexPath)
  const previousSettings = await service.getManagedSettings()
  const abort = new AbortController()
  const writeFile = fs.writeFile
  const staged = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await writeFile(...args)
    if (String(args[0]).startsWith(indexPath + '.tmp.')) abort.abort()
  })
  try {
    await expect(service.addProviderWithReceipt({
      ...draft, name: 'Replacement', models: { ...draft.models, main: 'another:1m' }, activateOnSave: true,
    }, abort.signal, [{ key: 'appearance', value: { color: 'blue' } }])).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    staged.mockRestore()
  }
  expect(abort.signal.aborted).toBe(true)
  expect(await fs.readFile(indexPath)).toEqual(previousIndex)
  expect(await new ProviderService().getManagedSettings()).toEqual(previousSettings)
})
