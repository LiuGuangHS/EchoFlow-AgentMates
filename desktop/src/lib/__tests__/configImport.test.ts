import { describe, expect, it, vi } from 'vitest'
import { importConfig } from '../configImport'
import type { ShareableConfig } from '../../types/configShare'
import type { RequestCompatibility, SavedProvider } from '../../types/provider'

const shared = (name: string, baseUrl: string) => ({
  presetId: 'custom',
  name,
  baseUrl,
  apiFormat: 'openai_chat' as const,
  authStrategy: 'api_key' as const,
  models: { main: 'model', haiku: 'model', sonnet: 'model', opus: 'model' },
})

const config: ShareableConfig = {
  version: 1,
  source: 'test',
  timestamp: Date.now(),
  config: { providers: [shared('Already There', 'https://api.example.com/'), shared('New', 'https://new.example.com')] },
}

const existing: SavedProvider = {
  id: 'local', presetId: 'custom', name: 'already there', baseUrl: 'https://api.example.com',
  apiFormat: 'openai_chat', apiKey: 'keep-this-local',
  models: { main: 'old', haiku: 'old', sonnet: 'old', opus: 'old' },
}

describe('importConfig', () => {
  it('requires the saved identity and a nonempty ID when the caller requests a receipt', async () => {
    const single = { ...config, config: { providers: [config.config.providers[1]!] } }
    const receipt = { ...single.config.providers[0]!, id: 'saved' }
    for (const invalid of [
      undefined, null, {}, { ...receipt, id: '' }, { ...receipt, id: '  ' },
      { ...receipt, name: 'other' }, { ...receipt, baseUrl: 'https://other.example.test' },
    ]) {
      const createProvider = vi.fn(async () => invalid)
      await expect(importConfig(single, { providers: [], createProvider }, { requireReceipt: true })).rejects.toThrow()
      expect(createProvider).toHaveBeenCalledOnce()
    }
    await expect(importConfig(single, {
      providers: [], createProvider: async () => ({ ...receipt, baseUrl: receipt.baseUrl + '/' }),
    }, { requireReceipt: true })).resolves.toEqual({ imported: 1, skipped: 0, skippedNames: [] })
  })

  it('rejects one credential for a multi-provider link before skipping or writing any row', async () => {
    const createProvider = vi.fn(async () => existing)
    await expect(importConfig(config, { providers: [existing], createProvider }, { apiKey: 'fixture' })).rejects.toThrow()
    expect(createProvider).not.toHaveBeenCalled()
  })

  it('skips matching providers without overwriting credentials and creates new providers without keys', async () => {
    const created: unknown[] = []
    const result = await importConfig(config, {
      providers: [existing],
      createProvider: async input => { created.push(input) },
    })

    expect(result).toEqual({ imported: 1, skipped: 1, skippedNames: ['Already There'] })
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({ name: 'New', apiKey: '' })
  })

  it('removes a shared client identity opt-out while preserving other compatibility settings', async () => {
    const allowed = { maxOutputTokens: 4096, sampling: 'unsupported' as const }
    const provider = {
      ...shared('Shared', 'https://shared.example.com'),
      requestCompatibility: { ...allowed, omitClientIdentity: true },
    }
    const onlyIdentity: RequestCompatibility = { omitClientIdentity: true }
    const providers = [
      provider,
      { ...shared('Other', 'https://other.example.com'), requestCompatibility: onlyIdentity },
    ]
    const created: (RequestCompatibility | undefined)[] = []
    await importConfig({ ...config, config: { providers } }, {
      providers: [],
      createProvider: async input => { created.push(input.requestCompatibility) },
    })

    expect(created).toStrictEqual([allowed, undefined])
    expect(provider.requestCompatibility.omitClientIdentity).toBe(true)
    expect(onlyIdentity.omitClientIdentity).toBe(true)
  })

  it('does not create duplicate entries from the same shared payload', async () => {
    const created: unknown[] = []
    const duplicateConfig = { ...config, config: { providers: [shared('Same', 'https://api.example.com'), shared('Same', 'https://api.example.com/')] } }
    const result = await importConfig(duplicateConfig, { providers: [], createProvider: async input => { created.push(input) } })

    expect(result.imported).toBe(1)
    expect(result.skipped).toBe(1)
    expect(created).toHaveLength(1)
  })
})
