import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { ProviderService, type ProviderProcessBinding } from './providerService.js'
import {
  resetPersistentStorageMigrationsForTests,
} from './persistentStorageMigrations.js'
import { buildProviderManagedEnv, mergeActiveProviderManagedEnv } from './providerRuntimeEnv.js'
import { CreateProviderSchema, TestProviderSchema, UpdateProviderSchema } from '../types/provider.js'
import { isProviderManagedEnvVar, SAFE_ENV_VARS } from '../../utils/managedEnvConstants.js'
import { omitClientIdentityForModel } from '../../utils/model/providers.js'

const budgetEnvKey = 'CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS'
const identityKey = 'CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY'
const fixture = {
  presetId: 'custom',
  name: 'Fixture compatible provider',
  apiKey: 'fake-test-token',
  baseUrl: 'https://provider.example.test/v1',
  apiFormat: 'openai_chat' as const,
  models: { main: 'fixture-model', haiku: '', sonnet: '', opus: '' },
}
const compatibility = {
  maxOutputTokens: 96_000,
  outputTokenLimit: 128_000,
  outputTokenField: 'max_completion_tokens' as const,
  sampling: 'unsupported' as const,
  reasoning: 'supported' as const,
  parallelTools: 'supported' as const,
  structuredOutput: 'auto' as const,
}

describe('provider request compatibility configuration', () => {
  let configDir: string
  let originalConfigDir: string | undefined

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-request-compat-'))
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    resetPersistentStorageMigrationsForTests()
  })

  afterEach(async () => {
    resetPersistentStorageMigrationsForTests()
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    await fs.rm(configDir, { recursive: true, force: true })
  })

  test('accepts explicit compatibility and rejects invalid budgets and field selections', () => {
    expect(CreateProviderSchema.parse({ ...fixture, requestCompatibility: compatibility }).requestCompatibility)
      .toEqual(compatibility)
    expect(TestProviderSchema.parse({ ...fixture, modelId: 'fixture-model', requestCompatibility: compatibility }).requestCompatibility)
      .toEqual(compatibility)
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ['maxOutputTokens', 'outputTokenLimit']) {
        expect(CreateProviderSchema.safeParse({ ...fixture, requestCompatibility: { [field]: invalid } }).success).toBe(false)
      }
    }
    expect(UpdateProviderSchema.safeParse({ requestCompatibility: { outputTokenField: 'max_output_tokens' } }).success).toBe(false)
    expect(UpdateProviderSchema.parse({ requestCompatibility: null }).requestCompatibility).toBeNull()
  })

  test('persists configuration through create, edit, proxy selection, and clear', async () => {
    const service = new ProviderService()
    const added = await service.addProvider({ ...fixture, requestCompatibility: compatibility })
    expect((await service.getProvider(added.id)).requestCompatibility).toEqual(compatibility)
    expect((await service.getProviderForProxy(added.id))?.requestCompatibility).toEqual(compatibility)
    const edited = { ...compatibility, maxOutputTokens: 64_000 }
    await service.updateProvider(added.id, { requestCompatibility: edited })
    expect((await service.getProviderForProxy(added.id))?.requestCompatibility).toEqual(edited)
    await service.updateProvider(added.id, { requestCompatibility: null })
    expect((await service.getProvider(added.id)).requestCompatibility).toBeUndefined()
    expect((await service.getProviderForProxy(added.id))?.requestCompatibility).toBeUndefined()
  })

  test('client identity accepts only booleans for create, edit and draft tests', () => {
    for (const omitClientIdentity of [true, false, 'true', 'false', 1, 0, null, {}]) {
      const input = { ...fixture, modelId: fixture.models.main, requestCompatibility: { omitClientIdentity } }
      const valid = typeof omitClientIdentity === 'boolean'
      expect(CreateProviderSchema.safeParse(input).success).toBe(valid)
      expect(UpdateProviderSchema.safeParse(input).success).toBe(valid)
      expect(TestProviderSchema.safeParse(input).success).toBe(valid)
    }
  })

  test('client identity follows the saved provider across activation, a fresh read, switch and reset', async () => {
    const service = new ProviderService()
    const prior = await service.addProvider(fixture)
    const options = { omitClientIdentity: true, maxOutputTokens: 2048 }
    const custom = await service.addProvider({ ...fixture, name: 'Custom role', requestCompatibility: options })
    await service.activateProvider(custom.id)
    const restored = new ProviderService()
    expect((await restored.getProvider(custom.id)).requestCompatibility).toEqual(options)
    let env = mergeActiveProviderManagedEnv({ OTHER: 'keep' }, configDir)
    expect(env[identityKey]).toBe('omit')
    expect(env[budgetEnvKey]).toBe('2048')
    expect(isProviderManagedEnvVar(identityKey)).toBe(true)
    expect((await restored.getManagedSettings()).env).toHaveProperty(identityKey, 'omit')
    await restored.activateProvider(prior.id)
    env = mergeActiveProviderManagedEnv(env, configDir)
    expect(env[identityKey]).toBeUndefined()
    expect(env.OTHER).toBe('keep')
    await restored.activateProvider(custom.id)
    await restored.updateProvider(custom.id, { requestCompatibility: null })
    expect((await restored.getManagedSettings()).env).not.toHaveProperty(identityKey)
    expect((await restored.getProviderRuntimeEnv(custom.id))[identityKey]).toBeUndefined()
  })

  test('client identity protects official accounts and native protocols before proxy routing', () => {
    const provider = {
      ...fixture, id: 'fixture', runtimeKind: 'anthropic_compatible' as const,
      requestCompatibility: { omitClientIdentity: true },
    }
    for (const apiFormat of ['anthropic', 'openai_chat', 'openai_responses'] as const) {
      expect(buildProviderManagedEnv({ ...provider, apiFormat })[identityKey]).toBe('omit')
    }
    for (const apiFormat of ['gemini', 'google_vertex', 'azure_openai', 'bedrock_converse'] as const) {
      expect(buildProviderManagedEnv({ ...provider, apiFormat })[identityKey]).toBeUndefined()
    }
    for (const baseUrl of ['https://api.anthropic.com/', 'https://api-staging.anthropic.com.', 'https://claude.ai', 'invalid']) {
      expect(buildProviderManagedEnv({ ...provider, baseUrl })[identityKey]).toBeUndefined()
    }
    for (const presetId of ['official', 'echoflowsihub', 'magpie', 'claude-official', 'deepseek-account']) {
      expect(buildProviderManagedEnv({ ...provider, presetId })[identityKey]).toBeUndefined()
    }
    for (const runtimeKind of ['deepseek_oauth', 'grok_oauth', 'openai_oauth'] as const) {
      expect(buildProviderManagedEnv({ ...provider, runtimeKind })[identityKey]).toBeUndefined()
    }
    expect(buildProviderManagedEnv({ ...provider, id: 'openai-official' })[identityKey]).toBeUndefined()
    expect(buildProviderManagedEnv({ ...provider, requestCompatibility: { omitClientIdentity: false } })[identityKey]).toBeUndefined()
    expect(buildProviderManagedEnv({ ...provider, credentialSource: {
      kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture', models: [],
    } })[identityKey]).toBeUndefined()
  })

  test('client identity uses the same ordered model routes as the bound process proxy', async () => {
    const service = new ProviderService()
    const options = { ...compatibility, futureOption: { keep: true } }
    const provider = await service.addProvider({
      ...fixture, apiFormat: 'anthropic', presetId: 'opencode-go',
      requestCompatibility: { omitClientIdentity: true, ...options },
    })
    const capture: { binding?: ProviderProcessBinding } = {}
    try {
      const { env } = await service.resolveProcessProvider(provider.id, capture)
      const reference = new URL(env.ANTHROPIC_BASE_URL).pathname.split('/').at(-1)
      expect(reference).toStartWith('~process-')
      const proxy = await service.getProviderForProxy(reference)
      expect(proxy?.baseUrl).toBe(fixture.baseUrl)
      expect(proxy?.modelApiFormats.length).toBeGreaterThan(0)
      expect(env[identityKey]).toBe(JSON.stringify(proxy?.modelApiFormats))
      expect(omitClientIdentityForModel(env, 'glm-5.3')).toBe(true)
      expect(omitClientIdentityForModel(env, 'gpt-5')).toBe(true)
      expect(omitClientIdentityForModel(env, 'gemini-3-pro')).toBe(false)
      expect(proxy?.requestCompatibility).toEqual(options)
    } finally {
      capture.binding?.controller.abort()
    }
  })

  test('client identity does not invalidate a native model grant or leak to the proxy configuration', async () => {
    const service = new ProviderService()
    const provider = await service.addProvider(fixture)
    const grant = () => service.nativeModelFingerprint(provider.id, fixture.models.main)
    const before = await grant()
    await service.updateProvider(provider.id, { requestCompatibility: { omitClientIdentity: true } })
    expect(await grant()).toBe(before)
    expect((await service.getProviderForProxy(provider.id))?.requestCompatibility).toBeUndefined()
    await service.updateProvider(provider.id, { requestCompatibility: { maxOutputTokens: 1234, omitClientIdentity: true } })
    const changed = await grant()
    expect(changed).not.toBe(before)
    expect((await service.getProviderForProxy(provider.id))?.requestCompatibility).toEqual({ maxOutputTokens: 1234 })
    await service.updateProvider(provider.id, { requestCompatibility: { maxOutputTokens: 1234, omitClientIdentity: false } })
    expect(await grant()).toBe(changed)
  })

  test('clears managed budget after reset and provider switch without changing explicit global budgets', async () => {
    const service = new ProviderService()
    const configured = await service.addProvider({ ...fixture, requestCompatibility: compatibility })
    const automatic = await service.addProvider({ ...fixture, name: 'Automatic fixture' })
    await service.activateProvider(configured.id)
    let env = mergeActiveProviderManagedEnv({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '120000' }, configDir)
    expect(env[budgetEnvKey]).toBe('96000')
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('120000')
    expect(isProviderManagedEnvVar(budgetEnvKey)).toBe(true)
    expect(SAFE_ENV_VARS.has(budgetEnvKey)).toBe(true)
    await service.updateProvider(configured.id, { requestCompatibility: null })
    env = mergeActiveProviderManagedEnv(env, configDir)
    expect(env[budgetEnvKey]).toBeUndefined()
    expect((await service.getManagedSettings()).env).not.toHaveProperty(budgetEnvKey)
    await service.updateProvider(configured.id, { requestCompatibility: compatibility })
    env = mergeActiveProviderManagedEnv(env, configDir)
    expect(env[budgetEnvKey]).toBe('96000')
    await service.activateProvider(automatic.id)
    env = mergeActiveProviderManagedEnv(env, configDir)
    expect(env[budgetEnvKey]).toBeUndefined()
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('120000')
  })

  test('keeps a known hard limit separate from the default budget and ignores invalid persisted budgets', () => {
    const provider = { ...fixture, id: 'fixture', runtimeKind: 'anthropic_compatible' as const, requestCompatibility: { outputTokenLimit: 128_000 } }
    expect(buildProviderManagedEnv(provider)[budgetEnvKey]).toBeUndefined()
    expect(buildProviderManagedEnv({ ...provider, requestCompatibility: {} })[budgetEnvKey]).toBeUndefined()
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(buildProviderManagedEnv({
        ...provider,
        requestCompatibility: { maxOutputTokens: invalid },
      })[budgetEnvKey]).toBeUndefined()
    }
  })

  test('uses saved compatibility for connectivity and transformed probes without expanding their explicit budgets', async () => {
    const service = new ProviderService()
    const previousFetch = globalThis.fetch
    const requests: Array<Record<string, unknown>> = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json(new URL(String(input)).pathname.endsWith('/responses')
        ? {
            id: 'response-fixture', object: 'response', status: 'completed', model: 'fixture-model',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        : {
            id: 'chat-fixture', object: 'chat.completion', model: 'fixture-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          })
    })
    try {
      for (const [apiFormat, baseUrl] of [
        ['openai_chat', fixture.baseUrl],
        ['openai_responses', fixture.baseUrl],
        ['openai_chat', 'https://fixture.openai.azure.com/openai/v1?route=west'],
        ['openai_responses', 'https://fixture.openai.azure.com/openai/v1?route=west'],
      ] as const) {
        requests.length = 0
        const provider = await service.addProvider({
          ...fixture,
          apiFormat,
          baseUrl,
          requestCompatibility: { ...compatibility, outputTokenLimit: 32, serviceTier: 'priority', omitClientIdentity: true },
        })
        const result = await service.testProvider(provider.id)
        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        const field = apiFormat === 'openai_chat' ? 'max_completion_tokens' : 'max_output_tokens'
        expect(requests).toHaveLength(2)
        expect(requests.map(request => request[field])).toEqual([16, 32])
        expect(requests.map(request => request.service_tier)).toEqual(['priority', 'priority'])
        expect(requests.every(request => request.omitClientIdentity === undefined)).toBe(true)
        expect(requests.every(request => request.max_tokens === undefined)).toBe(true)
      }
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  for (const apiFormat of ['gemini', 'google_vertex', 'bedrock_converse'] as const) {
    test(`${apiFormat} stops the saved probe on a terminal failure and accepts a legacy connectivity reply`, async () => {
      const service = new ProviderService()
      const provider = await service.addProvider({ ...fixture, apiFormat })
      const bedrock = apiFormat === 'bedrock_converse'
      const failure = bedrock ? 'malformed_tool_use' : 'MALFORMED_FUNCTION_CALL'
      const reply = (reason?: string, content: Array<{ text: string }> = []) => bedrock
        ? { output: { message: { content } }, stopReason: reason }
        : { candidates: [{ content: { parts: content }, finishReason: reason }] }
      const failed = reply(failure, [{ text: 'partial' }])
      const completed = reply(bedrock ? 'end_turn' : 'STOP', [{ text: 'ok' }])
      const replies: unknown[] = [apiFormat === 'google_vertex' ? { response: failed } : failed]
      const previousFetch = globalThis.fetch
      const calls: string[] = []
      globalThis.fetch = offlineFetch(async input => {
        calls.push(String(input))
        return Response.json(replies.shift() ?? completed)
      })
      try {
        const rejected = await service.testProvider(provider.id)
        expect(rejected.connectivity).toMatchObject({ success: false, httpStatus: 200 })
        expect(rejected.connectivity.error).toContain(failure)
        expect(rejected.proxy).toBeUndefined()
        expect(calls).toHaveLength(1)

        const legacyReasons = bedrock ? [undefined, ''] : [undefined, '', 'FINISH_REASON_UNSPECIFIED']
        for (const reason of legacyReasons) {
          const before = calls.length
          replies.push({ ...reply(reason), modelVersion: 'reported-model' })
          const accepted = await service.testProvider(provider.id)
          expect(accepted.connectivity).toMatchObject({ success: true, modelUsed: 'reported-model' })
          expect(accepted.proxy?.success).toBe(true)
          expect(calls).toHaveLength(before + 2)
        }
        expect(new Set(calls).size).toBe(1)
      } finally {
        globalThis.fetch = previousFetch
      }
    })
  }

  test('Gemini connectivity checks wrapped errors before accepting candidates and leaves continuation to the proxy', async () => {
    const service = new ProviderService()
    const input = { ...fixture, apiFormat: 'gemini' as const, modelId: fixture.models.main }
    const failure = { type: 'error', message: 'quota ' + fixture.apiKey, candidates: [] }
    const replies = [
      { response: failure },
      { candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'first' }] },
      { candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'second' }] },
      { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] },
    ]
    const tokens: unknown[] = []
    const previousFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (_input, init) => {
      tokens.push(JSON.parse(String(init?.body)).continuationToken)
      return Response.json(replies.shift())
    })
    try {
      const rejected = await service.testProviderConfig(input)
      expect(rejected.connectivity).toMatchObject({ success: false, error: 'quota [redacted]', httpStatus: 200 })
      expect(rejected.proxy).toBeUndefined()
      expect(tokens).toEqual([undefined])
      const accepted = await service.testProviderConfig(input)
      expect(accepted.connectivity.success).toBe(true)
      expect(accepted.proxy?.success).toBe(true)
      expect(tokens).toEqual([undefined, undefined, undefined, 'second'])
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
    test(`${apiFormat} stops on failed or cancelled HTTP 200 responses from a non-Azure gateway`, async () => {
      const service = new ProviderService()
      const provider = await service.addProvider({ ...fixture, apiFormat })
      const payload = apiFormat === 'openai_chat'
        ? { choices: [{ message: { content: 'partial' }, finish_reason: 'stop' }] }
        : { output: [] }
      const previousFetch = globalThis.fetch
      try {
        for (const status of ['failed', 'cancelled']) {
          const calls: string[] = []
          globalThis.fetch = offlineFetch(async input => {
            calls.push(String(input))
            return Response.json({ ...payload, status, message: status + ' ' + fixture.apiKey })
          })
          const result = await service.testProvider(provider.id)
          const endpoint = apiFormat === 'openai_chat' ? 'chat/completions' : 'responses'
          expect(calls).toEqual([fixture.baseUrl + '/' + endpoint])
          expect(result.connectivity).toMatchObject({ success: false, httpStatus: 200 })
          expect(result.connectivity.error).toContain(status)
          expect(result.connectivity.error).not.toContain(fixture.apiKey)
          expect(result.proxy).toBeUndefined()
        }
      } finally {
        globalThis.fetch = previousFetch
      }
    })
  }

  for (const [apiFormat, status, endpoint, payload] of [
    ['openai_chat', 'failed', 'deployments/blue/chat/completions', {
      choices: [{ message: { content: 'partial' }, finish_reason: 'stop' }],
    }],
    ['openai_responses', 'cancelled', 'responses', { output: [] }],
  ] as const) {
    test(`${apiFormat} stops after a ${status} Azure connectivity response even with HTTP 200`, async () => {
      const service = new ProviderService()
      const active = await service.addProvider(fixture)
      await service.activateProvider(active.id)
      const base = 'https://fixture.openai.azure.com/prefix/openai'
      const query = '?api-version=2025-04-01-preview&route=west'
      const provider = await service.addProvider({
        ...fixture, apiFormat, baseUrl: base + '/deployments/blue' + query,
        requestCompatibility: { ...compatibility, serviceTier: 'flex' },
      })
      const calls: Array<{ url: string; body: Record<string, unknown> }> = []
      const previousFetch = globalThis.fetch
      globalThis.fetch = offlineFetch(async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
        return Response.json({ ...payload, status })
      })
      try {
        const result = await service.testProvider(provider.id)
        expect(calls).toHaveLength(1)
        expect(calls[0]?.url).toBe(base + '/' + endpoint + query)
        const field = apiFormat === 'openai_chat' ? 'max_completion_tokens' : 'max_output_tokens'
        expect(calls[0]?.body).toMatchObject({ model: fixture.models.main, stream: false, service_tier: 'flex', [field]: 16 })
        expect(result.connectivity).toMatchObject({ success: false, httpStatus: 200 })
        expect(result.connectivity.error).toContain(status)
        expect(result.proxy).toBeUndefined()
        expect((await service.listProviders()).activeId).toBe(active.id)
      } finally {
        globalThis.fetch = previousFetch
      }
    })
  }
})
