/**
 * Unit tests for ProviderService and Providers REST API
 */

import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test'
import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import { ProviderService } from '../services/providerService.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { readActiveProviderManagedEnv } from '../services/providerRuntimeEnv.js'
import { handleProvidersApi } from '../api/providers.js'
import { applyRemoteSync } from '../services/remoteHostSync.js'
import { withLease } from '../../utils/lockfile.js'
import { handleProxyRequest } from '../proxy/handler.js'
import { resetOpenAIChatImageSupportForTests } from '../proxy/openaiChatImageSupport.js'
import { resetOpenAIChatReasoningFieldSupportForTests } from '../proxy/openaiChatReasoningFieldSupport.js'
import { offlineFetch } from './helpers/offlineFetch.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import {
  clearTraceCaptureStateForTests,
  drainTraceCaptureForTests,
  setTraceAppendBeforeWriteHookForTests,
  traceCaptureService,
} from '../services/traceCaptureService.js'
import type { CreateProviderInput } from '../types/provider.js'
import { buildComputerUseTools } from '../../vendor/computer-use-mcp/tools.js'
import { GROK_MODEL_CATALOG, setGrokRuntimeModelCatalog } from '../../services/grokAuth/models.js'
import { deleteEnvWithLegacy, readEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'
import { parseStoredJson, preserveStoredNumber } from '../../utils/jsonRead.js'

// ─── Test helpers ─────────────────────────────────────────────────────────────

let tmpDir: string
let originalConfigDir: string | undefined
let originalHome: string | undefined

async function setup() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  originalHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  process.env.HOME = tmpDir
  clearTraceCaptureStateForTests()
  resetOpenAIChatImageSupportForTests()
  resetOpenAIChatReasoningFieldSupportForTests()
}

async function teardown() {
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  // Diagnostics resolve their path when the queued write runs; flush them
  // while CLAUDE_CONFIG_DIR still points at the temp dir.
  await diagnosticsService.drainForMigration()
  if (originalConfigDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  } else {
    delete process.env.CLAUDE_CONFIG_DIR
  }
  if (originalHome !== undefined) {
    process.env.HOME = originalHome
  } else {
    delete process.env.HOME
  }
  // The background trace projection may still hold a handle briefly (first
  // index builds are slower); retry the removal instead of failing the test
  // on Windows.
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  await fs.rm(tmpDir, { recursive: true, force: true })
}

/** Create a mock Request */
function makeRequest(
  method: string,
  urlStr: string,
  body?: Record<string, unknown>,
): { req: Request; url: URL; segments: string[] } {
  const url = new URL(urlStr, 'http://localhost:3456')
  const init: RequestInit = { method }
  if (body) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const req = new Request(url.toString(), init)
  const segments = url.pathname.split('/').filter(Boolean)
  return { req, url, segments }
}

/** A sample provider input for reuse across tests */
function sampleInput(overrides?: Partial<CreateProviderInput>): CreateProviderInput {
  return {
    presetId: 'custom',
    name: 'Test Provider',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test-key-123',
    apiFormat: 'anthropic',
    models: {
      main: 'model-main',
      haiku: 'model-haiku',
      sonnet: 'model-sonnet',
      opus: 'model-opus',
    },
    ...overrides,
  }
}

/** Read the settings.json written to the temp config dir */
async function readSettings(): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), 'utf-8')
  return JSON.parse(raw) as Record<string, unknown>
}

/** Read the providers.json written to the temp config dir */
async function readProvidersConfig(): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(path.join(tmpDir, 'echoflow-code', 'providers.json'), 'utf-8')
  return JSON.parse(raw) as Record<string, unknown>
}

async function waitForCompletedProxyTrace(sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const trace = await traceCaptureService.getSessionTrace(sessionId)
    if (
      trace.calls.some((call) => call.response) &&
      trace.events.some((event) => event.phase === 'upstream_fetch_completed')
    ) {
      return trace
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return traceCaptureService.getSessionTrace(sessionId)
}

function blockNextTraceAppend() {
  let releaseWrite: () => void = () => {}
  const blockedWrite = new Promise<void>((resolve) => {
    releaseWrite = resolve
  })
  let signalBlocked: () => void = () => {}
  const writeBlocked = new Promise<void>((resolve) => {
    signalBlocked = resolve
  })

  setTraceAppendBeforeWriteHookForTests(async () => {
    setTraceAppendBeforeWriteHookForTests(null)
    signalBlocked()
    await blockedWrite
  })

  return { releaseWrite, writeBlocked }
}

async function settlesBeforeBlockedTraceWrite<T>(promise: Promise<T>): Promise<T | null> {
  return Promise.race([
    promise,
    // The trace hook is already blocked, so this timeout is only a failure
    // bound. Keep it generous enough that a busy CI worker cannot masquerade
    // as response/trace coupling.
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
  ])
}

async function captureOpenAIChatRequest(options: {
  contentSource?: 'user' | 'tool'
  baseUrl: string
  model: string
  content: Array<Record<string, unknown>>
}): Promise<Record<string, unknown>> {
  const originalFetch = globalThis.fetch
  const calls: Array<{ body: Record<string, unknown> }> = []
  globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    return new Response(JSON.stringify({
      id: 'chatcmpl-computer-use',
      object: 'chat.completion',
      created: 0,
      model: options.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }))

  try {
    const svc = new ProviderService()
    const provider = await svc.addProvider(sampleInput({
      apiFormat: 'openai_chat',
      baseUrl: options.baseUrl,
      models: {
        main: options.model,
        haiku: options.model,
        sonnet: options.model,
        opus: options.model,
      },
    }))
    await svc.activateProvider(provider.id)

    const req = new Request('http://localhost:3456/proxy/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: options.model,
        max_tokens: 64,
        messages: [{
          role: 'user',
          content: options.contentSource === 'user' ? options.content : [{
            type: 'tool_result',
            tool_use_id: 'computer_1',
            content: options.content,
          }],
        }],
      }),
    })

    const res = await handleProxyRequest(req, new URL(req.url))
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    return calls[0].body
  } finally {
    globalThis.fetch = originalFetch
  }
}

// =============================================================================
// ProviderService
// =============================================================================

describe('ProviderService', () => {
  beforeEach(setup)
  afterEach(teardown)

  describe('concurrent provider changes', () => {
    const request = (method: string, id: string, body?: Record<string, unknown>) => {
      const { req, url, segments } = makeRequest(method, `/api/providers/${id}`, body)
      return handleProvidersApi(req, url, segments)
    }

    test('keeps remote additions and successful local edits, deletions and imports after reopening', async () => {
      const service = new ProviderService()
      const active = await service.addProvider(sampleInput({ name: 'Active' }))
      const removed = await service.addProvider(sampleInput({ name: 'Obsolete' }))
      await service.activateProvider(active.id)
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const saved = await readProvidersConfig()
      await fs.writeFile(file, JSON.stringify({ ...saved, future: { keep: true } }))

      const data = sampleInput({ name: 'From remote' })
      const remote = { kind: 'provider', name: data.name, data }
      const signal = new AbortController().signal
      expect(await applyRemoteSync(false, remote, signal)).toEqual({ status: 'ready' })
      const [sync, edit, deletion, imported, mapping] = await Promise.all([
        applyRemoteSync(true, remote, signal),
        request('PUT', active.id, { name: 'Edited' }),
        request('DELETE', removed.id),
        new ProviderService().importProviders([sampleInput({ name: 'Imported' })]),
        request('PUT', 'openai-official/models', { models: { ...data.models, main: 'new-default' } }),
      ])
      expect(sync).toEqual({ status: 'added' })
      expect([edit.status, deletion.status, mapping.status]).toEqual([200, 200, 200])
      const reopened = new ProviderService()
      const { providers, activeId, providerOrder } = await reopened.listProviders()
      expect(providers.map(provider => provider.name).sort()).toEqual(['Edited', 'From remote', 'Imported'])
      expect(activeId).toBe(active.id)
      expect(providerOrder).not.toContain(removed.id)
      expect(providerOrder).toContain(imported[0]!.id)
      expect((await reopened.getOfficialProviderModels('openai-official')).main).toBe('new-default')
      expect((await readProvidersConfig()).future).toEqual({ keep: true })
      expect(await applyRemoteSync(true, remote, signal)).toEqual({ status: 'conflict' })
    })

    test('a queued change loses its own write lease without publishing or blocking later saves', async () => {
      const save = (name: string, revoke: boolean) => {
        let compromise: (error: Error) => void
        return withLease(async notify => {
          compromise = notify
          return async () => {}
        }, async () => {
          const pending = new ProviderService().addProvider(sampleInput({ name }))
          if (revoke) compromise(new Error('Destination was revoked'))
          return pending
        })
      }
      const results = await Promise.allSettled([
        save('First', false), save('Cancelled', true), save('Last', false),
      ])
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
      const { providers } = await new ProviderService().listProviders()
      expect(providers.map(provider => provider.name).sort()).toEqual(['First', 'Last'])
    })

    test('never acknowledges both deletion and activation of the same provider', async () => {
      const service = new ProviderService()
      const { id } = await service.addProvider(sampleInput())
      const [activation, deletion] = await Promise.all([
        request('POST', `${id}/activate`),
        request('DELETE', id),
      ])
      const { providers, activeId } = await new ProviderService().listProviders()
      if (activation.ok) {
        expect(deletion.status).toBe(409)
        expect(activeId).toBe(id)
        expect(providers.map(provider => provider.id)).toEqual([id])
      } else {
        expect(activation.status).toBe(404)
        expect(deletion.status).toBe(200)
        expect(activeId).toBeNull()
        expect(providers).toEqual([])
      }
    })

    test('rejects a concurrent external replacement and can retry against the new index', async () => {
      const service = new ProviderService()
      const { id } = await service.addProvider(sampleInput({ name: 'Before' }))
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const saved = await readProvidersConfig()
      const external = JSON.stringify({ ...saved, external: 'keep' })
      const writeFile = fs.writeFile
      const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        await writeFile(...args)
        if (String(args[0]).startsWith(file + '.tmp.')) await writeFile(file, external)
      })
      try {
        expect((await request('PUT', id, { name: 'After' })).status).toBe(409)
        expect(await fs.readFile(file, 'utf8')).toBe(external)
      } finally {
        write.mockRestore()
      }
      expect((await request('PUT', id, { name: 'After' })).status).toBe(200)
      expect((await service.getProvider(id)).name).toBe('After')
      expect((await readProvidersConfig()).external).toBe('keep')
      expect((await fs.readdir(path.dirname(file))).filter(name => name.startsWith('providers.json.'))).toEqual([])
    })

    test('preserves the previous default and its settings if activating another provider fails', async () => {
      const service = new ProviderService()
      const [first, second] = await service.importProviders([
        sampleInput({ name: 'First' }), sampleInput({ name: 'Second', baseUrl: 'https://two.example.org' }),
      ])
      await service.activateProvider(first!.id)
      const previous = await service.getManagedSettings()
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'settings.json')
      const renameFile = fs.rename
      const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === file) throw new Error('fixture settings failure')
        await renameFile(from, to)
      })
      try {
        expect((await request('POST', `${second!.id}/activate`)).status).toBe(500)
      } finally {
        rename.mockRestore()
      }
      const reopened = new ProviderService()
      expect((await reopened.listProviders()).activeId).toBe(first!.id)
      expect(await reopened.getManagedSettings()).toEqual(previous)
      await reopened.activateProvider(second!.id)
      expect((await service.listProviders()).activeId).toBe(second!.id)
    })

    test('a failed switch to official restores only the managed environment and keeps independent edits', async () => {
      const service = new ProviderService()
      const { id } = await service.addProvider(sampleInput())
      await service.activateProvider(id)
      const before = await service.getManagedSettings()
      let independent: Promise<void> | undefined
      const renameFile = fs.rename
      const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(tmpDir, 'settings.json')) {
          independent = new ProviderService().updateManagedSettings({ theme: 'new' })
          throw new Error('fixture user setting failure')
        }
        await renameFile(from, to)
      })
      try {
        await expect(service.activateOfficial()).rejects.toThrow('fixture user setting failure')
      } finally {
        rename.mockRestore()
        await independent
      }
      const reopened = new ProviderService()
      expect((await reopened.listProviders()).activeId).toBe(id)
      expect(await reopened.getManagedSettings()).toEqual({ ...before, theme: 'new' })
    })

    test('leaves a newer format installed after startup untouched, even if it lacks the old providers field', async () => {
      const service = new ProviderService()
      await service.addProvider(sampleInput())
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const future = JSON.stringify({ schemaVersion: 9999, accounts: [{ name: 'Keep' }] })
      await fs.writeFile(file, future)
      await expect(service.addProvider(sampleInput())).rejects.toThrow('Unsupported')
      expect(await fs.readFile(file, 'utf8')).toBe(future)
    })

    test('a cancelled or failed writer releases the next change without publishing a partial batch', async () => {
      const service = new ProviderService()
      const { id } = await service.addProvider(sampleInput({ name: 'Keep' }))
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const renameFile = fs.rename
      const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === file) throw new Error('fixture disk error')
        await renameFile(from, to)
      })
      try {
        await expect(service.importProviders([sampleInput(), sampleInput()])).rejects.toThrow('fixture disk error')
      } finally {
        rename.mockRestore()
      }
      const controller = new AbortController()
      const pending = service.deleteProviders([id], controller.signal)
      controller.abort()
      await expect(pending).rejects.toThrow()
      await new ProviderService().addProvider(sampleInput({ name: 'Retry' }))
      expect((await service.listProviders()).providers.map(provider => provider.name)).toEqual(['Keep', 'Retry'])
    })

    test('does not apply a disconnected settings request that is still waiting to publish', async () => {
      const service = new ProviderService()
      const { id } = await service.addProvider(sampleInput({ name: 'Keep' }))
      const { req, url, segments } = makeRequest('PUT', `/api/providers/${id}`, { name: 'Cancelled' })
      const controller = new AbortController()
      const file = path.join(getEchoFlowInternalDir(tmpDir), 'providers.json')
      const writeFile = fs.writeFile
      const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        await writeFile(...args)
        if (String(args[0]).startsWith(file + '.tmp.')) controller.abort()
      })
      try {
        const response = await handleProvidersApi(new Request(req, { signal: controller.signal }), url, segments)
        expect(response.status).toBe(499)
      } finally {
        write.mockRestore()
      }
      expect((await new ProviderService().getProvider(id)).name).toBe('Keep')
      expect((await request('PUT', id, { name: 'Retry' })).status).toBe(200)
      expect((await service.getProvider(id)).name).toBe('Retry')
    })
  })

  // ─── listProviders ───────────────────────────────────────────────────────

  describe('listProviders', () => {
    test('should return empty array when no providers exist', async () => {
      const svc = new ProviderService()
      const result = await svc.listProviders()
      expect(result).toEqual({
        providers: [],
        activeId: null,
        providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      })
    })

    test('should recover from a malformed providers index after an upgrade', async () => {
      await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
      await fs.writeFile(path.join(tmpDir, 'echoflow-code', 'providers.json'), '{not json', 'utf-8')

      const svc = new ProviderService()
      const result = await svc.listProviders()
      const files = await fs.readdir(path.join(tmpDir, 'echoflow-code'))

      expect(result).toEqual({
        providers: [],
        activeId: null,
        providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
      })
      expect(files.some((name) => name.startsWith('providers.json.invalid-'))).toBe(true)
    })

    test('should normalize a legacy activeProviderId field', async () => {
      await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
      const provider = {
        id: 'legacy-provider',
        ...sampleInput({ name: 'Legacy Provider' }),
      }
      await fs.writeFile(
        path.join(tmpDir, 'echoflow-code', 'providers.json'),
        JSON.stringify({ activeProviderId: provider.id, providers: [provider] }),
        'utf-8',
      )

      const svc = new ProviderService()
      const result = await svc.listProviders()

      expect(result.activeId).toBe(provider.id)
      expect(result.providers).toHaveLength(1)
      expect(result.providers[0].name).toBe('Legacy Provider')
    })

    test('should return all added providers', async () => {
      const svc = new ProviderService()
      await svc.addProvider(sampleInput({ name: 'Provider A' }))
      await svc.addProvider(sampleInput({ name: 'Provider B' }))

      const { providers, activeId } = await svc.listProviders()
      expect(providers).toHaveLength(2)
      expect(providers[0].name).toBe('Provider A')
      expect(providers[1].name).toBe('Provider B')
      expect(activeId).toBeNull()
    })
  })

  // ─── addProvider ─────────────────────────────────────────────────────────

  describe('addProvider', () => {
    test('fills protocol defaults for legacy single and bulk inputs before saving', async () => {
      const svc = new ProviderService()
      const { apiFormat, ...legacy } = sampleInput()
      const single = await svc.addProvider(legacy)
      const [imported] = await svc.importProviders([{ ...legacy, name: 'Imported' }])
      const defaults = { apiFormat, runtimeKind: 'anthropic_compatible' }
      expect(single).toMatchObject(defaults)
      expect(imported).toMatchObject(defaults)
      expect((await readProvidersConfig()).providers).toMatchObject([defaults, defaults])
    })

    test('should add a provider and return it with generated fields', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      expect(provider.id).toBeDefined()
      expect(provider.name).toBe('Test Provider')
      expect(provider.baseUrl).toBe('https://api.example.com')
      expect(provider.apiKey).toBe('sk-test-key-123')
      expect(provider.models.main).toBe('model-main')
    })

    test('should normalize empty model mappings to the main model when adding a provider', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'gpt-5.5',
          haiku: '',
          sonnet: '   ',
          opus: '',
        },
      }))

      expect(provider.models).toEqual({
        main: 'gpt-5.5',
        haiku: 'gpt-5.5',
        sonnet: 'gpt-5.5',
        opus: 'gpt-5.5',
      })

      const config = await readProvidersConfig()
      expect((config.providers as Array<{ models: unknown }>)[0]?.models).toEqual(provider.models)
    })

    test('new providers should not be auto-activated', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      expect(provider.id).toBeDefined()
      const { activeId } = await svc.listProviders()
      expect(activeId).toBeNull()
    })

    test('adding a provider should not sync settings until activated', async () => {
      const svc = new ProviderService()
      await svc.addProvider(sampleInput())

      await expect(fs.readFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), 'utf-8')).rejects.toThrow()
    })

    test('custom providers keep thinking compatibility without narrowing CLI effort', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'deepseek-ai/DeepSeek-V4-Pro',
          haiku: 'deepseek-ai/DeepSeek-V4-Pro',
          sonnet: 'deepseek-ai/DeepSeek-V4-Pro',
          opus: 'deepseek-ai/DeepSeek-V4-Pro',
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('deepseek-ai/DeepSeek-V4-Pro')
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
    })

    test('Xiaomi MiMo custom Anthropic providers keep the compatibility effort fallback', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        name: 'Xiaomi MiMo Custom',
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/anthropic',
        models: {
          main: 'mimo-v2.5-pro[1m]',
          haiku: 'mimo-v2.5-pro[1m]',
          sonnet: 'mimo-v2.5-pro[1m]',
          opus: 'mimo-v2.5-pro[1m]',
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
    })

    test('custom providers can mark main and role models as 1M-capable', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'claude-sonnet-4-6',
          haiku: 'claude-haiku-4-5',
          sonnet: 'claude-sonnet-4-6',
          opus: 'claude-opus-4-7',
        },
        model1mSupport: {
          main: true,
          haiku: false,
          sonnet: true,
          opus: true,
          fable: false,
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_MODEL).toBe('claude-sonnet-4-6[1m]')
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5')
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-4-6[1m]')
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-7[1m]')

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.ANTHROPIC_MODEL).toBe('claude-sonnet-4-6[1m]')
      expect(runtimeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5')
      expect(runtimeEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-4-6[1m]')
      expect(runtimeEnv.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-7[1m]')
    })

    test('preserves a Fable-only 1M setting after saving and reloading a provider', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'claude-sonnet-4-6',
          fable: 'claude-opus-4-7',
          haiku: 'claude-haiku-4-5',
          sonnet: 'claude-sonnet-4-6',
          opus: 'claude-opus-4-7',
        },
        model1mSupport: {
          main: false,
          fable: true,
          haiku: false,
          sonnet: false,
          opus: false,
        },
      }))

      const initiallySaved = await readProvidersConfig()
      const initialProvider = (initiallySaved.providers as Array<{ model1mSupport?: { fable?: boolean } }>)[0]
      expect(initialProvider.model1mSupport?.fable).toBe(true)
      await svc.activateProvider(provider.id)

      const saved = await readProvidersConfig()
      const savedProvider = (saved.providers as Array<{ model1mSupport?: { fable?: boolean } }>)[0]
      expect(savedProvider.model1mSupport?.fable).toBe(true)

      const reloaded = await new ProviderService().getProvider(provider.id)
      expect(reloaded.model1mSupport?.fable).toBe(true)
      expect(readActiveProviderManagedEnv(tmpDir)?.ANTHROPIC_DEFAULT_FABLE_MODEL)
        .toBe('claude-opus-4-7[1m]')
    })

    test('DeepSeek preset follows the global thinking toggle instead of forcing disabled thinking', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        presetId: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/anthropic',
        models: {
          main: 'deepseek-v4-pro',
          haiku: 'deepseek-v4-flash',
          sonnet: 'deepseek-v4-pro',
          opus: 'deepseek-v4-pro',
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(readEnvWithLegacy(env, 'SEND_DISABLED_THINKING')).toBeUndefined()
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe(
        'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
      )
    })

    test('adding additional providers should keep activeId unchanged', async () => {
      const svc = new ProviderService()
      await svc.addProvider(sampleInput({ name: 'First' }))
      const second = await svc.addProvider(sampleInput({ name: 'Second' }))

      expect(second.id).toBeDefined()
      const { activeId } = await svc.listProviders()
      expect(activeId).toBeNull()
    })

    test('should preserve optional notes field', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({ notes: 'dev environment' }))

      expect(provider.notes).toBe('dev environment')
    })

    test('should preserve optional auto compact window', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({ autoCompactWindow: 64000 }))

      expect(provider.autoCompactWindow).toBe(64000)
    })

    test('should preserve optional model context windows', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        modelContextWindows: {
          'model-main': 300000,
          'model-haiku': 128000,
        },
      }))

      expect(provider.modelContextWindows).toEqual({
        'model-main': 300000,
        'model-haiku': 128000,
      })
    })

    test('should persist an optional image provider without placing it in the skill', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        imageGeneration: {
          model: 'image-model',
          baseUrl: 'https://images.example.test/v1',
          apiKey: 'image-secret',
        },
      }))

      expect(provider.imageGeneration).toEqual({
        protocol: 'openai_images',
        model: 'image-model',
        baseUrl: 'https://images.example.test/v1',
        apiKey: 'image-secret',
      })
      const config = await readProvidersConfig()
      expect((config.providers as Array<{ imageGeneration?: unknown }>)[0]?.imageGeneration)
        .toEqual(provider.imageGeneration)
    })

    test('persists and updates the image protocol without losing future image settings', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        imageGeneration: {
          protocol: 'gemini_native', model: 'gemini-image-model', futureSetting: { keep: true },
          baseUrl: 'https://images.example.test', apiKey: 'old-image-secret',
        },
      }))
      expect(provider.imageGeneration?.protocol).toBe('gemini_native')
      const updated = await svc.updateProvider(provider.id, {
        imageGeneration: { protocol: 'xai_images', model: 'grok-image-model' },
      })
      expect(updated.imageGeneration).toEqual({
        protocol: 'xai_images', model: 'grok-image-model', futureSetting: { keep: true },
      })
      expect((await svc.getProvider(provider.id)).imageGeneration).toEqual(updated.imageGeneration)
      const modelOnlyUpdate = await svc.updateProvider(provider.id, {
        imageGeneration: { model: 'another-image-model' },
      })
      expect(modelOnlyUpdate.imageGeneration).toEqual({
        protocol: 'xai_images', model: 'another-image-model', futureSetting: { keep: true },
      })
    })
  })

  // ─── getProvider ─────────────────────────────────────────────────────────

  describe('getProvider', () => {
    test('should return the provider by id', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput())

      const fetched = await svc.getProvider(added.id)
      expect(fetched.id).toBe(added.id)
      expect(fetched.name).toBe(added.name)
    })

    describe('ChatGPT Official provider metadata', () => {
      test('normalizes the built-in ChatGPT provider as an active provider id', async () => {
        await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
        await fs.writeFile(
          path.join(tmpDir, 'echoflow-code', 'providers.json'),
          JSON.stringify({ activeId: 'openai-official', providers: [] }),
          'utf-8',
        )

        const svc = new ProviderService()
        const result = await svc.listProviders()

        expect(result.activeId).toBe('openai-official')
        expect(result.providers).toEqual([])
      })

      test('returns built-in ChatGPT provider metadata without persisting secrets', async () => {
        const svc = new ProviderService()
        const provider = await svc.getProvider('openai-official')

        expect(provider).toMatchObject({
          id: 'openai-official',
          presetId: 'openai-official',
          name: 'ChatGPT Official',
          apiKey: '',
          apiFormat: 'openai_responses',
          runtimeKind: 'openai_oauth',
          models: {
            main: 'gpt-6-sol',
            haiku: 'gpt-6-luna',
            sonnet: 'gpt-6-sol',
            opus: 'gpt-6-astra',
          },
        })
      })

      test('persists OAuth model mappings and restores them when the provider is activated again', async () => {
        const svc = new ProviderService()
        const configured = {
          main: 'gpt-6-astra',
          fable: 'gpt-6-luna',
          haiku: 'gpt-6-luna',
          sonnet: 'gpt-6-astra',
          opus: 'gpt-6-astra',
        }

        await svc.updateOfficialProviderModels('openai-official', configured)
        await svc.activateProvider('openai-official')

        expect(await svc.getOfficialProviderModels('openai-official')).toEqual(configured)
        expect((await readProvidersConfig()).officialProviderModels).toEqual({
          'openai-official': configured,
        })
        const settings = await readSettings()
        expect(settings.model).toBe('gpt-6-astra')
        expect(settings.env).toMatchObject({
          ANTHROPIC_MODEL: 'gpt-6-astra',
          ANTHROPIC_DEFAULT_FABLE_MODEL: 'gpt-6-luna',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gpt-6-luna',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'gpt-6-astra',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-6-astra',
        })
        expect(readActiveProviderManagedEnv(tmpDir)).toMatchObject({
          ANTHROPIC_MODEL: 'gpt-6-astra',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-6-astra',
        })
      })

      test('updates Claude OAuth aliases without replacing unrelated user env', async () => {
        await fs.writeFile(
          path.join(tmpDir, 'settings.json'),
          JSON.stringify({ env: { USER_CUSTOM_ENV: 'keep-me' }, futureSetting: true }),
        )
        const svc = new ProviderService()

        await svc.updateOfficialProviderModels('claude-official', {
          main: 'claude-sonnet-5',
          fable: 'claude-fable-5-1',
          haiku: 'claude-haiku-4-5',
          sonnet: 'claude-sonnet-5',
          opus: 'claude-opus-5-5',
        })

        const userSettings = JSON.parse(
          await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf8'),
        ) as Record<string, unknown>
        expect(userSettings).toMatchObject({
          model: 'claude-sonnet-5',
          futureSetting: true,
          env: {
            USER_CUSTOM_ENV: 'keep-me',
            ANTHROPIC_MODEL: 'claude-sonnet-5',
            ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-1',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
          },
        })
      })

      test('activating ChatGPT Official writes OpenAI OAuth runtime env without Anthropic auth or proxy env', async () => {
        const svc = new ProviderService()

        await svc.activateProvider('openai-official')

        const config = await readProvidersConfig()
        const settings = await readSettings()
        expect(config.activeId).toBe('openai-official')
        const env = settings.env as Record<string, string>
        expect(readEnvWithLegacy(env, 'OPENAI_OAUTH_PROVIDER')).toBe('1')
        expect(env.OPENAI_CODEX_OAUTH_FILE).toBe(
          path.join(getEchoFlowInternalDir(tmpDir), 'openai-oauth.json'),
        )
        expect(env.ANTHROPIC_MODEL).toBe('gpt-6-sol')
        expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gpt-6-luna')
        expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('gpt-6-sol')
        expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gpt-6-astra')
        expect(typeof env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS).toBe('string')
        expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
          'gpt-6-sol': 258_400,
          'gpt-6.1-sol': 258_400,
          'gpt-6.1-terra': 475_000,
          'gpt-6-luna': 258_400,
          'gpt-5.6-sol': 353_400,
          'gpt-5.6-terra': 353_400,
          'gpt-5.6-luna': 353_400,
          'gpt-5.3-codex': 258_400,
          'gpt-5.4': 950_000,
          'gpt-5.5': 258_400,
          'gpt-5.4-mini': 258_400,
          'gpt-6-astra': 258_400,
        })
        expect(env.ANTHROPIC_BASE_URL).toBeUndefined()
        expect(env.ANTHROPIC_API_KEY).toBeUndefined()
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
      })

      test('activating ChatGPT Official clears stale managed provider env', async () => {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_responses',
          baseUrl: 'https://api.example.com/openai',
          models: {
            main: 'provider-main',
            haiku: 'provider-haiku',
            sonnet: 'provider-sonnet',
            opus: 'provider-opus',
          },
        }))
        await svc.activateProvider(provider.id)
        expect(((await readSettings()).env as Record<string, string>).ANTHROPIC_BASE_URL).toContain('/proxy')

        await svc.activateProvider('openai-official')

        const settings = await readSettings()
        const env = settings.env as Record<string, string>
        expect(readEnvWithLegacy(env, 'OPENAI_OAUTH_PROVIDER')).toBe('1')
        expect(env.OPENAI_CODEX_OAUTH_FILE).toBe(
          path.join(getEchoFlowInternalDir(tmpDir), 'openai-oauth.json'),
        )
        expect(env.ANTHROPIC_BASE_URL).toBeUndefined()
        expect(env.ANTHROPIC_API_KEY).toBeUndefined()
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
      })

      test('auth status reports ChatGPT Official from the desktop OpenAI token file', async () => {
        await fs.mkdir(getEchoFlowInternalDir(tmpDir), { recursive: true })
        await fs.writeFile(
          path.join(getEchoFlowInternalDir(tmpDir), 'openai-oauth.json'),
          JSON.stringify({
            accessToken: 'openai-access',
            refreshToken: 'openai-refresh',
            expiresAt: Date.now() + 60 * 60_000,
            email: 'user@example.com',
            accountId: 'acct_123',
          }),
          'utf-8',
        )

        const svc = new ProviderService()
        await svc.activateProvider('openai-official')

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: true,
          source: 'openai-oauth',
          activeProvider: 'ChatGPT Official',
        })
      })

      test('auth status reports Claude Official from the desktop Claude token file', async () => {
        await fs.mkdir(getEchoFlowInternalDir(tmpDir), { recursive: true })
        await fs.writeFile(
          path.join(getEchoFlowInternalDir(tmpDir), 'oauth.json'),
          JSON.stringify({
            accessToken: 'claude-access',
            refreshToken: 'claude-refresh',
            expiresAt: Date.now() + 60 * 60_000,
            scopes: [],
            subscriptionType: 'pro',
          }),
          'utf-8',
        )

        const svc = new ProviderService()

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: true,
          source: 'claude-oauth',
          activeProvider: 'Claude Official',
        })
      })

      test('auth status reports ChatGPT Official as unauthenticated when the OpenAI token file is missing', async () => {
        const svc = new ProviderService()
        await svc.activateProvider('openai-official')

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: false,
          source: 'none',
          activeProvider: 'ChatGPT Official',
        })
      })

      test('activating another provider clears ChatGPT Official runtime markers', async () => {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput())

        await svc.activateProvider('openai-official')
        await svc.activateProvider(provider.id)

        const env = (await readSettings()).env as Record<string, string>
        expect(readEnvWithLegacy(env, 'OPENAI_OAUTH_PROVIDER')).toBeUndefined()
        expect(env.OPENAI_CODEX_OAUTH_FILE).toBeUndefined()
        expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
        expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-test-key-123')
      })
    })

    describe('Grok Official provider metadata', () => {
      test('keeps discovered capabilities in launch env and removes stale snapshots from settings', async () => {
        const catalog = [{
          value: 'grok-future-release', label: 'Future', description: '',
          supportsReasoningEffort: true, reasoningEffort: 'low', reasoningEfforts: ['low', 'xhigh', 'max'],
        }]
        setGrokRuntimeModelCatalog(catalog)
        try {
          const svc = new ProviderService()
          await svc.updateManagedSettings({ env: {
            ECHOFLOW_GROK_MODEL_CATALOG: 'stale-catalog', USER_CUSTOM_ENV: 'preserved',
          } })
          await svc.activateProvider('grok-official')
          const persistedEnv = (await readSettings()).env as Record<string, string>
          expect(readEnvWithLegacy(persistedEnv, 'GROK_MODEL_CATALOG')).toBeUndefined()
          expect(persistedEnv.USER_CUSTOM_ENV).toBe('preserved')
          const runtimeEnv = await svc.getProviderRuntimeEnv('grok-official')
          expect(JSON.parse(readEnvWithLegacy(runtimeEnv, 'GROK_MODEL_CATALOG')!)).toEqual(catalog)

          await svc.updateManagedSettings({ env: { ...persistedEnv, ECHOFLOW_GROK_MODEL_CATALOG: 'stale-catalog' } })
          await svc.activateOfficial()
          expect(((await readSettings()).env as Record<string, string>).ECHOFLOW_GROK_MODEL_CATALOG).toBeUndefined()
        } finally {
          setGrokRuntimeModelCatalog(GROK_MODEL_CATALOG)
        }
      })

      test('normalizes the built-in Grok provider and appends it to legacy provider order', async () => {
        await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
        await fs.writeFile(
          path.join(tmpDir, 'echoflow-code', 'providers.json'),
          JSON.stringify({
            activeId: 'grok-official',
            providers: [],
            providerOrder: ['claude-official', 'openai-official'],
          }),
          'utf-8',
        )

        const svc = new ProviderService()
        const result = await svc.listProviders()

        expect(result.activeId).toBe('grok-official')
        expect(result.providers).toEqual([])
        expect(result.providerOrder).toEqual([
          'claude-official',
          'openai-official',
          'grok-official',
          'deepseek-account',
        ])
      })

      test('returns and activates built-in Grok metadata while clearing OpenAI OAuth runtime env', async () => {
        const svc = new ProviderService()
        const provider = await svc.getProvider('grok-official')

        expect(provider).toMatchObject({
          id: 'grok-official',
          presetId: 'grok-official',
          name: 'Grok Official',
          apiKey: '',
          apiFormat: 'openai_chat',
          runtimeKind: 'grok_oauth',
          models: {
            main: 'grok-4.7',
            haiku: 'grok-4.7',
            sonnet: 'grok-4.7',
            opus: 'grok-4.7',
          },
        })

        await svc.activateProvider('openai-official')
        await svc.activateProvider('grok-official')

        const config = await readProvidersConfig()
        const env = (await readSettings()).env as Record<string, string>
        expect(config.activeId).toBe('grok-official')
        expect(readEnvWithLegacy(env, 'GROK_OAUTH_PROVIDER')).toBe('1')
        expect(env.GROK_OAUTH_FILE).toBe(
          path.join(getEchoFlowInternalDir(tmpDir), 'grok-oauth.json'),
        )
        expect(env.ANTHROPIC_MODEL).toBe('grok-4.7')
        expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('grok-4.7')
        expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('grok-4.7')
        expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('grok-4.7')
        expect(readEnvWithLegacy(env, 'OPENAI_OAUTH_PROVIDER')).toBeUndefined()
        expect(env.OPENAI_CODEX_OAUTH_FILE).toBeUndefined()
      })

      test('auth status reports Grok Official from the isolated Grok token file', async () => {
        await fs.mkdir(getEchoFlowInternalDir(tmpDir), { recursive: true })
        await fs.writeFile(
          path.join(getEchoFlowInternalDir(tmpDir), 'grok-oauth.json'),
          JSON.stringify({
            accessToken: 'grok-access',
            refreshToken: 'grok-refresh',
            expiresAt: Date.now() + 60 * 60_000,
            email: 'grok@example.com',
            clientId: 'grok-client',
          }),
          'utf-8',
        )

        const svc = new ProviderService()
        await svc.activateProvider('grok-official')

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: true,
          source: 'grok-oauth',
          activeProvider: 'Grok Official',
        })
      })

      test('auth status reports Grok Official as unauthenticated without an isolated token file', async () => {
        const svc = new ProviderService()
        await svc.activateProvider('grok-official')

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: false,
          source: 'none',
          activeProvider: 'Grok Official',
        })
      })
    })

    describe('DeepSeek Account provider', () => {
      test('is a built-in Anthropic-compatible provider on the deepseek preset models', async () => {
        const svc = new ProviderService()
        const provider = await svc.getProvider('deepseek-account')

        expect(provider).toMatchObject({
          id: 'deepseek-account',
          presetId: 'deepseek',
          name: 'DeepSeek Account',
          apiKey: '',
          apiFormat: 'anthropic',
          baseUrl: 'https://api.deepseek.com/anthropic',
          runtimeKind: 'deepseek_oauth',
        })
        expect(provider.models).toEqual({
          main: 'deepseek-flash[1m]',
          fable: 'deepseek-flash[1m]',
          haiku: 'deepseek-flash[1m]',
          sonnet: 'deepseek-flash[1m]',
          opus: 'deepseek-flash[1m]',
        })
        expect(provider.modelContextWindows?.['deepseek-flash']).toBe(1_000_000)
      })

      test('a CLI reading an index the startup migration has not rewritten yet gets account model ids', async () => {
        await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
        await fs.writeFile(
          path.join(tmpDir, 'echoflow-code', 'providers.json'),
          JSON.stringify({
            schemaVersion: 7,
            activeId: 'deepseek-account',
            providers: [],
            officialProviderModels: {
              'deepseek-account': {
                main: 'deepseek-v4-pro[1m]',
                haiku: 'deepseek-v4-flash',
                sonnet: 'deepseek-v4-pro[1m]',
                opus: 'deepseek-v4-pro[1m]',
              },
            },
          }),
          'utf-8',
        )

        const env = readActiveProviderManagedEnv(tmpDir)
        expect(env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-flash')
        expect(env?.ANTHROPIC_MODEL).toBe('deepseek-v4-pro[1m]')
        expect(env?.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe(
          'thinking,effort,adaptive_thinking,xhigh_effort,max_effort',
        )
      })

      test('activation writes account markers and never an API key or bearer token', async () => {
        const svc = new ProviderService()
        await svc.activateProvider('grok-official')
        await svc.activateProvider('deepseek-account')

        const config = await readProvidersConfig()
        const env = (await readSettings()).env as Record<string, string>
        expect(config.activeId).toBe('deepseek-account')
        expect(readEnvWithLegacy(env, 'DEEPSEEK_OAUTH_PROVIDER')).toBe('1')
        expect(env.DEEPSEEK_OAUTH_FILE).toBe(
          path.join(getEchoFlowInternalDir(tmpDir), 'deepseek-oauth.json'),
        )
        expect(env.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic')
        for (const key of [
          'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL',
          'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
          'ANTHROPIC_DEFAULT_OPUS_MODEL',
        ]) {
          expect(env[key]).toBe('deepseek-flash[1m]')
        }
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
        expect(env.ANTHROPIC_API_KEY).toBe('deepseek-oauth-dummy-key')
        // The previously active OAuth provider's markers are cleared.
        expect(readEnvWithLegacy(env, 'GROK_OAUTH_PROVIDER')).toBeUndefined()
        expect(env.GROK_OAUTH_FILE).toBeUndefined()
      })

      test('does not leak into proxy routing and reports auth from its own grant file', async () => {
        const svc = new ProviderService()
        await svc.activateProvider('deepseek-account')
        await expect(svc.getProviderForProxy()).resolves.toBeNull()
        await expect(svc.getProviderForProxy('deepseek-account')).resolves.toBeNull()

        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: false,
          source: 'none',
          activeProvider: 'DeepSeek Account',
        })

        await fs.mkdir(getEchoFlowInternalDir(tmpDir), { recursive: true })
        await fs.writeFile(
          path.join(getEchoFlowInternalDir(tmpDir), 'deepseek-oauth.json'),
          JSON.stringify({
            token: 'dsh_test_account_token',
            issuer: 'https://platform.deepseek.com',
            deviceId: 'device-1',
          }),
          'utf-8',
        )
        await expect(svc.checkAuthStatus()).resolves.toMatchObject({
          hasAuth: true,
          source: 'deepseek-oauth',
          activeProvider: 'DeepSeek Account',
        })
      })

      test('keeps the model mapping a user saved for the built-in provider', async () => {
        const svc = new ProviderService()
        await svc.updateOfficialProviderModels('deepseek-account', {
          main: 'deepseek-v4-flash',
          haiku: 'deepseek-v4-flash',
          sonnet: 'deepseek-v4-flash',
          opus: 'deepseek-v4-flash',
        })
        await svc.activateProvider('deepseek-account')

        const env = (await readSettings()).env as Record<string, string>
        expect(env.ANTHROPIC_MODEL).toBe('deepseek-v4-flash')
        expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash')
      })
    })

    test('should throw 404 for non-existent id', async () => {
      const svc = new ProviderService()

      try {
        await svc.getProvider('non-existent-id')
        expect(true).toBe(false) // should not reach here
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(404)
      }
    })
  })

  // ─── updateProvider ──────────────────────────────────────────────────────

  describe('updateProvider', () => {
    test('should update provider fields', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput())

      const updated = await svc.updateProvider(added.id, {
        name: 'Updated Name',
        baseUrl: 'https://new-api.example.com',
      })

      expect(updated.name).toBe('Updated Name')
      expect(updated.baseUrl).toBe('https://new-api.example.com')
      // unchanged fields preserved
      expect(updated.apiKey).toBe('sk-test-key-123')
    })

    test('should throw 404 for non-existent provider', async () => {
      const svc = new ProviderService()

      try {
        await svc.updateProvider('non-existent-id', { name: 'X' })
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(404)
      }
    })

    test('updating active provider should re-sync settings.json', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput())
      await svc.activateProvider(added.id)

      await svc.updateProvider(added.id, {
        baseUrl: 'https://new-api.example.com',
        apiKey: 'sk-new-key',
      })

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_BASE_URL).toBe('https://new-api.example.com')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-new-key')
      expect(env.ANTHROPIC_API_KEY).toBe('')
      expect(env.ANTHROPIC_MODEL).toBe('model-main')
    })

    test('editing an existing provider persists supportsNestedToolResultMedia and reroutes it through the proxy', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput())
      await svc.activateProvider(added.id)

      // Default: nested media preserved, direct connection.
      let settings = await readSettings()
      let env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')

      const updated = await svc.updateProvider(added.id, { supportsNestedToolResultMedia: false })

      expect(updated.supportsNestedToolResultMedia).toBe(false)

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_BASE_URL).toContain('127.0.0.1')
      expect(env.ANTHROPIC_API_KEY).toBe('proxy-managed')

      // Editing back to nested media restores the direct connection.
      const reverted = await svc.updateProvider(added.id, { supportsNestedToolResultMedia: true })
      expect(reverted.supportsNestedToolResultMedia).toBe(true)

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
    })

    test('updating active provider should override and clear auto compact window', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput({ autoCompactWindow: 64000 }))
      await svc.activateProvider(added.id)

      let settings = await readSettings()
      let env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('64000')

      await svc.updateProvider(added.id, { autoCompactWindow: 32000 })

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('32000')

      await svc.updateProvider(added.id, { autoCompactWindow: null })

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
    })

    test('should normalize empty model mappings before syncing settings', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'gpt-5.5',
          haiku: '',
          sonnet: '',
          opus: '',
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_MODEL).toBe('gpt-5.5')
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gpt-5.5')
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('gpt-5.5')
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gpt-5.5')
    })

    test('updating active provider should override and clear model context windows', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput({
        modelContextWindows: { 'model-main': 300000 },
      }))
      await svc.activateProvider(added.id)

      let settings = await readSettings()
      let env = settings.env as Record<string, string>
      expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
        'model-main': 300000,
      })

      await svc.updateProvider(added.id, {
        modelContextWindows: { 'model-main': 500000 },
      })

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
        'model-main': 500000,
      })

      await svc.updateProvider(added.id, { modelContextWindows: null })

      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS).toBeUndefined()
    })

    test('updating an active provider drives image routing in both directions', async () => {
      const svc = new ProviderService()
      const added = await svc.addProvider(sampleInput())
      await svc.activateProvider(added.id)

      await svc.updateProvider(added.id, {
        imageGeneration: {
          model: 'image-model',
          baseUrl: 'https://images.example.test/v1',
          apiKey: 'image-secret',
        },
      })
      let settings = await readSettings()
      let env = settings.env as Record<string, string>
      expect(env).toMatchObject({
        ECHOFLOW_IMAGE_PROVIDER_KIND: 'openai_images',
        ECHOFLOW_IMAGE_PROVIDER_ID: added.id,
        ECHOFLOW_IMAGE_BASE_URL: 'https://images.example.test/v1',
        ECHOFLOW_IMAGE_API_KEY: 'image-secret',
        ECHOFLOW_IMAGE_MODEL: 'image-model',
      })

      const updated = await svc.updateProvider(added.id, { imageGeneration: null })
      expect(updated.imageGeneration).toBeUndefined()
      settings = await readSettings()
      env = settings.env as Record<string, string>
      expect(readEnvWithLegacy(env, 'IMAGE_PROVIDER_KIND')).toBeUndefined()
      expect(readEnvWithLegacy(env, 'IMAGE_API_KEY')).toBeUndefined()
    })
  })

  // ─── deleteProvider ──────────────────────────────────────────────────────

  describe('deleteProvider', () => {
    test('should delete an inactive provider', async () => {
      const svc = new ProviderService()
      await svc.addProvider(sampleInput({ name: 'First' }))
      const second = await svc.addProvider(sampleInput({ name: 'Second' }))

      // Second is inactive, so deletion should succeed
      await svc.deleteProvider(second.id)

      const { providers } = await svc.listProviders()
      expect(providers).toHaveLength(1)
      expect(providers[0].name).toBe('First')
    })

    test('should throw 409 when deleting an active provider', async () => {
      const svc = new ProviderService()
      const active = await svc.addProvider(sampleInput())
      await svc.activateProvider(active.id)

      try {
        await svc.deleteProvider(active.id)
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(409)
      }
    })

    test('should throw 404 when deleting non-existent provider', async () => {
      const svc = new ProviderService()

      try {
        await svc.deleteProvider('non-existent-id')
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(404)
      }
    })
  })

  // ─── reorderProviders ────────────────────────────────────────────────────

  describe('reorderProviders', () => {
    test('should reorder providers to match the given id order and persist it', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      const b = await svc.addProvider(sampleInput({ name: 'B' }))
      const c = await svc.addProvider(sampleInput({ name: 'C' }))

      const result = await svc.reorderProviders([c.id, a.id, b.id])
      expect(result.providers.map((p) => p.name)).toEqual(['C', 'A', 'B'])

      // Persisted order survives a fresh read
      const { providers } = await svc.listProviders()
      expect(providers.map((p) => p.name)).toEqual(['C', 'A', 'B'])

      const config = await readProvidersConfig()
      expect((config.providers as Array<{ name: string }>).map((p) => p.name)).toEqual(['C', 'A', 'B'])
    })

    test('should persist display order including built-in official providers', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      const b = await svc.addProvider(sampleInput({ name: 'B' }))

      const result = await svc.reorderProviders([
        'openai-official',
        b.id,
        'claude-official',
        a.id,
        'grok-official',
        'deepseek-account',
      ])

      expect(result.providerOrder).toEqual([
        'openai-official',
        b.id,
        'claude-official',
        a.id,
        'grok-official',
        'deepseek-account',
      ])
      expect(result.providers.map((p) => p.id)).toEqual([b.id, a.id])

      const listed = await svc.listProviders()
      expect(listed.providerOrder).toEqual([
        'openai-official',
        b.id,
        'claude-official',
        a.id,
        'grok-official',
        'deepseek-account',
      ])

      const config = await readProvidersConfig()
      expect(config.providerOrder).toEqual([
        'openai-official',
        b.id,
        'claude-official',
        a.id,
        'grok-official',
        'deepseek-account',
      ])
    })

    test('should not change activeId when reordering', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      const b = await svc.addProvider(sampleInput({ name: 'B' }))
      await svc.activateProvider(a.id)

      await svc.reorderProviders([b.id, a.id])

      const { activeId } = await svc.listProviders()
      expect(activeId).toBe(a.id)
    })

    test('should throw 400 when orderedIds is missing a provider', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      await svc.addProvider(sampleInput({ name: 'B' }))

      try {
        await svc.reorderProviders([a.id])
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(400)
      }
    })

    test('should throw 400 when orderedIds contains an unknown id', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      const b = await svc.addProvider(sampleInput({ name: 'B' }))

      try {
        await svc.reorderProviders([a.id, b.id, 'ghost-id'])
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(400)
      }
    })

    test('should throw 400 when orderedIds contains duplicates', async () => {
      const svc = new ProviderService()
      const a = await svc.addProvider(sampleInput({ name: 'A' }))
      await svc.addProvider(sampleInput({ name: 'B' }))

      try {
        await svc.reorderProviders([a.id, a.id])
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(400)
      }
    })
  })

  // ─── activateProvider ────────────────────────────────────────────────────

  describe('activateProvider', () => {
    test('should activate a provider with a valid model', async () => {
      const svc = new ProviderService()
      const first = await svc.addProvider(sampleInput({ name: 'First' }))
      const second = await svc.addProvider(
        sampleInput({
          name: 'Second',
          baseUrl: 'https://second-api.example.com',
          apiKey: 'sk-second-key',
        }),
      )

      await svc.activateProvider(second.id)

      // Second should now be active
      const { activeId, providers } = await svc.listProviders()
      expect(activeId).toBe(second.id)
      expect(providers.find((p) => p.id === first.id)).toBeDefined()
      expect(providers.find((p) => p.id === second.id)).toBeDefined()
    })

    test('should write correct settings.json on activation', async () => {
      const svc = new ProviderService()
      await svc.addProvider(sampleInput({ name: 'First' }))
      const second = await svc.addProvider(
        sampleInput({
          name: 'Second',
          baseUrl: 'https://second-api.example.com',
          apiKey: 'sk-second-key',
        }),
      )

      await svc.activateProvider(second.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ANTHROPIC_BASE_URL).toBe('https://second-api.example.com')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-second-key')
      expect(env.ANTHROPIC_API_KEY).toBe('')
      expect(second.toolSearchEnabled).toBe(false)
      expect(env.ENABLE_TOOL_SEARCH).toBe('false')
      expect(env.ANTHROPIC_MODEL).toBe('model-main')
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('model-haiku')
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('model-sonnet')
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('model-opus')
      expect(env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0')
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
    })

    test('should persist explicitly enabled tool search for native Anthropic providers', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        toolSearchEnabled: true,
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.ENABLE_TOOL_SEARCH).toBe('true')

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.ENABLE_TOOL_SEARCH).toBe('true')
    })

    test('should persist disabled experimental betas on activation and runtime env', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        disableExperimentalBetas: true,
      }))

      expect(provider.disableExperimentalBetas).toBe(true)
      const config = await readProvidersConfig()
      expect((config.providers as Array<Record<string, unknown>>)[0]?.disableExperimentalBetas).toBe(true)

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1')

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1')

      const updated = await svc.updateProvider(provider.id, { disableExperimentalBetas: false })
      expect(updated.disableExperimentalBetas).toBeUndefined()

      const clearedSettings = await readSettings()
      const clearedEnv = clearedSettings.env as Record<string, string>
      expect(clearedEnv.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBeUndefined()

      const clearedRuntimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(clearedRuntimeEnv.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBeUndefined()
    })

    test('should preserve attribution header for Claude-prefixed provider models', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        models: {
          main: 'Claude Sonnet 4.6',
          haiku: 'Claude Haiku 4.5',
          sonnet: 'Claude Sonnet 4.6',
          opus: 'Claude Opus 4.7',
        },
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1')

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1')
    })

    test('should honor provider auth env strategies on activation and runtime env', async () => {
      const svc = new ProviderService()

      const apiKeyProvider = await svc.addProvider(sampleInput({
        apiKey: 'sk-api-key',
        authStrategy: 'api_key',
      }))
      await svc.activateProvider(apiKeyProvider.id)
      let env = (await readSettings()).env as Record<string, string>
      expect(env.ANTHROPIC_API_KEY).toBe('sk-api-key')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()

      const bearerProvider = await svc.addProvider(sampleInput({
        apiKey: 'sk-bearer',
        authStrategy: 'auth_token_empty_api_key',
      }))
      await svc.activateProvider(bearerProvider.id)
      env = (await readSettings()).env as Record<string, string>
      expect(env.ANTHROPIC_API_KEY).toBe('')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-bearer')

      const dualProvider = await svc.addProvider(sampleInput({
        apiKey: 'sk-dual',
        authStrategy: 'dual_same_token',
      }))
      const runtimeEnv = await svc.getProviderRuntimeEnv(dualProvider.id)
      expect(runtimeEnv.ANTHROPIC_API_KEY).toBe('sk-dual')
      expect(runtimeEnv.ANTHROPIC_AUTH_TOKEN).toBe('sk-dual')

      const dummyProvider = await svc.addProvider(sampleInput({
        apiKey: '',
        authStrategy: 'dual_dummy',
      }))
      const dummyRuntimeEnv = await svc.getProviderRuntimeEnv(dummyProvider.id)
      expect(dummyRuntimeEnv.ANTHROPIC_API_KEY).toBe('dummy')
      expect(dummyRuntimeEnv.ANTHROPIC_AUTH_TOKEN).toBe('dummy')
    })

    test('proxy providers keep transient desktop auth out of persisted settings', async () => {
      const originalLocalAccessToken = readLegacyProductEnv('LOCAL_ACCESS_TOKEN')
      process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'desktop-local-secret'

      try {
        const svc = new ProviderService()
        for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
          const provider = await svc.addProvider(sampleInput({
            apiFormat,
            authStrategy: 'auth_token',
          }))

          await svc.activateProvider(provider.id)

          const settings = await readSettings()
          const env = settings.env as Record<string, string>
          expect(env.ANTHROPIC_API_KEY).toBe('proxy-managed')
          expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
          expect(env.ENABLE_TOOL_SEARCH).toBeUndefined()
          expect(JSON.stringify(settings)).not.toContain('desktop-local-secret')
        }
      } finally {
        if (originalLocalAccessToken === undefined) {
          deleteEnvWithLegacy(process.env, 'LOCAL_ACCESS_TOKEN')
        } else {
          process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = originalLocalAccessToken
        }
      }
    })

    test.each([
      ['xuanshuapi', 'https://www.xuanshuapi.com', 'claude-sonnet-5'],
      ['fennoai', 'https://api.fenno.ai', 'claude-sonnet-5'],
      ['qiniuai', 'https://api.qnaigc.com', 'deepseek/deepseek-v4-pro'],
    ])('keeps legacy %s providers editable and usable after retirement', async (presetId, baseUrl, model) => {
      // This is an old on-disk record: auth/context fields were not always persisted.
      const legacyProvider = {
        id: `saved-${presetId}`,
        ...sampleInput({ presetId, baseUrl, models: { main: model, haiku: model, sonnet: model, opus: model } }),
      }
      await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
      await fs.writeFile(path.join(tmpDir, 'echoflow-code', 'providers.json'), JSON.stringify({
        providers: [legacyProvider],
        activeId: legacyProvider.id,
      }))

      const svc = new ProviderService()
      expect((await svc.listProviders()).providers).toEqual([expect.objectContaining(legacyProvider)])

      await svc.updateProvider(legacyProvider.id, { name: 'Renamed saved provider' })
      await svc.activateProvider(legacyProvider.id)
      const restarted = new ProviderService()
      expect(await restarted.getProvider(legacyProvider.id)).toMatchObject({
        ...legacyProvider,
        name: 'Renamed saved provider',
      })
      expect((await restarted.listProviders()).activeId).toBe(legacyProvider.id)

      const runtimeEnv = await restarted.getProviderRuntimeEnv(legacyProvider.id)
      const settingsEnv = (await readSettings()).env as Record<string, string>
      for (const env of [runtimeEnv, settingsEnv]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_AUTH_TOKEN: legacyProvider.apiKey,
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_MODEL: model,
        })
        expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)[model]).toBe(1000000)
        if (presetId === 'xuanshuapi') {
          expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('claude-sonnet-5')
        }
      }
    })

    test('should include preset default env on activation and runtime env', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        presetId: 'shengsuanyun',
        baseUrl: 'https://router.shengsuanyun.com/api',
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.API_TIMEOUT_MS).toBe('3000000')
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
      expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
        'anthropic/claude-sonnet-4.6': 1000000,
        'anthropic/claude-haiku-4.5:thinking': 200000,
        'anthropic/claude-opus-4.7': 1000000,
      })

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.API_TIMEOUT_MS).toBe('3000000')
      expect(runtimeEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
      expect(runtimeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
      expect(JSON.parse(runtimeEnv.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
        'anthropic/claude-sonnet-4.6': 1000000,
        'anthropic/claude-haiku-4.5:thinking': 200000,
        'anthropic/claude-opus-4.7': 1000000,
      })

      await svc.activateOfficial()
      const clearedSettings = await readSettings()
      const clearedEnv = (clearedSettings.env as Record<string, string> | undefined) ?? {}
      expect(clearedEnv.API_TIMEOUT_MS).toBeUndefined()
      expect(clearedEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined()
      expect(clearedEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
      expect(clearedEnv.CLAUDE_CODE_ATTRIBUTION_HEADER).toBeUndefined()
      expect(clearedEnv.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS).toBeUndefined()
    })

    test('auth status treats preset default auth as active provider auth', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        presetId: 'lmstudio',
        apiKey: '',
        authStrategy: 'auth_token_empty_api_key',
        models: {
          main: 'lmstudio-model',
          haiku: 'lmstudio-model',
          sonnet: 'lmstudio-model',
          opus: 'lmstudio-model',
        },
      }))
      await svc.activateProvider(provider.id)

      const status = await svc.checkAuthStatus()

      expect(status).toEqual({
        hasAuth: true,
        source: 'agentmates-provider',
        activeProvider: provider.name,
      })
    })

    test('auth status treats dummy proxy auth as active provider auth', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        apiKey: '',
        apiFormat: 'openai_chat',
      }))
      await svc.activateProvider(provider.id)

      const status = await svc.checkAuthStatus()

      expect(status).toEqual({
        hasAuth: true,
        source: 'agentmates-provider',
        activeProvider: provider.name,
      })
    })

    test('provider auto compact window should override preset default env on activation and runtime env', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        presetId: 'custom',
        autoCompactWindow: 32000,
      }))

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('32000')

      const runtimeEnv = await svc.getProviderRuntimeEnv(provider.id)
      expect(runtimeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('32000')
    })

    test('should preserve existing settings.json fields on activation', async () => {
      // Pre-seed settings with an extra field
      await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
      await fs.writeFile(
        path.join(tmpDir, 'echoflow-code', 'settings.json'),
        JSON.stringify({ theme: 'dark', env: { CUSTOM_VAR: 'keep-me' } }),
      )

      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      // Re-activate to verify merge behavior
      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      expect(settings.theme).toBe('dark')
      const env = settings.env as Record<string, string>
      expect(env.CUSTOM_VAR).toBe('keep-me')
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
    })

    test('should recover malformed managed settings before activation sync', async () => {
      await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
      await fs.writeFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), '{not json', 'utf-8')

      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      await svc.activateProvider(provider.id)

      const settings = await readSettings()
      const env = settings.env as Record<string, string>
      const files = await fs.readdir(path.join(tmpDir, 'echoflow-code'))

      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
      expect(files.some((name) => name.startsWith('settings.json.invalid-'))).toBe(true)
    })

    test('should throw 404 for non-existent provider id', async () => {
      const svc = new ProviderService()

      try {
        await svc.activateProvider('non-existent-id')
        expect(true).toBe(false)
      } catch (err: unknown) {
        const apiErr = err as { statusCode: number }
        expect(apiErr.statusCode).toBe(404)
      }
    })

    test('activeId should be persisted in providers.json', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      await svc.activateProvider(provider.id)

      const config = await readProvidersConfig()
      expect(config.activeId).toBe(provider.id)
    })
  })

  // ─── checkAuthStatus(providerId) ─────────────────────────────────────────

  describe('checkAuthStatus for an explicitly selected provider', () => {
    let originalApiKey: string | undefined
    let originalAuthToken: string | undefined

    beforeEach(() => {
      originalApiKey = process.env.ANTHROPIC_API_KEY
      originalAuthToken = process.env.ANTHROPIC_AUTH_TOKEN
      delete process.env.ANTHROPIC_API_KEY
      delete process.env.ANTHROPIC_AUTH_TOKEN
    })

    afterEach(() => {
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = originalApiKey
      if (originalAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
      else process.env.ANTHROPIC_AUTH_TOKEN = originalAuthToken
    })

    async function writeGrant(file: string, value: Record<string, unknown>) {
      await fs.mkdir(getEchoFlowInternalDir(tmpDir), { recursive: true })
      await fs.writeFile(path.join(getEchoFlowInternalDir(tmpDir), file), JSON.stringify(value), 'utf-8')
    }

    async function writeOriginalSettingsAuth() {
      await fs.writeFile(
        path.join(tmpDir, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'fake-original-settings-token' } }),
        'utf-8',
      )
    }

    test('a saved provider with its own key has auth while the global default has none', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())

      // Global default: Claude Official without OAuth or ambient credentials.
      await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: false, source: 'none' })
      await expect(svc.checkAuthStatus(provider.id)).resolves.toEqual({
        hasAuth: true,
        source: 'agentmates-provider',
        activeProvider: 'Test Provider',
      })
    })

    test('a saved provider without its own key ignores ambient credentials', async () => {
      const svc = new ProviderService()
      const keyless = await svc.addProvider(sampleInput({ name: 'Keyless', apiKey: '' }))
      process.env.ANTHROPIC_API_KEY = 'fake-ambient-env-key'
      await writeOriginalSettingsAuth()

      // The global check keeps its historical fallback to ambient credentials.
      await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: true, source: 'env' })
      // A session pinned to this provider runs on the provider's own env.
      await expect(svc.checkAuthStatus(keyless.id)).resolves.toEqual({
        hasAuth: false,
        source: 'none',
        activeProvider: 'Keyless',
      })

      await svc.activateProvider(keyless.id)
      await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: true, source: 'env' })
      delete process.env.ANTHROPIC_API_KEY
      await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: true, source: 'original-settings' })
      await expect(svc.checkAuthStatus(keyless.id)).resolves.toEqual({
        hasAuth: false,
        source: 'none',
        activeProvider: 'Keyless',
      })
    })

    test('claude-official counts its desktop OAuth, then the settings file its CLI reads, never inherited env or the active provider key', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())
      await svc.activateProvider(provider.id)
      await expect(svc.checkAuthStatus()).resolves.toMatchObject({ hasAuth: true, source: 'agentmates-provider' })

      await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: false, source: 'none' })
      // An expired grant that cannot be refreshed is not a credential.
      await writeGrant('oauth.json', {
        accessToken: 'fake-expired-access',
        refreshToken: '',
        expiresAt: Date.now() - 60 * 60_000,
        scopes: [],
      })
      await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: false, source: 'none' })

      // The CLI started for this pick runs without the server's inherited
      // ANTHROPIC_* variables, so they would only end in "Not logged in".
      for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const) {
        process.env[name] = 'fake-ambient-env-credential'
        await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: false, source: 'none' })
        delete process.env[name]
      }
      // The original settings file is applied by that CLI itself, so it counts.
      await writeOriginalSettingsAuth()
      await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: true, source: 'original-settings' })

      await writeGrant('oauth.json', {
        accessToken: 'fake-claude-access',
        refreshToken: 'fake-claude-refresh',
        expiresAt: Date.now() + 60 * 60_000,
        scopes: [],
        subscriptionType: 'pro',
      })
      await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({
        hasAuth: true,
        source: 'claude-oauth',
        activeProvider: 'Claude Official',
      })
    })

    test('an explicit claude-official pick drops the env fallback the Claude Official global default keeps', async () => {
      const svc = new ProviderService()
      for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const) {
        process.env[name] = 'fake-ambient-env-credential'
        // The global default (activeId null) keeps its historical answer.
        await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: true, source: 'env' })
        await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: false, source: 'none' })
        delete process.env[name]
      }

      await writeOriginalSettingsAuth()
      await expect(svc.checkAuthStatus()).resolves.toEqual({ hasAuth: true, source: 'original-settings' })
      await expect(svc.checkAuthStatus('claude-official')).resolves.toEqual({ hasAuth: true, source: 'original-settings' })
    })

    test('built-in account providers count only their own grant files', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())
      await svc.activateProvider(provider.id)
      process.env.ANTHROPIC_API_KEY = 'fake-ambient-env-key'
      await writeOriginalSettingsAuth()

      const builtIns = [
        ['openai-official', 'ChatGPT Official', 'openai-oauth'],
        ['grok-official', 'Grok Official', 'grok-oauth'],
        ['deepseek-account', 'DeepSeek Account', 'deepseek-oauth'],
      ] as const
      for (const [id, name] of builtIns) {
        await expect(svc.checkAuthStatus(id)).resolves.toEqual({ hasAuth: false, source: 'none', activeProvider: name })
      }

      const expiresAt = Date.now() + 60 * 60_000
      await writeGrant('openai-oauth.json', {
        accessToken: 'fake-openai-access', refreshToken: 'fake-openai-refresh', expiresAt,
        email: 'user@example.com', accountId: 'acct_fixture',
      })
      await writeGrant('grok-oauth.json', {
        accessToken: 'fake-grok-access', refreshToken: 'fake-grok-refresh', expiresAt,
        email: 'grok@example.com', clientId: 'grok-client',
      })
      await writeGrant('deepseek-oauth.json', {
        token: 'dsh_fake_account_token', issuer: 'https://platform.deepseek.com', deviceId: 'device-fixture',
      })
      for (const [id, name, source] of builtIns) {
        await expect(svc.checkAuthStatus(id)).resolves.toEqual({ hasAuth: true, source, activeProvider: name })
      }
    })

    test('an unknown provider id has no auth and is not echoed back', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())
      await svc.activateProvider(provider.id)
      process.env.ANTHROPIC_API_KEY = 'fake-ambient-env-key'

      for (const id of ['missing-provider', '../providers.json', 'x'.repeat(4096)]) {
        await expect(svc.checkAuthStatus(id)).resolves.toEqual({ hasAuth: false, source: 'none' })
      }
    })
  })

  // ─── getProviderForProxy ─────────────────────────────────────────────────

  describe('getProviderForProxy', () => {
    test('should return null when no provider is active', async () => {
      const svc = new ProviderService()
      const active = await svc.getProviderForProxy()
      expect(active).toBeNull()
    })

    test('should return null for explicit ChatGPT Official proxy lookup', async () => {
      const svc = new ProviderService()

      const active = await svc.getProviderForProxy('openai-official')

      expect(active).toBeNull()
    })

    test('should return null for explicit Grok Official proxy lookup', async () => {
      const svc = new ProviderService()

      const active = await svc.getProviderForProxy('grok-official')

      expect(active).toBeNull()
    })

    test('should return the active provider proxy config', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput())
      await svc.activateProvider(provider.id)

      const active = await svc.getProviderForProxy()
      expect(active).not.toBeNull()
      expect(active!.baseUrl).toBe(provider.baseUrl)
      expect(active!.apiKey).toBe(provider.apiKey)
      expect(active!.apiFormat).toBe('anthropic')
    })

    test('should resolve preset default auth for a no-key proxy provider', async () => {
      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({
        presetId: 'lmstudio',
        apiKey: '',
        apiFormat: 'anthropic',
        supportsNestedToolResultMedia: false,
      }))

      const config = await svc.getProviderForProxy(provider.id)

      expect(config?.apiKey).toBe('lmstudio')
      expect(config?.authStrategy).toBe('auth_token_empty_api_key')
    })

    test('should return null when ChatGPT Official is the active provider', async () => {
      const svc = new ProviderService()
      await svc.activateProvider('openai-official')

      const active = await svc.getProviderForProxy()

      expect(active).toBeNull()
    })

    test('should return null when Grok Official is the active provider', async () => {
      const svc = new ProviderService()
      await svc.activateProvider('grok-official')

      const active = await svc.getProviderForProxy()

      expect(active).toBeNull()
    })
  })

  describe('handleProxyRequest', () => {
    test('preserves optional Computer Use parameters in the final Responses proxy request', async () => {
      const originalFetch = globalThis.fetch
      const computerTools = buildComputerUseTools().filter(tool =>
        ['get_app_state', 'click'].includes(tool.name),
      )
      const originalSchemas = structuredClone(computerTools.map(tool => tool.inputSchema))
      const calls: Array<{ url: string; body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
        return Response.json({
          id: 'resp_computer_schema',
          object: 'response',
          created_at: 0,
          model: 'gpt-6-astra',
          status: 'completed',
          output: [],
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_responses' }))
        await svc.activateProvider(provider.id)
        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-6-astra',
            max_tokens: 64,
            messages: [{ role: 'user', content: 'Inspect Blender' }],
            tools: computerTools.map(tool => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema,
            })),
          }),
        })

        const response = await handleProxyRequest(req, new URL(req.url))
        expect(response.status).toBe(200)
        await response.text()
        expect(calls).toHaveLength(1)
        expect(calls[0].url).toBe('https://api.example.com/v1/responses')
        const outboundTools = calls[0].body.tools as Array<{
          name: string
          strict?: boolean
          parameters: Record<string, unknown>
        }>
        expect(outboundTools).toHaveLength(computerTools.length)
        for (const [index, tool] of outboundTools.entries()) {
          expect(tool.name).toBe(computerTools[index].name)
          expect(tool.strict).toBe(false)
          expect(tool.parameters).toEqual(originalSchemas[index])
          expect(tool.parameters.required).toEqual(['app'])
        }
        expect(computerTools.map(tool => tool.inputSchema)).toEqual(originalSchemas)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('records a session trace for proxied OpenAI Chat calls', async () => {
      const originalFetch = globalThis.fetch
      const upstreamHeaders: Headers[] = []
      globalThis.fetch = offlineFetch(mock(async (_input: string | URL | Request, init?: RequestInit) => {
        upstreamHeaders.push(new Headers(init?.headers))
        return new Response(JSON.stringify({
          id: 'chatcmpl-trace',
          object: 'chat.completion',
          created: 0,
          model: 'gpt-4',
          choices: [{ index: 0, message: { role: 'assistant', content: 'trace ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-trace' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_chat', name: 'Trace Provider' }))
        await svc.activateProvider(provider.id)

        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer desktop-local-secret',
            'X-Claude-Code-Session-Id': 'session-proxy-trace',
          },
          body: JSON.stringify({
            model: 'gpt-4',
            max_tokens: 64,
            messages: [{ role: 'user', content: 'capture this call' }],
          }),
        })

        const res = await handleProxyRequest(req, new URL(req.url))
        const trace = await waitForCompletedProxyTrace('session-proxy-trace')

        expect(res.status).toBe(200)
        expect(trace.summary.apiCalls).toBe(1)
        expect(trace.calls[0]).toMatchObject({
          source: 'proxy',
          provider: {
            id: provider.id,
            name: 'Trace Provider',
            format: 'openai_chat',
          },
          model: 'gpt-4',
        })
        expect(trace.calls[0].request.body.preview).toContain('capture this call')
        if (!trace.calls[0].response) throw new Error('Missing response for the proxied OpenAI Chat call')
        expect(trace.calls[0].response.body.preview).toContain('chatcmpl-trace')
        expect(upstreamHeaders[0].get('Authorization')).toBe('Bearer sk-test-key-123')
        expect(upstreamHeaders[0].get('Authorization')).not.toContain('desktop-local-secret')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('records DeepSeek Computer Use request semantics independently of the truncated raw body', async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = offlineFetch(mock(async () => new Response(JSON.stringify({
        id: 'chatcmpl-trace-deepseek-computer-use',
        object: 'chat.completion',
        created: 0,
        model: 'deepseek-v4-flash-vision-exp',
        choices: [{ index: 0, message: { role: 'assistant', content: 'validated' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 119_000, completion_tokens: 12, total_tokens: 119_012 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })))

      const screenshotData = 'AQID'.repeat(80_000)
      const injectedContext = '<system-reminder>\n# Project rules\nUse the repository instructions.\n</system-reminder>'

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://opencode.ai/zen',
          name: 'DeepSeek V4 Flash',
          models: {
            main: 'deepseek-v4-flash-vision-exp',
            haiku: 'deepseek-v4-flash-vision-exp',
            sonnet: 'deepseek-v4-flash-vision-exp',
            opus: 'deepseek-v4-flash-vision-exp',
          },
        }))
        await svc.activateProvider(provider.id)

        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Claude-Code-Session-Id': 'session-deepseek-computer-use-trace',
          },
          body: JSON.stringify({
            model: 'deepseek-v4-flash-vision-exp',
            max_tokens: 64,
            system: [{ type: 'text', text: 'You are Claude Code.' }],
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: injectedContext },
                  { type: 'text', text: '创建并校验 large-200.json 文件' },
                ],
              },
              {
                role: 'assistant',
                content: [{
                  type: 'tool_use',
                  id: 'computer_1',
                  name: 'computer',
                  input: { action: 'screenshot' },
                }],
              },
              {
                role: 'user',
                content: [{
                  type: 'tool_result',
                  tool_use_id: 'computer_1',
                  content: [
                    { type: 'text', text: 'Computer Use state' },
                    {
                      type: 'image',
                      source: { type: 'base64', media_type: 'image/jpeg', data: screenshotData },
                    },
                  ],
                }],
              },
            ],
          }),
        })

        const response = await handleProxyRequest(req, new URL(req.url))
        const trace = await waitForCompletedProxyTrace('session-deepseek-computer-use-trace')
        const call = trace.calls[0]

        expect(response.status).toBe(200)
        expect(call.request.body.truncated).toBe(true)
        expect(() => JSON.parse(call.request.body.preview)).toThrow()
        expect(call.request.semantic).toMatchObject({
          version: 1,
          request: {
            model: 'deepseek-v4-flash-vision-exp',
            system: [{ type: 'text', text: 'You are Claude Code.' }],
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: injectedContext },
                  { type: 'text', text: '创建并校验 large-200.json 文件' },
                ],
              },
              {
                role: 'assistant',
                content: [{
                  type: 'tool_use',
                  id: 'computer_1',
                  name: 'computer',
                  input: { action: 'screenshot' },
                }],
              },
              {
                role: 'user',
                content: [{
                  type: 'tool_result',
                  tool_use_id: 'computer_1',
                  content: [
                    { type: 'text', text: 'Computer Use state' },
                    {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: 'image/jpeg',
                        bytes: 240_000,
                        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
                      },
                    },
                  ],
                }],
              },
            ],
          },
        })
        const semanticMessages = call.request.semantic?.request.messages as Array<{
          content: Array<Record<string, unknown>>
        }>
        expect(semanticMessages[2]?.content[0]).toMatchObject({
          type: 'tool_result',
          tool_use_id: 'computer_1',
        })
        expect(JSON.stringify(call.request.semantic)).not.toContain(screenshotData.slice(0, 64))
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('returns a non-streaming proxy response before trace persistence finishes', async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = offlineFetch(mock(async () => new Response(JSON.stringify({
        id: 'chatcmpl-trace-background',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-4',
        choices: [{ index: 0, message: { role: 'assistant', content: 'background trace ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })))

      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_chat' }))
      await svc.activateProvider(provider.id)
      const { releaseWrite, writeBlocked } = blockNextTraceAppend()
      let released = false
      let responsePromise: Promise<Response> | undefined

      try {
        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Claude-Code-Session-Id': 'session-non-stream-background-trace',
          },
          body: JSON.stringify({
            model: 'gpt-4',
            max_tokens: 64,
            messages: [{ role: 'user', content: 'return before trace persistence' }],
          }),
        })

        responsePromise = handleProxyRequest(req, new URL(req.url))
        await writeBlocked
        const response = await settlesBeforeBlockedTraceWrite(responsePromise)
        expect(response).not.toBeNull()
        expect(response?.status).toBe(200)
        await expect(response?.json()).resolves.toMatchObject({
          content: [{ text: 'background trace ok' }],
        })

        releaseWrite()
        released = true
        const trace = await waitForCompletedProxyTrace('session-non-stream-background-trace')
        expect(trace.calls[0]?.response?.body.preview).toContain('chatcmpl-trace-background')
        expect(trace.events.at(-1)?.phase).toBe('upstream_fetch_completed')
      } finally {
        if (!released) releaseWrite()
        await responsePromise?.catch(() => undefined)
        globalThis.fetch = originalFetch
      }
    })

    test('delivers streaming EOF before trace persistence finishes', async () => {
      const originalFetch = globalThis.fetch
      const encoder = new TextEncoder()
      globalThis.fetch = offlineFetch(mock(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            'data: {"id":"chatcmpl-stream-trace","object":"chat.completion.chunk","model":"gpt-4","choices":[{"index":0,"delta":{"role":"assistant","content":"streamed"},"finish_reason":null}]}',
            '',
            'data: {"id":"chatcmpl-stream-trace","object":"chat.completion.chunk","model":"gpt-4","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
            '',
            'data: [DONE]',
            '',
          ].join('\n')))
          controller.close()
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })))

      const svc = new ProviderService()
      const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_chat' }))
      await svc.activateProvider(provider.id)
      const { releaseWrite, writeBlocked } = blockNextTraceAppend()
      let released = false
      let bodyPromise: Promise<string> | undefined

      try {
        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Claude-Code-Session-Id': 'session-stream-background-trace',
          },
          body: JSON.stringify({
            model: 'gpt-4',
            max_tokens: 64,
            stream: true,
            messages: [{ role: 'user', content: 'finish before trace persistence' }],
          }),
        })

        const response = await handleProxyRequest(req, new URL(req.url))
        bodyPromise = response.text()
        await writeBlocked
        const body = await settlesBeforeBlockedTraceWrite(bodyPromise)
        expect(body).not.toBeNull()
        expect(body).toContain('message_stop')

        releaseWrite()
        released = true
        const trace = await waitForCompletedProxyTrace('session-stream-background-trace')
        expect(trace.calls[0]?.response?.body.preview).toContain('message_stop')
        expect(trace.events.at(-1)?.phase).toBe('upstream_fetch_completed')
      } finally {
        if (!released) releaseWrite()
        await bodyPromise?.catch(() => undefined)
        globalThis.fetch = originalFetch
      }
    })

    test('strips leading billing attribution instead of injecting it for OpenAI-compatible upstreams', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'gpt-4',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_chat' }))
        await svc.activateProvider(provider.id)

        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            max_tokens: 64,
            system: [
              { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.220.693; cc_entrypoint=cli; cch=00000;' },
              { type: 'text', text: 'You are a helpful assistant.' },
            ],
            messages: [{ role: 'user', content: 'hello from proxy' }],
          }),
        })

        const res = await handleProxyRequest(req, new URL(req.url))
        expect(res.status).toBe(200)

        // The rotating billing header would change the prompt prefix on every
        // request and defeat upstream prefix caching — it must not be forwarded.
        const messages = calls[0].body.messages as Array<Record<string, string>>
        expect(messages[0].role).toBe('system')
        expect(messages[0].content).toBe('You are a helpful assistant.')
        expect(JSON.stringify(calls[0].body)).not.toContain('x-anthropic-billing-header')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('round-trips DeepSeek reasoning by model on generic OpenAI Chat hosts', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        calls.push(body)
        const messages = body.messages as Array<Record<string, unknown>>
        const assistantMessage = messages.find(message => message.role === 'assistant')

        if (body.model === 'deepseek-v4-flash' && assistantMessage?.reasoning_content === undefined) {
          return new Response(JSON.stringify({
            error: {
              message: 'The reasoning_content in the thinking mode must be passed back to the API',
            },
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          })
        }

        return new Response(JSON.stringify({
          id: 'chatcmpl-reasoning-round-trip',
          object: 'chat.completion',
          created: 0,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://api.b.ai',
        }))
        await svc.activateProvider(provider.id)

        const makeFollowUpRequest = (model: string) => new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            max_tokens: 64,
            messages: [
              {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'Need to inspect the repository first.' },
                  { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'README.md' } },
                ],
              },
              {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Repository contents' }],
              },
            ],
          }),
        })

        const deepSeekRequest = makeFollowUpRequest('deepseek-v4-flash')
        const deepSeekResponse = await handleProxyRequest(deepSeekRequest, new URL(deepSeekRequest.url))
        expect(deepSeekResponse.status).toBe(200)

        const genericRequest = makeFollowUpRequest('generic-chat-model')
        const genericResponse = await handleProxyRequest(genericRequest, new URL(genericRequest.url))
        expect(genericResponse.status).toBe(200)

        const deepSeekMessages = calls[0].messages as Array<Record<string, unknown>>
        const deepSeekAssistant = deepSeekMessages.find(message => message.role === 'assistant')
        expect(deepSeekAssistant?.reasoning_content).toBe('Need to inspect the repository first.')

        const genericMessages = calls[1].messages as Array<Record<string, unknown>>
        const genericAssistant = genericMessages.find(message => message.role === 'assistant')
        expect(genericAssistant?.reasoning_content).toBeUndefined()
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('forwards a stable prompt_cache_key from client session metadata for OpenAI Responses upstreams', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown>; headers: Headers }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          headers: new Headers(init?.headers),
        })
        return new Response(JSON.stringify({
          id: 'resp-1',
          object: 'response',
          created_at: 0,
          model: 'gpt-5.4',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_responses' }))
        await svc.activateProvider(provider.id)

        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer desktop-local-secret',
          },
          body: JSON.stringify({
            model: 'gpt-5.4',
            max_tokens: 64,
            metadata: { user_id: 'user_3f7a_account_9b2c_session_sess-42aa' },
            messages: [{ role: 'user', content: 'hello from proxy' }],
          }),
        })

        const res = await handleProxyRequest(req, new URL(req.url))
        expect(res.status).toBe(200)
        expect(calls[0].body.prompt_cache_key).toBe('sess-42aa')
        expect(calls[0].headers.get('Authorization')).toBe('Bearer sk-test-key-123')
        expect(calls[0].headers.get('Authorization')).not.toContain('desktop-local-secret')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test.each([
      'https://opencode.ai/zen',
      'https://api.deepseek.com',
      'https://gateway.example.test',
    ])('preserves Computer Use tool images for explicit vision models at %s', async (baseUrl) => {
      const body = await captureOpenAIChatRequest({
        baseUrl,
        model: 'deepseek-v4-flash-vision-exp',
        content: [
          { type: 'text', text: 'Computer Use state' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/AA==' } },
          { type: 'text', text: 'After screenshot' },
        ],
      })

      const messages = body.messages as Array<Record<string, unknown>>
      expect(messages).toEqual([
        {
          role: 'tool',
          tool_call_id: 'computer_1',
          content: 'Computer Use stateAfter screenshot',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '[Media content for tool call computer_1]' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/AA==' } },
          ],
        },
      ])
    })

    test.each([
      {
        name: 'DeepSeek schema error relayed by OpenCode Go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model: 'deepseek-v4-flash',
        status: 400,
        error: 'Error from provider (DeepSeek): Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text` at line 1 column 120',
      },
      {
        name: 'classic DeepSeek text model',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-v4-pro',
        status: 400,
        error: 'This model does not support image input',
      },
      {
        name: 'generic gateway validation error',
        baseUrl: 'https://gateway.example.test/v1',
        model: 'text-model',
        status: 422,
        error: "messages.0.content.1.type: Input should be 'text'; received 'image_url'",
      },
    ])('retries without images once $name rejects them, then stays text-only for that model', async ({ baseUrl, model, status, error }) => {
      const originalFetch = globalThis.fetch
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        calls.push(body)
        if (JSON.stringify(body).includes('image_url')) {
          return Response.json({ error: { type: 'invalid_request_error', message: error } }, { status })
        }
        return Response.json({
          id: 'chatcmpl-text-only',
          object: 'chat.completion',
          created: 0,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'described from text' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      }))

      try {
        const otherModel = `${model}-sibling`
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl,
          models: { main: model, haiku: otherModel, sonnet: model, opus: model },
        }))
        await svc.activateProvider(provider.id)
        const send = (requestModel: string) => {
          const req = new Request('http://localhost:3456/proxy/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Claude-Code-Session-Id': `image-retry-${requestModel}` },
            body: JSON.stringify({
              model: requestModel,
              max_tokens: 64,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: 'Describe this picture.' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'rejected-picture' } },
                ],
              }],
            }),
          })
          return handleProxyRequest(req, new URL(req.url))
        }

        const first = await send(model)
        expect(first.status).toBe(200)
        expect(await first.json()).toMatchObject({ content: [{ type: 'text', text: 'described from text' }] })
        expect(calls).toHaveLength(2)
        expect(JSON.stringify(calls[0])).toContain('data:image/png;base64,rejected-picture')
        expect(calls[1].messages).toEqual([{
          role: 'user',
          content: 'Describe this picture.\n[Image omitted: the upstream rejected image input for this model.]\n',
        }])

        const trace = await waitForCompletedProxyTrace(`image-retry-${model}`)
        expect(trace.calls.map(call => call.response?.status).sort()).toEqual([200, status].sort())
        await diagnosticsService.drainForMigration()
        const [learned] = (await diagnosticsService.readRecentEvents(20))
          .filter(event => event.type === 'openai_chat_image_input_disabled')
        expect(learned).toMatchObject({ severity: 'info', details: { model, httpStatus: status } })
        expect(JSON.stringify(learned)).not.toContain('sk-test-key-123')

        // The rejection is remembered: later turns skip the failing attempt.
        const second = await send(model)
        expect(second.status).toBe(200)
        expect(calls).toHaveLength(3)
        expect(JSON.stringify(calls[2])).not.toContain('image_url')
        expect(JSON.stringify(calls[2])).not.toContain('rejected-picture')

        // The learned limit belongs to that model, not to the whole endpoint.
        await send(otherModel)
        expect(calls[3].model).toBe(otherModel)
        expect(JSON.stringify(calls[3])).toContain('data:image/png;base64,rejected-picture')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    describe('reasoning fields the upstream refuses', () => {
      const thinkingRefusal = {
        error: {
          param: 'thinking',
          type: 'invalid_request_error',
          message: 'Upstream request failed: [unsupported_parameter] Unrecognized request argument supplied: thinking.',
        },
      }
      const effortRefusal = {
        error: {
          param: '',
          type: 'invalid_request_error',
          message: 'Upstream request failed: [unsupported_parameter] Unrecognized request argument supplied: reasoning_effort.',
        },
      }
      const completion = (model: unknown) => Response.json({
        id: 'chatcmpl-reasoning',
        object: 'chat.completion',
        created: 0,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })

      async function setupOpenCodeGo(model: string, sibling: string) {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          models: { main: model, haiku: sibling, sonnet: model, opus: model },
        }))
        await svc.activateProvider(provider.id)
        // What Claude Code sends with thinking on: a budget plus an effort level.
        return (requestModel: string) => {
          const req = new Request('http://localhost:3456/proxy/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: requestModel,
              max_tokens: 32000,
              thinking: { type: 'enabled', budget_tokens: 31999 },
              output_config: { effort: 'medium' },
              messages: [{ role: 'user', content: 'hello' }],
            }),
          })
          return handleProxyRequest(req, new URL(req.url))
        }
      }

      test('retries without the thinking toggle for a model that rejects it, then stays that way for that model', async () => {
        const originalFetch = globalThis.fetch
        const calls: Array<Record<string, unknown>> = []
        globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          calls.push(body)
          if (body.model === 'cat-jam-free' && body.thinking !== undefined) {
            return Response.json(thinkingRefusal, { status: 400 })
          }
          return completion(body.model)
        }))

        try {
          const send = await setupOpenCodeGo('cat-jam-free', 'deepseek-flash')

          const first = await send('cat-jam-free')
          expect(first.status).toBe(200)
          expect(await first.json()).toMatchObject({ content: [{ type: 'text', text: 'hi' }] })
          expect(calls).toHaveLength(2)
          expect(calls[0]!.thinking).toEqual({ type: 'enabled' })
          expect(calls[1]!.thinking).toBeUndefined()
          // Only the refused field is dropped; the effort the user chose survives.
          expect(calls[1]!.reasoning_effort).toBe('medium')

          await diagnosticsService.drainForMigration()
          const [learned] = (await diagnosticsService.readRecentEvents(20))
            .filter(event => event.type === 'openai_chat_reasoning_field_disabled')
          expect(learned).toMatchObject({ severity: 'info', details: { model: 'cat-jam-free', field: 'thinking', httpStatus: 400 } })
          expect(JSON.stringify(learned)).not.toContain('sk-test-key-123')

          // Remembered: the next turn skips the failing attempt.
          expect((await send('cat-jam-free')).status).toBe(200)
          expect(calls).toHaveLength(3)
          expect(calls[2]!.thinking).toBeUndefined()

          // The limit belongs to that model; DeepSeek on the same gateway keeps the toggle.
          expect((await send('deepseek-flash')).status).toBe(200)
          expect(calls).toHaveLength(4)
          expect(calls[3]!.model).toBe('deepseek-flash')
          expect(calls[3]!.thinking).toEqual({ type: 'enabled' })
        } finally {
          globalThis.fetch = originalFetch
        }
      })

      test('drops each refused field in turn until the request is accepted', async () => {
        const originalFetch = globalThis.fetch
        const calls: Array<Record<string, unknown>> = []
        globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          calls.push(body)
          if (body.thinking !== undefined) return Response.json(thinkingRefusal, { status: 400 })
          if (body.reasoning_effort !== undefined) return Response.json(effortRefusal, { status: 400 })
          return completion(body.model)
        }))

        try {
          const send = await setupOpenCodeGo('cat-jam-free', 'deepseek-flash')

          expect((await send('cat-jam-free')).status).toBe(200)
          expect(calls).toHaveLength(3)
          expect(calls[2]!.thinking).toBeUndefined()
          expect(calls[2]!.reasoning_effort).toBeUndefined()

          expect((await send('cat-jam-free')).status).toBe(200)
          expect(calls).toHaveLength(4)
          expect(calls[3]!.thinking).toBeUndefined()
          expect(calls[3]!.reasoning_effort).toBeUndefined()
        } finally {
          globalThis.fetch = originalFetch
        }
      })

      test('surfaces the error when the resend without the field fails too, and does not remember the field', async () => {
        const originalFetch = globalThis.fetch
        const calls: Array<Record<string, unknown>> = []
        globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
          calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return Response.json({
            error: { param: 'thinking', type: 'invalid_request_error', message: 'thinking budget_tokens must be smaller than max_tokens' },
          }, { status: 400 })
        }))

        try {
          const send = await setupOpenCodeGo('cat-jam-free', 'deepseek-flash')

          const first = await send('cat-jam-free')
          expect(first.status).toBe(400)
          expect(JSON.stringify(await first.json())).toContain('budget_tokens must be smaller')
          expect(calls).toHaveLength(2)
          expect(calls[1]!.thinking).toBeUndefined()

          // Nothing was learned from a resend that also failed.
          await send('cat-jam-free')
          expect(calls).toHaveLength(4)
          expect(calls[2]!.thinking).toEqual({ type: 'enabled' })
        } finally {
          globalThis.fetch = originalFetch
        }
      })
    })

    test.each([
      { name: 'an oversized image', status: 400, error: 'image exceeds maximum allowed size', withImage: true },
      {
        name: 'an unsupported image format',
        status: 400,
        error: "You uploaded an unsupported image. Please make sure your image has of one the following formats: ['png', 'jpeg', 'gif', 'webp'].",
        withImage: true,
      },
      { name: 'an unsupported image MIME type', status: 400, error: "Invalid image_url: unsupported MIME type 'image/heic'", withImage: true },
      { name: 'a server failure', status: 500, error: 'image input is not supported right now', withImage: true },
      { name: 'a request without images', status: 400, error: 'This model does not support image input', withImage: false },
    ])('surfaces $name without dropping images from later requests', async ({ status, error, withImage }) => {
      const originalFetch = globalThis.fetch
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return Response.json({ error: { type: 'invalid_request_error', message: error } }, { status })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          models: { main: 'deepseek-flash', haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-flash' },
        }))
        await svc.activateProvider(provider.id)
        const send = (content: unknown) => {
          const req = new Request('http://localhost:3456/proxy/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 64, messages: [{ role: 'user', content }] }),
          })
          return handleProxyRequest(req, new URL(req.url))
        }
        const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'kept-picture' } }

        const res = await send(withImage ? [{ type: 'text', text: 'Look.' }, image] : 'Look.')
        expect(res.status).toBe(status)
        expect(JSON.stringify(await res.json())).toContain(error)
        expect(calls).toHaveLength(1)

        // The next turn still offers its image to the model first.
        await send([{ type: 'text', text: 'Look again.' }, image])
        expect(JSON.stringify(calls[1])).toContain('data:image/png;base64,kept-picture')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test.each([
      'https://api.deepseek.com',
      'https://opencode.ai/zen/v1',
      'https://opencode.ai/zen/go/v1',
      'https://gateway.example.test/v1',
    ].flatMap(baseUrl => ['deepseek-v4-pro', 'deepseek-flash', 'glm-5.3'].map(model => ({ baseUrl, model }))))(
      'offers images to $model at $baseUrl before any rejection',
      async ({ baseUrl, model }) => {
        // Guard: image support must never be predicted from host or model names.
        const body = await captureOpenAIChatRequest({
          baseUrl,
          model,
          contentSource: 'user',
          content: [
            { type: 'text', text: 'Look.' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'guard-picture' } },
          ],
        })

        expect(JSON.stringify(body)).toContain('data:image/png;base64,guard-picture')
        expect(JSON.stringify(body)).not.toContain('Image omitted:')
      },
    )

    test('keeps offering images when the text-only resend fails for another reason', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        calls.push(body)
        return JSON.stringify(body).includes('image_url')
          ? Response.json({ error: { message: 'This model does not support image input' } }, { status: 400 })
          : Response.json({ error: { message: 'Rate limit reached' } }, { status: 429 })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          models: { main: 'deepseek-flash', haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-flash' },
        }))
        await svc.activateProvider(provider.id)
        const send = () => {
          const req = new Request('http://localhost:3456/proxy/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: 'deepseek-flash',
              max_tokens: 64,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: 'Look.' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'retry-picture' } },
                ],
              }],
            }),
          })
          return handleProxyRequest(req, new URL(req.url))
        }

        const first = await send()
        expect(first.status).toBe(429)
        expect(calls).toHaveLength(2)

        await send()
        expect(JSON.stringify(calls[2])).toContain('data:image/png;base64,retry-picture')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('resends a streaming request without images after an image rejection', async () => {
      const originalFetch = globalThis.fetch
      const encoder = new TextEncoder()
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        calls.push(body)
        if (JSON.stringify(body).includes('image_url')) {
          return Response.json({
            error: { message: 'Error from provider (DeepSeek): unknown variant `image_url`, expected `text`' },
          }, { status: 400 })
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode([
              'data: {"id":"chatcmpl-stream-retry","object":"chat.completion.chunk","model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"text answer"},"finish_reason":null}]}',
              '',
              'data: {"id":"chatcmpl-stream-retry","object":"chat.completion.chunk","model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
              '',
              'data: [DONE]',
              '',
            ].join('\n')))
            controller.close()
          },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          apiFormat: 'openai_chat',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          models: { main: 'deepseek-flash', haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-flash' },
        }))
        await svc.activateProvider(provider.id)
        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'deepseek-flash[1m]',
            max_tokens: 64,
            stream: true,
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: 'Look.' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'stream-picture' } },
              ],
            }],
          }),
        })

        const res = await handleProxyRequest(req, new URL(req.url))
        expect(res.status).toBe(200)
        expect(res.headers.get('Content-Type')).toBe('text/event-stream')
        const text = await res.text()
        expect(text).toContain('text answer')
        expect(text).toContain('message_stop')
        expect(calls).toHaveLength(2)
        expect(calls[1].stream).toBe(true)
        expect(JSON.stringify(calls[1])).not.toContain('stream-picture')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test.each([
      { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash-vision-exp' },
      { baseUrl: 'https://gateway.example.test', model: 'deepseek-v4-flash-vision-exp' },
      { baseUrl: 'https://opencode.ai/zen', model: 'deepseek-v4-flash-vision-exp' },
    ])('forwards chat attachments for $model at $baseUrl (#1304)', async ({ baseUrl, model }) => {
      const body = await captureOpenAIChatRequest({
        baseUrl,
        model,
        contentSource: 'user',
        content: [
          { type: 'text', text: 'Describe this picture.' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'picture-data' } },
        ],
      })

      expect(body.messages).toEqual([{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this picture.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,picture-data' } },
        ],
      }])
      expect(JSON.stringify(body)).not.toContain('Image omitted:')
    })

    test.each([
      { model: 'kimi-k3', contentSource: 'user' },
      { model: 'kimi-k3', contentSource: 'tool' },
      { model: 'space-bunny-free', contentSource: 'user' },
      { model: 'space-bunny-free', contentSource: 'tool' },
      { model: 'space-bunny-free[1m]', contentSource: 'user' },
      { model: 'space-bunny-free[1m]', contentSource: 'tool' },
      { model: 'deepseek-flash', contentSource: 'user' },
      { model: 'deepseek-flash', contentSource: 'tool' },
      { model: 'deepseek-flash[1m]', contentSource: 'user' },
      { model: 'some-future-model', contentSource: 'tool' },
    ] as const)('forwards OpenCode Go images for $model from $contentSource content', async ({ model, contentSource }) => {
      const body = await captureOpenAIChatRequest({
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model,
        contentSource,
        content: [
          { type: 'text', text: 'Describe these pictures.' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'k3-picture-one' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'k3-picture-two' } },
        ],
      })

      const images = ['one', 'two'].map(suffix => ({
        type: 'image_url', image_url: { url: `data:image/png;base64,k3-picture-${suffix}` },
      }))
      expect(body.model).toBe(model.replace(/\[1m\]$/, ''))
      expect(body.messages).toEqual(contentSource === 'user'
        ? [{ role: 'user', content: [{ type: 'text', text: 'Describe these pictures.' }, ...images] }]
        : [
            { role: 'tool', tool_call_id: 'computer_1', content: 'Describe these pictures.' },
            { role: 'user', content: [{ type: 'text', text: '[Media content for tool call computer_1]' }, ...images] },
          ])
    })

    test('keeps generic OpenAI Chat providers vision-capable by default', async () => {
      const body = await captureOpenAIChatRequest({
        baseUrl: 'https://chat.example.test',
        model: 'custom-text-named-model',
        content: [{
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'generic-image-data' },
        }],
      })

      const messages = body.messages as Array<Record<string, unknown>>
      expect(messages).toEqual([
        {
          role: 'tool',
          tool_call_id: 'computer_1',
          content: 'Media result attached after this tool result.',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '[Media content for tool call computer_1]' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,generic-image-data' } },
          ],
        },
      ])
    })

    test('normalizes context-window suffixes before forwarding OpenAI Chat proxy requests', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'mimo-v2.5-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({ apiFormat: 'openai_chat' }))
        await svc.activateProvider(provider.id)

        const req = new Request('http://localhost:3456/proxy/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'mimo-v2.5-pro[1m]',
            max_tokens: 64,
            messages: [{ role: 'user', content: 'hello from proxy' }],
          }),
        })

        const res = await handleProxyRequest(req, new URL(req.url))
        expect(res.status).toBe(200)
        expect(calls[0].body.model).toBe('mimo-v2.5-pro')
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  })

  describe('testProvider', () => {
    test('should use preset default auth for saved no-key Anthropic-compatible providers', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ headers: Record<string, string> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ headers: init?.headers as Record<string, string> })
        return new Response(JSON.stringify({
          type: 'message',
          model: 'lmstudio-model',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          presetId: 'lmstudio',
          apiKey: '',
          authStrategy: 'auth_token_empty_api_key',
          models: {
            main: 'lmstudio-model',
            haiku: 'lmstudio-model',
            sonnet: 'lmstudio-model',
            opus: 'lmstudio-model',
          },
        }))

        const result = await svc.testProvider(provider.id)

        expect(result.connectivity.success).toBe(true)
        expect(calls[0].headers.Authorization).toBe('Bearer lmstudio')
        expect(calls[0].headers['x-api-key']).toBeUndefined()
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('rejects destination and auth overrides before testing with a saved key', async () => {
      const originalFetch = globalThis.fetch
      const calls: string[] = []
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request) => {
        calls.push(String(url))
        return new Response('{}', { status: 200 })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput())
        const { req, url, segments } = makeRequest(
          'POST',
          `/api/providers/${provider.id}/test`,
          {
            baseUrl: 'https://override.example.com',
            apiFormat: 'openai_chat',
            authStrategy: 'auth_token',
          },
        )

        const response = await handleProvidersApi(req, url, segments)

        expect(response.status).toBe(400)
        expect(calls).toEqual([])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('accepts a model-only override without changing a saved provider destination', async () => {
      const originalFetch = globalThis.fetch
      const calls: string[] = []
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request) => {
        calls.push(String(url))
        return new Response(JSON.stringify({
          type: 'message',
          model: 'alternate-model',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const provider = await svc.addProvider(sampleInput({
          baseUrl: 'https://saved.example.com',
        }))
        const { req, url, segments } = makeRequest(
          'POST',
          `/api/providers/${provider.id}/test`,
          { modelId: 'alternate-model' },
        )

        const response = await handleProvidersApi(req, url, segments)

        expect(response.status).toBe(200)
        expect(calls[0]).toContain('https://saved.example.com')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('keeps explicit draft provider tests independent from saved credentials', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ url: string; authorization: string | null }> = []
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          authorization: new Headers(init?.headers).get('authorization'),
        })
        return new Response(JSON.stringify({
          type: 'message',
          model: 'draft-model',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const { req, url, segments } = makeRequest(
          'POST',
          '/api/providers/test',
          {
            baseUrl: 'https://draft.example.com',
            apiKey: 'draft-explicit-key',
            modelId: 'draft-model',
            apiFormat: 'anthropic',
            authStrategy: 'auth_token',
          },
        )

        const response = await handleProvidersApi(req, url, segments)

        expect(response.status).toBe(200)
        expect(calls).toEqual([{
          url: 'https://draft.example.com/v1/messages',
          authorization: 'Bearer draft-explicit-key',
        }])
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  })

  describe('testProviderConfig', () => {
    for (const model of ['glm-5.3', 'glm-5.3-flash', 'zai/GLM-5.3-Flash']) {
      test(`draft Anthropic probe satisfies required thinking for ${model}`, async () => {
        const originalFetch = globalThis.fetch
        const calls: Array<Record<string, unknown>> = []
        globalThis.fetch = offlineFetch(async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body))
          calls.push(body)
          if (
            body.thinking?.type !== 'enabled' ||
            !(body.thinking.budget_tokens >= 1024 && body.max_tokens > body.thinking.budget_tokens) ||
            !['low', 'high', 'max'].includes(body.output_config?.effort)
          ) {
            return Response.json({
              error: { message: `[1210] Invalid thinking parameters for max_tokens=${body.max_tokens}` },
            }, { status: 400 })
          }
          return Response.json({ type: 'message', model: body.model, content: [{ type: 'text', text: 'ok' }] })
        })
        try {
          const { req, url, segments } = makeRequest('POST', '/api/providers/test', {
            presetId: 'zhipuglm',
            baseUrl: 'https://draft.example.test/anthropic',
            apiKey: 'draft-test-key',
            authStrategy: 'auth_token',
            apiFormat: 'anthropic',
            modelId: `${model}[1m]`,
            supportsNestedToolResultMedia: false,
          })
          const response = await handleProvidersApi(req, url, segments)
          const { result } = await response.json()
          expect(result.connectivity).toMatchObject({ success: true, modelUsed: model, httpStatus: 200 })
          expect(result.proxy).toMatchObject({ success: true, modelUsed: model, httpStatus: 200 })
          expect(calls.map(body => body.max_tokens)).toEqual([1040, 1088])
          for (const body of calls) {
            expect(body).toMatchObject({
              model,
              thinking: { type: 'enabled', budget_tokens: 1024 },
              output_config: { effort: 'max' },
            })
          }
        } finally {
          globalThis.fetch = originalFetch
        }
      })
    }

    test('saved Anthropic probe uses the requested Kimi model and leaves optional thinking unset', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<Record<string, unknown>> = []
      globalThis.fetch = offlineFetch(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        calls.push(body)
        return Response.json({ type: 'message', model: body.model, content: [{ type: 'text', text: 'ok' }] })
      })
      try {
        const provider = await new ProviderService().addProvider(sampleInput({
          presetId: 'kimi',
          supportsNestedToolResultMedia: false,
        }))
        for (const [modelId, required] of [
          ['glm-5.2', false],
          ['glm-5.30', false],
          ['k3', true],
          ['kimi-k3', true],
          ['kimi-for-coding', true],
          ['kimi-for-coding-highspeed', true],
          ['kimi-for-codingX', false],
        ] as const) {
          calls.length = 0
          const { req, url, segments } = makeRequest('POST', `/api/providers/${provider.id}/test`, { modelId })
          const response = await handleProvidersApi(req, url, segments)
          const { result } = await response.json()
          expect(result.connectivity.success).toBe(true)
          expect(result.proxy.success).toBe(true)
          expect(calls.map(body => body.max_tokens), modelId).toEqual(required ? [1040, 1088] : [16, 64])
          for (const body of calls) {
            expect(body.model).toBe(modelId)
            expect(body.output_config).toBeUndefined()
            expect(body.thinking).toEqual(required ? { type: 'enabled', budget_tokens: 1024 } : undefined)
          }
        }
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('legacy draft probe inherits the saved preset auth while explicit and unscoped calls keep their headers', async () => {
      const originalFetch = globalThis.fetch
      const headers: Headers[] = []
      globalThis.fetch = offlineFetch(async (_url: string | URL | Request, init?: RequestInit) => {
        headers.push(new Headers(init?.headers))
        return Response.json({ type: 'message', content: [] })
      })
      try {
        const svc = new ProviderService()
        const { baseUrl, apiKey } = sampleInput()
        const input = { baseUrl, apiKey, modelId: 'glm-5.3', apiFormat: 'anthropic' as const }
        const draft = { ...input, presetId: 'zhipuglm' }
        const { req, url, segments } = makeRequest('POST', '/api/providers/test', draft)
        expect((await handleProvidersApi(req, url, segments)).status).toBe(200)
        const saved = await svc.addProvider(sampleInput({ presetId: draft.presetId }))
        await svc.testProvider(saved.id, { modelId: draft.modelId })
        await svc.testProviderConfig({ ...draft, authStrategy: 'api_key' })
        await svc.testProviderConfig(input)
        const bearer = [`Bearer ${apiKey}`, null]
        const key = [null, apiKey]
        expect(headers.map(h => [h.get('authorization'), h.get('x-api-key')])).toEqual([bearer, bearer, key, key])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    for (const scenario of ['HTTP error', '200 error envelope', 'proxy rejection', 'transport error', 'proxy transport error']) {
      test(`saved probe redacts echoed credentials in results and diagnostics for ${scenario}`, async () => {
        const originalFetch = globalThis.fetch
        const apiKey = 'fixture+opaque.credential-for-probe'
        const proxy = scenario.startsWith('proxy')
        let calls = 0
        globalThis.fetch = offlineFetch(async (_url: string | URL | Request) => {
          calls += 1
          if (proxy && calls === 1) return Response.json({ type: 'message', content: [] })
          const message = `denied ${apiKey}`
          if (scenario.endsWith('transport error')) throw new Error(message)
          if (scenario === 'proxy rejection') {
            // The second occurrence crosses the proxy's 200-character cut.
            return new Response(message.padEnd(180, '.') + apiKey, { status: 429 })
          }
          return Response.json({ error: { message } }, { status: scenario === 'HTTP error' ? 401 : 200 })
        })
        try {
          const provider = await new ProviderService().addProvider(sampleInput({ apiKey, supportsNestedToolResultMedia: false }))
          const { req, url, segments } = makeRequest('POST', `/api/providers/${provider.id}/test`)
          const { result } = await (await handleProvidersApi(req, url, segments)).json()
          const step = proxy ? result.proxy : result.connectivity
          expect(step.success).toBe(false)
          expect(step.error).toContain('denied')
          expect(calls).toBe(proxy ? 2 : 1)
          await diagnosticsService.drainForMigration()
          const event = (await diagnosticsService.readRecentEvents(10)).find(item => item.type === 'provider_test_failed')
          expect(event?.summary).toContain('denied')
          expect(JSON.stringify({ result, event })).not.toContain('fixture+opaque')
        } finally {
          globalThis.fetch = originalFetch
        }
      })
    }

    test('connectivity probe reports a timeout while reading a 200 body and skips the proxy', async () => {
      const originalFetch = globalThis.fetch
      let calls = 0
      globalThis.fetch = offlineFetch(async (_url: string | URL | Request) => {
        calls += 1
        return new Response(new ReadableStream({
          start(controller) { controller.error(new DOMException('body stalled', 'TimeoutError')) },
        }), { status: 200 })
      })
      try {
        const result = await new ProviderService().testProviderConfig({
          baseUrl: 'https://probe.example.test', apiKey: 'probe-test-key', apiFormat: 'anthropic',
          modelId: 'glm-5.3', supportsNestedToolResultMedia: false,
        })
        expect(result.connectivity).toMatchObject({ success: false, httpStatus: 200 })
        expect(result.connectivity.error).toContain('Request timed out')
        expect(result.proxy).toBeUndefined()
        expect(calls).toBe(1)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test.each([401, 429])('Anthropic probe stops after an upstream HTTP %i', async status => {
      const originalFetch = globalThis.fetch
      let calls = 0
      globalThis.fetch = offlineFetch(async (_url: string | URL | Request) => {
        calls += 1
        return Response.json({ error: { message: 'probe rejected' } }, { status })
      })
      try {
        const result = await new ProviderService().testProviderConfig({
          baseUrl: 'https://probe.example.test',
          apiKey: 'probe-test-key',
          apiFormat: 'anthropic',
          modelId: 'glm-5.3',
          supportsNestedToolResultMedia: false,
        })
        expect(result.connectivity).toMatchObject({ success: false, httpStatus: status, error: 'probe rejected' })
        expect(result.proxy).toBeUndefined()
        expect(calls).toBe(1)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    for (const [basePath, messagePath] of [
      ['', '/v1/messages'],
      ['/', '/v1/messages'],
      ['/v1', '/v1/messages'],
      ['/v1///', '/v1/messages'],
      ['/anthropic', '/anthropic/v1/messages'],
      ['/anthropic/v1/', '/anthropic/v1/messages'],
      ['/v1/tenant', '/v1/tenant/v1/messages'],
    ]) {
      test(`Anthropic base URL ${basePath || '(root)'} works in connectivity and proxy requests (#1279)`, async () => {
        const requests: Array<{ path: string; apiKey: string | null; version: string | null }> = []
        const server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            const requestPath = new URL(req.url).pathname
            requests.push({
              path: requestPath,
              apiKey: req.headers.get('x-api-key'),
              version: req.headers.get('anthropic-version'),
            })
            if (requestPath !== messagePath) {
              return Response.json({ error: { message: 'Unknown endpoint' } }, { status: 404 })
            }
            const body = await req.json() as { stream?: boolean }
            if (body.stream) {
              return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
                headers: { 'Content-Type': 'text/event-stream' },
              })
            }
            return Response.json({ type: 'message', model: 'model-main', content: [{ type: 'text', text: 'ok' }] })
          },
        })

        try {
          const svc = new ProviderService()
          const baseUrl = `http://127.0.0.1:${server.port}${basePath}`
          const provider = await svc.addProvider(sampleInput({
            baseUrl,
            authStrategy: 'api_key',
            supportsNestedToolResultMedia: false,
          }))
          const result = await svc.testProvider(provider.id)
          expect(requests[0]?.path).toBe(messagePath)
          expect(result.connectivity.success).toBe(true)
          expect(result.proxy?.success).toBe(true)

          for (const stream of [false, true]) {
            const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
              body: JSON.stringify({ model: 'model-main', max_tokens: 16, stream, messages: [{ role: 'user', content: 'hello' }] }),
            })
            const response = await handleProxyRequest(req, new URL(req.url))
            expect(response.status).toBe(200)
            if (stream) expect(await response.text()).toContain('event: message_stop')
            else expect(await response.json()).toMatchObject({ type: 'message' })
          }
          expect(requests).toEqual(Array.from({ length: 4 }, () => ({
            path: messagePath,
            apiKey: 'sk-test-key-123',
            version: '2023-06-01',
          })))
          expect((await svc.getProvider(provider.id))?.baseUrl).toBe(baseUrl)
        } finally {
          server.stop(true)
        }
      })
    }

    // #1816: a gateway that versions its own root (Volcengine Ark /api/v3, Zhipu
    // /api/paas/v4) serves OpenAI routes directly under it; a second /v1 is a 404.
    for (const apiFormat of ['openai_chat', 'openai_responses'] as const) {
      const endpoint = apiFormat === 'openai_chat' ? 'chat/completions' : 'responses'
      for (const [basePath, upstreamPath] of [
        ['/api/v3', `/api/v3/${endpoint}`],
        ['/api/coding/v3/', `/api/coding/v3/${endpoint}`],
        ['/api/paas/v4', `/api/paas/v4/${endpoint}`],
        ['/v1', `/v1/${endpoint}`],
        ['', `/v1/${endpoint}`],
      ]) {
        test(`${apiFormat} base URL ${basePath || '(root)'} reaches ${upstreamPath} in connectivity and proxy requests (#1816)`, async () => {
          const requests: Array<{ path: string; authorization: string | null }> = []
          const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req) {
              const requestPath = new URL(req.url).pathname
              requests.push({ path: requestPath, authorization: req.headers.get('authorization') })
              if (requestPath !== upstreamPath) {
                return Response.json({ error: { message: 'Unknown endpoint' } }, { status: 404 })
              }
              return Response.json(apiFormat === 'openai_chat'
                ? {
                    id: 'chatcmpl-1',
                    object: 'chat.completion',
                    created: 0,
                    model: 'model-main',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                  }
                : {
                    id: 'resp_1',
                    object: 'response',
                    created_at: 0,
                    model: 'model-main',
                    status: 'completed',
                    output: [{
                      type: 'message',
                      id: 'msg_1',
                      role: 'assistant',
                      status: 'completed',
                      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
                    }],
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                  })
            },
          })

          try {
            const svc = new ProviderService()
            const provider = await svc.addProvider(sampleInput({
              baseUrl: `http://127.0.0.1:${server.port}${basePath}`,
              apiFormat,
            }))
            const result = await svc.testProvider(provider.id)
            expect(result.connectivity.success).toBe(true)
            expect(result.proxy?.success).toBe(true)

            const req = new Request(`http://localhost/proxy/providers/${provider.id}/v1/messages`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
              body: JSON.stringify({ model: 'model-main', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] }),
            })
            const response = await handleProxyRequest(req, new URL(req.url))
            expect(response.status).toBe(200)
            expect((await response.json() as { type?: string }).type).toBe('message')
            // Connectivity, proxy-pipeline probe, and the forwarded request.
            expect(requests).toEqual(Array.from({ length: 3 }, () => ({
              path: upstreamPath,
              authorization: 'Bearer sk-test-key-123',
            })))
          } finally {
            server.stop(true)
          }
        })
      }
    }

    test('should use auth strategy headers for Anthropic-compatible tests', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ url: string; headers: Record<string, string> }> = []
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          headers: init?.headers as Record<string, string>,
        })
        return new Response(JSON.stringify({
          type: 'message',
          model: 'model-main',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        await svc.testProviderConfig({
          baseUrl: 'https://api.example.com/anthropic',
          apiKey: 'sk-bearer',
          modelId: 'model-main',
          authStrategy: 'auth_token',
          apiFormat: 'anthropic',
        })
        await svc.testProviderConfig({
          baseUrl: 'https://api.example.com/anthropic',
          apiKey: 'sk-api',
          modelId: 'model-main',
          authStrategy: 'api_key',
          apiFormat: 'anthropic',
        })
        await svc.testProviderConfig({
          baseUrl: 'https://api.example.com/anthropic',
          apiKey: 'sk-dual',
          modelId: 'model-main',
          authStrategy: 'dual_same_token',
          apiFormat: 'anthropic',
        })

        expect(calls[0].headers.Authorization).toBe('Bearer sk-bearer')
        expect(calls[0].headers['x-api-key']).toBeUndefined()
        expect(calls[1].headers['x-api-key']).toBe('sk-api')
        expect(calls[1].headers.Authorization).toBeUndefined()
        expect(calls[2].headers['x-api-key']).toBe('sk-dual')
        expect(calls[2].headers.Authorization).toBe('Bearer sk-dual')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('tests the proxy path for Anthropic providers that require media hoisting', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          type: 'message',
          model: 'model-main',
          content: [{ type: 'text', text: 'ok' }],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'https://api.example.com/anthropic',
          apiKey: 'sk-api',
          modelId: 'model-main',
          authStrategy: 'api_key',
          apiFormat: 'anthropic',
          supportsNestedToolResultMedia: false,
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        expect(calls).toHaveLength(2)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('normalizes context-window suffixes for Anthropic-compatible connectivity tests', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          type: 'message',
          model: 'mimo-v2.5-pro',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'https://api.xiaomimimo.com/anthropic',
          apiKey: 'sk-api',
          modelId: 'mimo-v2.5-pro[1m]',
          authStrategy: 'auth_token',
          apiFormat: 'anthropic',
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.connectivity.modelUsed).toBe('mimo-v2.5-pro')
        expect(calls[0].body.model).toBe('mimo-v2.5-pro')
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('normalizes context-window suffixes for provider proxy pipeline tests', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'mimo-v2.5-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'https://api.example.com',
          apiKey: 'sk-api',
          modelId: 'mimo-v2.5-pro[1m]',
          authStrategy: 'api_key',
          apiFormat: 'openai_chat',
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        expect(result.connectivity.modelUsed).toBe('mimo-v2.5-pro')
        expect(result.proxy?.modelUsed).toBe('mimo-v2.5-pro')
        expect(calls.map((call) => call.body.model)).toEqual(['mimo-v2.5-pro', 'mimo-v2.5-pro'])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('requests non-stream OpenAI Chat responses during provider tests', async () => {
      const originalFetch = globalThis.fetch
      const calls: Array<{ body: Record<string, unknown> }> = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return new Response(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'deepseek-v4-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'https://api.example.com',
          apiKey: 'sk-api',
          modelId: 'deepseek-v4-flash',
          authStrategy: 'api_key',
          apiFormat: 'openai_chat',
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        expect(calls.map((call) => call.body.stream)).toEqual([false, false])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('bypasses manual proxy options when testing loopback provider endpoints', async () => {
      await fs.writeFile(
        path.join(tmpDir, 'settings.json'),
        JSON.stringify({
          network: {
            proxy: { mode: 'manual', url: 'http://127.0.0.1:1181' },
          },
        }),
        'utf-8',
      )
      const originalFetch = globalThis.fetch
      const calls: Array<{ url: string; proxy?: string }> = []
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          proxy: (init as RequestInit & { proxy?: string } | undefined)?.proxy,
        })
        return new Response(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'local-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'http://127.0.0.1:11434',
          apiKey: 'local-key',
          modelId: 'local-model',
          authStrategy: 'api_key',
          apiFormat: 'openai_chat',
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        expect(calls.map((call) => call.url)).toEqual([
          'http://127.0.0.1:11434/v1/chat/completions',
          'http://127.0.0.1:11434/v1/chat/completions',
        ])
        expect(calls.map((call) => call.proxy)).toEqual([undefined, undefined])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('bypasses inherited system proxy when testing direct provider endpoints', async () => {
      await fs.writeFile(
        path.join(tmpDir, 'settings.json'),
        JSON.stringify({
          network: {
            proxy: { mode: 'direct', url: '' },
          },
        }),
        'utf-8',
      )
      const originalFetch = globalThis.fetch
      const originalHttpProxy = process.env.HTTP_PROXY
      const originalHttpsProxy = process.env.HTTPS_PROXY
      const originalLowerHttpProxy = process.env.http_proxy
      const originalLowerHttpsProxy = process.env.https_proxy
      const calls: Array<{ url: string; proxy?: string }> = []
      process.env.HTTP_PROXY = 'http://127.0.0.1:1181'
      process.env.HTTPS_PROXY = 'http://127.0.0.1:1181'
      delete process.env.http_proxy
      delete process.env.https_proxy
      globalThis.fetch = offlineFetch(mock(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          proxy: (init as RequestInit & { proxy?: string } | undefined)?.proxy,
        })
        return new Response(JSON.stringify({
          id: 'chatcmpl-direct',
          object: 'chat.completion',
          created: 0,
          model: 'remote-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))

      try {
        const svc = new ProviderService()
        const result = await svc.testProviderConfig({
          baseUrl: 'https://api.example.com',
          apiKey: 'remote-key',
          modelId: 'remote-model',
          authStrategy: 'api_key',
          apiFormat: 'openai_chat',
        })

        expect(result.connectivity.success).toBe(true)
        expect(result.proxy?.success).toBe(true)
        expect(calls.map((call) => call.url)).toEqual([
          'https://api.example.com/v1/chat/completions',
          'https://api.example.com/v1/chat/completions',
        ])
        expect(calls.map((call) => call.proxy)).toEqual([undefined, undefined])
      } finally {
        globalThis.fetch = originalFetch
        if (originalHttpProxy === undefined) delete process.env.HTTP_PROXY
        else process.env.HTTP_PROXY = originalHttpProxy
        if (originalHttpsProxy === undefined) delete process.env.HTTPS_PROXY
        else process.env.HTTPS_PROXY = originalHttpsProxy
        if (originalLowerHttpProxy === undefined) delete process.env.http_proxy
        else process.env.http_proxy = originalLowerHttpProxy
        if (originalLowerHttpsProxy === undefined) delete process.env.https_proxy
        else process.env.https_proxy = originalLowerHttpsProxy
      }
    })

    test.each([180_000, 14_400_000, 21_600_000])('should use the configured network timeout for provider tests (%i ms)', async timeoutMs => {
      await fs.writeFile(
        path.join(tmpDir, 'settings.json'),
        JSON.stringify({
          network: {
            aiRequestTimeoutMs: timeoutMs,
            proxy: { mode: 'system', url: '' },
          },
        }),
        'utf-8',
      )
      const originalFetch = globalThis.fetch
      const originalTimeout = AbortSignal.timeout
      const timeoutCalls: number[] = []
      globalThis.fetch = offlineFetch(mock(async (_url: string | URL | Request, _init?: RequestInit) => {
        return new Response(JSON.stringify({
          type: 'message',
          model: 'model-main',
          content: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }))
      AbortSignal.timeout = ((ms: number) => {
        timeoutCalls.push(ms)
        return originalTimeout(ms)
      }) as typeof AbortSignal.timeout

      try {
        const svc = new ProviderService()
        await svc.testProviderConfig({
          baseUrl: 'https://api.example.com/anthropic',
          apiKey: 'sk-api',
          modelId: 'model-main',
          authStrategy: 'api_key',
          apiFormat: 'anthropic',
        })

        expect(timeoutCalls).toEqual([timeoutMs])
      } finally {
        AbortSignal.timeout = originalTimeout
        globalThis.fetch = originalFetch
      }
    })
  })
})

// =============================================================================
// Providers REST API
// =============================================================================

describe('Providers API', () => {
  beforeEach(setup)
  afterEach(teardown)

  describe('desktop provider editor commit', () => {
    async function save(body: Record<string, unknown>) {
      const { req, url, segments } = makeRequest('POST', '/api/providers/settings', body)
      return handleProvidersApi(req, url, segments)
    }

    describe('array publication recovery', () => {
      // These same-name rows have distinct extensions that round to the same JS number.
      const first = '{"name":"same","extension":9007199254740992}'
      const row = (rules: { model: string; extra?: boolean }[]) =>
        `{"name":"same","extension":9007199254740993,"rules":${JSON.stringify(rules)}}`
      const second = row([{ model: 'before' }])
      const edited = row([{ model: 'selected' }])
      const other = '{"name":"other","extension":9007199254740997}'
      const original = `{"custom":[${first},${second}],"keep":true}\n`
      const published = `{"custom":[${first},${edited}],"keep":true}`

      async function prepareEdit() {
        const { id } = await new ProviderService().addProvider(sampleInput())
        const dir = getEchoFlowInternalDir(tmpDir)
        const index = path.join(dir, 'providers.json')
        const managed = path.join(dir, 'settings.json')
        await fs.writeFile(managed, original)
        const changes = [{ key: 'custom', previous: JSON.parse(original).custom, value: JSON.parse(published).custom }]
        const post = () => save({ id, input: { name: 'Edited' }, changes })
        return { post, managed, index, pending: index + '.pending' }
      }

      async function interruptWith(concurrent: string) {
        const files = await prepareEdit()
        const { managed, index, post } = files
        const before = await fs.readFile(index)
        const displaced = managed + '.published'
        const rename = fs.rename
        const trap = spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
          await rename(source, destination)
          if (destination === managed) {
            await rename(managed, displaced)
            await fs.writeFile(managed, concurrent)
          }
        })
        try {
          expect((await post()).status).toBe(409)
        } finally {
          trap.mockRestore()
        }
        const staged = parseStoredJson(await fs.readFile(displaced, 'utf8'), { reviver: preserveStoredNumber })
        expect(JSON.stringify(staged)).toBe(published)
        expect(await fs.readFile(index)).toEqual(before)
        expect(await fs.readFile(managed, 'utf8')).toBe(concurrent)
        return { ...files, before, displaced }
      }

      async function expectColdStart(state: 'blocked' | 'ready') {
        const migrations = path.resolve(import.meta.dir, '../services/persistentStorageMigrations.ts')
        const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
          const { ensurePersistentStorageUpgraded } = await import(${JSON.stringify(migrations)})
          try {
            const { failures } = await ensurePersistentStorageUpgraded()
            if (failures.length) throw new Error(failures.join(', '))
          } catch (error) {
            if (error.statusCode !== 409) throw error
            process.exitCode = 42
          }
        `], { env: { ...process.env, HOME: tmpDir, CLAUDE_CONFIG_DIR: tmpDir }, stdout: 'ignore', stderr: 'pipe' })
        const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
        expect(status, error).toBe(state === 'blocked' ? 42 : 0)
      }

      test.each([
        { edit: 'prepend', rows: [other, first, edited] },
        { edit: 'append', rows: [first, edited, other] },
        { edit: 'deletion', rows: [edited] },
        { edit: 'reorder', rows: [edited, first] },
        { edit: 'nested insertion', rows: [first, row([{ model: 'other' }, { model: 'selected' }])] },
        { edit: 'same-position fragment', rows: [first, row([{ model: 'selected', extra: true }])] },
      ])('keeps the receipt across a concurrent $edit and restart until the original returns', async ({ rows }) => {
        const concurrent = `{"custom":[${rows.join(',')}],"keep":true,"external":true}\n`
        const { managed, index, pending, before, displaced, post } = await interruptWith(concurrent)
        expect(await fs.exists(pending)).toBe(true)
        const receipt = await fs.readFile(pending)
        expect(Buffer.from(JSON.parse(receipt.toString()).managed.before, 'base64').toString()).toBe(original)
        await expect(new ProviderService().getManagedSettings()).rejects.toMatchObject({ statusCode: 409 })
        await expectColdStart('blocked')
        await expect(new ProviderService().listProviders()).rejects.toMatchObject({ statusCode: 409 })
        expect((await post()).status).toBe(409)
        expect(await fs.readFile(pending)).toEqual(receipt)
        expect(await fs.readFile(index)).toEqual(before)
        expect(await fs.readFile(managed, 'utf8')).toBe(concurrent)

        const saved = managed + '.external'
        await fs.rename(managed, saved)
        await fs.rename(displaced, managed)
        await expectColdStart('ready')
        expect(await fs.exists(pending)).toBe(false)
        expect(await fs.readFile(managed, 'utf8')).toBe(original)
        expect(await fs.readFile(index)).toEqual(before)
        expect((await post()).status).toBe(200)
        expect(await fs.readFile(saved, 'utf8')).toBe(concurrent)
        const result = parseStoredJson(await fs.readFile(managed, 'utf8'), { reviver: preserveStoredNumber })
        expect(JSON.stringify(result)).toBe(published)
        expect(await fs.exists(pending)).toBe(false)
      })

      test('an independent edit based on the original array survives restart and explicit retry', async () => {
        const concurrent = `{"custom":[${first},${second}],"keep":true,"external":true}\n`
        const { managed, pending, post } = await interruptWith(concurrent)
        expect(await fs.exists(pending)).toBe(false)
        await expectColdStart('ready')
        expect(await fs.readFile(managed, 'utf8')).toBe(concurrent)
        expect((await post()).status).toBe(200)
        expect(await readSettings()).toMatchObject({ custom: JSON.parse(published).custom, external: true })
        expect(await fs.readFile(managed, 'utf8')).toContain('9007199254740993')
      })

      test('a committed index fences a later array edit and never rolls back the committed selection', async () => {
        const { post, managed, index, pending } = await prepareEdit()
        const unlink = fs.unlink
        const trap = spyOn(fs, 'unlink').mockImplementation(async file => {
          if (file === pending) throw new Error('fixture interrupted cleanup')
          await unlink(file)
        })
        try {
          expect((await post()).status).toBe(200)
        } finally {
          trap.mockRestore()
        }
        const committed = await fs.readFile(index)
        expect(JSON.parse(committed.toString()).providers[0].name).toBe('Edited')
        const receipt = await fs.readFile(pending)
        const selected = await fs.readFile(managed)
        const concurrent = `{"custom":[${edited},${first}],"external":true}\n`
        await fs.writeFile(managed, concurrent)
        await expectColdStart('blocked')
        expect(await fs.readFile(pending)).toEqual(receipt)
        expect(await fs.readFile(index)).toEqual(committed)
        expect(await fs.readFile(managed, 'utf8')).toBe(concurrent)
        await fs.rename(managed, managed + '.external')
        await fs.writeFile(managed, selected)
        await expectColdStart('ready')
        expect(await fs.exists(pending)).toBe(false)
        expect(await fs.readFile(index)).toEqual(committed)
        expect(await fs.readFile(managed)).toEqual(selected)
        expect(await fs.readFile(managed + '.external', 'utf8')).toBe(concurrent)
      })
    })

    test('creates a provider with only the edited shared fields and rejects stale fragments', async () => {
      const service = new ProviderService()
      const previous = { nested: { value: 1, extra: true }, list: ['a', 'b'] }
      await service.updateManagedSettings({
        future: true, model: 'manual', custom: previous,
        env: { KEEP: 'original', ANTHROPIC_BASE_URL: 'https://active.invalid' },
      })
      const input = sampleInput({ requestCompatibility: { maxOutputTokens: 48000 } })
      const change = { key: 'custom', previous, value: { nested: { value: null }, list: ['c'] } }
      const result = await save({ input, changes: [change, { env: true, key: 'EXTRA', value: 'edited' }] })
      expect(result.status).toBe(201)
      const { provider } = await result.json()
      expect(provider).not.toHaveProperty('changes')
      expect((await service.listProviders()).activeId).toBeNull()
      const saved = await readSettings()
      expect(saved).toEqual({
        future: true, model: 'manual', custom: { nested: { value: null, extra: true }, list: ['c'] },
        env: { KEEP: 'original', EXTRA: 'edited', ANTHROPIC_BASE_URL: 'https://active.invalid' },
      })
      expect((await save({ input, changes: [change] })).status).toBe(409)
      expect((await service.listProviders()).providers).toHaveLength(1)
      expect(await readSettings()).toEqual(saved)
      await service.activateProvider(provider.id)
      expect(await readSettings()).toMatchObject({
        future: true, env: { KEEP: 'original', EXTRA: 'edited', CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '48000' },
      })
    })

    test('returns the activated model from the authorized combined create and never repeats it', async () => {
      const service = new ProviderService()
      const changes = [{ key: 'appearance', value: { color: 'blue' } }]
      const input = { ...sampleInput(), activateOnSave: true }
      const { req, url, segments } = makeRequest('POST', '/api/providers/settings', { input, changes })
      const save = spyOn(service, 'addProviderWithReceipt')
      const ordinary = spyOn(service, 'addProvider')
      try {
        const response = await handleProvidersApi(req, url, segments, service)
        expect(response.status).toBe(201)
        const receipt = await response.json()
        expect(receipt).toMatchObject({ modelSelectionCommitted: true, committedModelId: input.models.main })
        expect(save).toHaveBeenCalledTimes(1)
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ activateOnSave: true }), req.signal, changes)
        expect(ordinary).not.toHaveBeenCalled()
        expect((await service.listProviders()).activeId).toBe(receipt.provider.id)
        expect(await readSettings()).toMatchObject({ model: receipt.committedModelId, appearance: { color: 'blue' } })
      } finally {
        ordinary.mockRestore()
        save.mockRestore()
      }
    })

    test('removes a shared environment entry only for its unchanged value and active editor', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const other = await service.addProvider(sampleInput({ name: 'Other' }))
      await service.activateProvider(provider.id)
      await service.updateManagedSettings({}, { KEEP: 'new', REMOVE: 'old' })
      const drop = (id: string, key = 'REMOVE', previous = 'old') => save({
        id, input: { notes: 'full editor' }, changes: [{ key, previous, env: true, remove: true }],
      })
      const before = await readSettings()
      expect((await drop(other.id)).status).toBe(409)
      expect((await drop(provider.id, 'KEEP')).status).toBe(409)
      expect((await drop(provider.id, 'ANTHROPIC_MODEL', provider.models.main)).status).toBe(400)
      expect(await readSettings()).toEqual(before)
      expect((await service.getProvider(provider.id)).notes).not.toBe('full editor')
      expect((await drop(provider.id)).status).toBe(200)
      const saved = await readSettings()
      expect(saved.env).not.toHaveProperty('REMOVE')
      expect(saved.env).toMatchObject({ KEEP: 'new', ANTHROPIC_MODEL: provider.models.main })
      expect((await service.getProvider(provider.id)).notes).toBe('full editor')
    })

    test.each(['new', 'inactive'])('activation cannot authorize an omitted shared field deletion (%s provider)', async kind => {
      const service = new ProviderService()
      const active = await service.addProvider(sampleInput())
      const other = await service.addProvider(sampleInput({ name: 'Other' }))
      await service.activateProvider(active.id)
      await service.updateManagedSettings({}, { KEEP: 'old' })
      const before = await readSettings()
      const providers = await service.listProviders()
      const result = await save({
        ...(kind === 'inactive' && { id: other.id }),
        input: { ...sampleInput({ name: 'Replacement' }), activateOnSave: true },
        changes: [{ env: true, key: 'KEEP', previous: 'old', remove: true }],
      })
      expect(result.status).toBe(409)
      expect(await readSettings()).toEqual(before)
      expect(await service.listProviders()).toEqual(providers)
    })

    test('commits a changed active main once and preserves a later user selection on a combined edit', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const edit = (main: string, key: string) => save({
        id: provider.id, input: { models: { ...provider.models, main } }, changes: [{ key, value: true }],
      })
      const inactive = await edit('inactive', 'first')
      expect(inactive.status).toBe(200)
      expect(await inactive.json()).not.toHaveProperty('committedModelId')
      await service.activateProvider(provider.id)
      const result = await edit('new:7b:1m', 'second')
      expect(await result.json()).toMatchObject({ modelSelectionCommitted: true, committedModelId: 'new:7b:1m' })
      expect(await readSettings()).toMatchObject({ model: 'new:7b', modelContext: '1m', first: true, second: true })
      await service.setCurrentModel('later', provider.id)
      const next = await edit('new:7b:1m', 'third')
      expect(next.status).toBe(200)
      expect(await next.json()).not.toHaveProperty('committedModelId')
      expect(await readSettings()).toMatchObject({ model: 'later', third: true })
    })

    test('leaves both files intact when either the provider revision or the shared edit conflicts', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      await service.activateProvider(provider.id)
      const { req, url, segments } = makeRequest('GET', '/api/providers')
      const { providers: [first] } = await (await handleProvidersApi(req, url, segments)).json()
      await service.updateProvider(provider.id, { apiKey: 'fixture-rotated' })
      await service.updateManagedSettings({ future: true }, { EXTRA: 'current' })
      const index = await readProvidersConfig()
      const settings = await readSettings()
      const input = { name: 'changed' }
      const change = { key: 'added', value: 1 }
      const stale = await save({
        id: provider.id, input: { ...input, expectedRevision: first.editRevision }, changes: [change],
      })
      expect(stale.status).toBe(409)
      expect(await stale.text()).not.toContain('fixture-rotated')
      expect(await readProvidersConfig()).toEqual(index)
      expect(await readSettings()).toEqual(settings)
      for (const [invalid, status] of [
        [{ env: true, key: 'EXTRA', previous: 'old', value: 'overwrite' }, 409],
        [{ env: true, key: 'ANTHROPIC_BASE_URL', value: 'https://other.invalid' }, 400],
        [{ key: 'schemaVersion', value: 100 }, 400],
        [{ env: true, key: 'EXTRA', previous: 'current', value: {} }, 400],
        [{ key: 'missingValue' }, 400],
      ] as const) {
        expect((await save({ id: provider.id, input, changes: [change, invalid] })).status).toBe(status)
        expect(await readProvidersConfig()).toEqual(index)
        expect(await readSettings()).toEqual(settings)
      }
      await service.activateOfficial()
      await service.deleteProvider(provider.id)
      const afterDelete = await readSettings()
      expect((await save({ id: provider.id, input, changes: [change] })).status).toBe(404)
      expect((await service.listProviders()).providers).toEqual([])
      expect(await readSettings()).toEqual(afterDelete)
    })

    test('rejects remote, malformed and cancelled combined saves before writing either file', async () => {
      const { handleApiRequest } = await import('../router.js')
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      await service.updateManagedSettings({ future: true })
      const index = await readProvidersConfig()
      const settings = await readSettings()
      const changes = [{ key: 'added', value: 1 }]
      const input = sampleInput()
      const { req, url, segments } = makeRequest('POST', '/api/providers/settings', { input, changes })
      expect((await handleApiRequest(req, url, { remoteBrowser: true })).status).toBe(403)
      for (const invalid of [
        { input, changes: [] }, { input: {}, changes }, { input, changes, extra: true },
        { input, changes: [{ key: 'added', value: 1, extra: true }] },
        { id: '', input, changes }, { id: provider.id, input: { expectedRevision: null }, changes },
      ]) {
        expect((await save(invalid)).status).toBe(400)
      }
      const nested = makeRequest('POST', '/api/providers/settings/extra', { input, changes })
      expect((await handleProvidersApi(nested.req, nested.url, nested.segments)).status).toBe(405)
      const create = spyOn(service, 'addProvider')
      const update = spyOn(service, 'updateProviderWithReceipt')
      try {
        const cancel = async (body: Record<string, unknown>) => {
          const cancelled = new Request(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.abort() })
          expect((await handleProvidersApi(cancelled, url, segments, service)).status).toBe(499)
          return cancelled.signal
        }
        const createSignal = await cancel({ input, changes })
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: input.name }), createSignal, changes)
        const updateSignal = await cancel({ id: provider.id, input: { notes: 'changed' }, changes })
        expect(update).toHaveBeenCalledWith(provider.id, { notes: 'changed' }, updateSignal, changes)
      } finally {
        create.mockRestore()
        update.mockRestore()
      }
      expect(await readProvidersConfig()).toEqual(index)
      expect(await readSettings()).toEqual(settings)
    })
  })

  describe('provider selection receipts', () => {
    async function request(method: string, route: string, body?: Record<string, unknown>) {
      const { req, url, segments } = makeRequest(method, '/api/providers' + route, body)
      return handleProvidersApi(req, url, segments)
    }

    test('rejects a stale edit without changing credentials or either file', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      await service.activateProvider(provider.id)
      const { providers: [first] } = await (await request('GET', '')).json()
      await service.updateProvider(provider.id, {
        apiKey: 'fake-new', models: { ...provider.models, main: 'changed-in-another-window' },
      })
      const index = await readProvidersConfig()
      const settings = await readSettings()
      const result = await request('PUT', '/' + provider.id, {
        apiKey: first.apiKey, models: first.models, notes: 'only notes changed', expectedRevision: first.editRevision,
      })
      expect(result.status).toBe(409)
      expect(await readProvidersConfig()).toEqual(index)
      expect(await readSettings()).toEqual(settings)
      expect(JSON.stringify(await result.json())).not.toContain('fake-new')
    })

    test('ordinary edit identifies a changed active main only and preserves a later picker choice', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const edit = async (main: string) => {
        const response = await request('PUT', '/' + provider.id, { models: { ...provider.models, main } })
        expect(response.status).toBe(200)
        return response.json()
      }
      expect(await edit('not-active')).not.toHaveProperty('committedModelId')
      await service.activateProvider(provider.id)
      expect(await edit('next:1m')).toMatchObject({ modelSelectionCommitted: true, committedModelId: 'next:1m' })
      expect(await readSettings()).toMatchObject({ model: 'next', modelContext: '1m' })
      await service.setCurrentModel('later', provider.id)
      expect(await edit('next:1m')).not.toHaveProperty('committedModelId')
      expect(await readSettings()).toMatchObject({ model: 'later' })
    })

    test.each(['create', 'inactive', 'active'])('phone save and use commits the selected main and provider together (%s)', async mode => {
      const service = new ProviderService()
      const input = sampleInput({ model1mSupport: { main: true, fable: false, haiku: false, sonnet: false, opus: false } })
      const existing = mode === 'create' ? undefined : await service.addProvider(input)
      if (mode === 'active' && existing) {
        await service.activateProvider(existing.id)
        await service.updateCurrentModel(existing.id, { model: 'selected-earlier' }, {})
      }
      const response = existing
        ? await request('PUT', '/' + existing.id, { apiKey: 'fixture-next', activateOnSave: true })
        : await request('POST', '', { ...input, activateOnSave: true })
      expect(response.status).toBe(existing ? 200 : 201)
      const receipt = await response.json()
      expect(receipt).toMatchObject({ modelSelectionCommitted: true, committedModelId: 'model-main[1m]' })
      const saved = await service.listProviders()
      expect(saved.activeId).toBe(receipt.provider.id)
      expect(saved.providers[0]).not.toHaveProperty('activateOnSave')
      expect(saved.providers[0]?.apiKey).toBe(existing ? 'fixture-next' : input.apiKey)
      expect(await readSettings()).toMatchObject({ model: 'model-main[1m]' })
    })

    test('phone model edits retain a redacted key and commit once through the remote browser router', async () => {
      const { handleApiRequest } = await import('../router.js')
      const { ApiClient } = await import('../../../mobile/src/core/client.js')
      const { savePhoneModel } = await import('../../../mobile/src/core/runtimeCatalog.js')
      const writes: string[] = []
      const edits: unknown[] = []
      const service = new ProviderService()
      const host = { name: 'Phone', id: '@phone', auth: 'lan' as const, url: 'http://127.0.0.1:41911' }
      const client = new ApiClient(host, 'fixture', {
        fetch: async (url, init) => {
          if (init.method !== 'GET') writes.push(init.method + ' ' + new URL(url).pathname)
          const request = new Request(url, init)
          if (init.method === 'PUT') edits.push(await request.clone().json())
          const response = await handleApiRequest(request, new URL(url), { remoteBrowser: true })
          expect(await response.clone().text()).not.toContain('fixture-key')
          if (init.method !== 'GET') {
            expect(await response.clone().json()).toMatchObject({
              provider: { apiKey: '', hasApiKey: true }, modelSelectionCommitted: true,
              committedModelId: init.method === 'POST' ? 'main' : 'edited:1m',
            })
          }
          return response
        },
      })
      const form = { model: 'main', apiFormat: 'anthropic' as const, baseUrl: 'https://fixture.invalid', apiKey: 'fixture-key' }
      await savePhoneModel(client, form)
      expect(writes).toEqual(['POST /api/providers'])
      const { providers, activeId } = await client.get<import('../../../mobile/src/core/runtimeCatalog.js').ProviderList>('/api/providers')
      const existing = providers[0]!
      expect(existing).toMatchObject({ id: activeId, apiKey: '', hasApiKey: true })
      expect(existing.editRevision).toMatch(/^[0-9a-f]{64}$/)
      await savePhoneModel(client, { ...form, model: 'edited:1m', apiKey: '' }, existing)
      expect(writes).toEqual(['POST /api/providers', 'PUT /api/providers/' + activeId])
      expect(edits).toEqual([expect.objectContaining({
        expectedRevision: existing.editRevision, apiKey: '', activateOnSave: true,
      })])
      expect((await service.getProvider(existing.id)).apiKey).toBe(form.apiKey)
      expect(await readSettings()).toMatchObject({ model: 'edited', modelContext: '1m' })
    })

    test('remote list and reorder preserve the revision used to reject a stale redacted edit', async () => {
      const { handleApiRequest } = await import('../router.js')
      const service = new ProviderService()
      const original = await service.addProvider(sampleInput())
      const remote = async (method: string, route: string, body?: Record<string, unknown>) => {
        const { req, url } = makeRequest(method, '/api/providers' + route, body)
        return handleApiRequest(req, url, { remoteBrowser: true })
      }
      const list = await (await remote('GET', '')).json()
      expect(list.selectModelOnActivation).toBe(true)
      const { editRevision } = list.providers[0]
      expect(editRevision).toMatch(/^[0-9a-f]{64}$/)
      const reordered = await (await remote('PUT', '/reorder', { orderedIds: [original.id] })).json()
      expect(reordered.providers[0]).toMatchObject({ apiKey: '', hasApiKey: true, editRevision })
      await service.updateProvider(original.id, { apiKey: 'fixture-rotated' })
      const before = await readProvidersConfig()
      const response = await remote('PUT', '/' + original.id, {
        apiKey: '', models: original.models, expectedRevision: editRevision, activateOnSave: true,
      })
      expect(response.status).toBe(409)
      expect(await response.text()).not.toContain('fixture-rotated')
      expect(await readProvidersConfig()).toEqual(before)
    })

    test('rejects malformed revision and activation fields before publishing any change', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const before = await readProvidersConfig()
      for (const expectedRevision of [null, '', 'invalid', 'a'.repeat(65), 1]) {
        const response = await request('PUT', '/' + provider.id, { name: 'invalid', expectedRevision })
        expect(response.status).toBe(400)
      }
      const bad = { ...sampleInput(), activateOnSave: 'true' }
      expect((await request('POST', '', bad)).status).toBe(400)
      expect((await request('PUT', '/' + provider.id, bad)).status).toBe(400)
      expect(await readProvidersConfig()).toEqual(before)
    })

    test('routes receipt writes through the authorized writer and preserves cancellation', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const before = await readProvidersConfig()
      const create = spyOn(service, 'addProviderWithReceipt')
      const update = spyOn(service, 'updateProviderWithReceipt')
      const activate = spyOn(service, 'activateProvider')
      const official = spyOn(service, 'activateOfficial')
      const aborted = async (method: string, route: string, body: Record<string, unknown>) => {
        const { req, url, segments } = makeRequest(method, '/api/providers' + route, body)
        const cancelled = new Request(req, { signal: AbortSignal.abort() })
        expect((await handleProvidersApi(cancelled, url, segments, service)).status).toBe(499)
        return cancelled.signal
      }
      try {
        const createSignal = await aborted('POST', '', { ...sampleInput(), activateOnSave: true })
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ activateOnSave: true }), createSignal)
        const updateSignal = await aborted('PUT', '/' + provider.id, { model1mSupport: null })
        expect(update).toHaveBeenCalledWith(provider.id, { model1mSupport: null }, updateSignal)
        const pick = { selectModelId: 'selected' }
        const activationSignal = await aborted('POST', '/' + provider.id + '/activate', pick)
        expect(activate).toHaveBeenCalledWith(provider.id, activationSignal, 'selected')
        const officialSignal = await aborted('POST', '/official', pick)
        expect(official).toHaveBeenCalledWith(officialSignal, 'selected')
        expect(await readProvidersConfig()).toEqual(before)
      } finally {
        create.mockRestore()
        update.mockRestore()
        activate.mockRestore()
        official.mockRestore()
      }
    })

    test('a missing phone key cannot activate or partially save a provider', async () => {
      const service = new ProviderService()
      const original = await service.addProvider(sampleInput())
      const before = await readProvidersConfig()
      expect((await request('PUT', '/' + original.id, { apiKey: '', activateOnSave: true })).status).toBe(400)
      expect((await request('POST', '', { ...sampleInput({ apiKey: '' }), activateOnSave: true })).status).toBe(400)
      expect(await readProvidersConfig()).toEqual(before)
    })

    test.each(['saved', 'openai-official', 'official'])('an explicit picker selection shares the provider activation commit (%s)', async kind => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput())
      const saved = kind === 'saved'
      const claude = kind === 'official'
      if (claude) await service.activateProvider(provider.id)
      const id = saved ? provider.id : kind
      const route = claude ? '/official' : '/' + id + '/activate'
      const target = 'another:7b:1m'
      const response = await request('POST', route, { selectModelId: target })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ modelSelectionCommitted: true, committedModelId: target })
      const list = await (await request('GET', '')).json()
      expect(list.selectModelOnActivation).toBe(true)
      expect(list.activeId).toBe(claude ? null : id)
      const actual = claude ? JSON.parse(await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf8')) : await readSettings()
      expect(actual).toMatchObject({ model: 'another:7b', modelContext: '1m' })
      expect(actual.env?.ANTHROPIC_MODEL).not.toBe(target)
      for (const selectModelId of [':1m', '  ', null, 7]) {
        expect((await request('POST', route, { selectModelId })).status).toBe(400)
      }
      expect((await service.listProviders()).activeId).toBe(list.activeId)
    })

    test('keeps the edit revision across unrelated writes and reorder without persisting it', async () => {
      const service = new ProviderService()
      const first = await service.addProvider(sampleInput())
      const second = await service.addProvider(sampleInput({ name: 'Second' }))
      const list = await (await request('GET', '')).json()
      const revision = list.providers[0].editRevision
      expect(revision).toEqual(expect.any(String))
      await service.updateProvider(second.id, { name: 'Changed separately' })
      const reordered = await (await request('PUT', '/reorder', { orderedIds: [second.id, first.id] })).json()
      expect(reordered.providers[1].editRevision).toBe(revision)
      const update = await request('PUT', '/' + first.id, { notes: 'current edit', expectedRevision: revision })
      expect(update.status).toBe(200)
      const changed = await service.getProvider(first.id)
      expect(changed.notes).toBe('current edit')
      expect(changed).not.toHaveProperty('expectedRevision')
      expect(changed).not.toHaveProperty('editRevision')
      expect((await request('PUT', '/' + first.id, { name: 'old edit', expectedRevision: revision })).status).toBe(409)
      expect((await request('PUT', '/' + first.id, { name: 'invalid', expectedRevision: null })).status).toBe(400)
    })

    test('activation and edit receipts match the actual flagged main slot committed to managed settings', async () => {
      const service = new ProviderService()
      const support = { main: true, fable: false, haiku: false, sonnet: false, opus: false }
      const provider = await service.addProvider(sampleInput({ model1mSupport: support }))
      const path = '/' + provider.id
      const activated = await (await request('POST', path + '/activate')).json()
      expect(activated.committedModelId).toBe('model-main[1m]')
      expect((await readSettings()).model).toBe('model-main[1m]')
      const edit = await request('PUT', path, { models: { ...provider.models, main: 'local:7b' } })
      expect(await edit.json()).toMatchObject({ committedModelId: 'local:7b[1m]' })
      expect(await readSettings()).toMatchObject({
        model: 'local:7b[1m]', env: { ANTHROPIC_MODEL: 'local:7b[1m]' },
      })
      await service.updateCurrentModel(provider.id, { model: 'model-haiku' }, {})
      const clear = await request('PUT', path, { model1mSupport: null })
      expect(await clear.json()).not.toHaveProperty('committedModelId')
      expect(await readSettings()).toMatchObject({ model: 'model-haiku', env: { ANTHROPIC_MODEL: 'local:7b' } })
    })

    test('a change to the current main tier follows that slot while an explicit off survives restart', async () => {
      const service = new ProviderService()
      const provider = await service.addProvider(sampleInput({
        models: { ...sampleInput().models, main: 'model-main:1m' },
      }))
      await service.activateProvider(provider.id)
      const flags = { main: false, fable: false, haiku: false, sonnet: false, opus: false }
      const response = await request('PUT', '/' + provider.id, { model1mSupport: flags })
      expect(await response.json()).toMatchObject({ committedModelId: 'model-main' })
      expect(await readSettings()).not.toHaveProperty('modelContext')
      expect(await new ProviderService().getProviderRuntimeEnv(provider.id)).toMatchObject({ ANTHROPIC_MODEL: 'model-main' })
      await service.updateProvider(provider.id, { model1mSupport: { ...flags, main: true } })
      expect(await readSettings()).toMatchObject({ model: 'model-main[1m]', env: { ANTHROPIC_MODEL: 'model-main[1m]' } })
    })
  })

  test('PUT /settings preserves omitted provider environment and nested fields in a pasted fragment', async () => {
    const service = new ProviderService()
    await service.updateManagedSettings({
      env: { KEEP: 'original', EDIT: 'old' },
      custom: { nested: { value: 1, extra: true }, list: ['a', 'b'] },
      future: true,
    })
    const { req, url, segments } = makeRequest('PUT', '/api/providers/settings', {
      env: { EDIT: 'new', ADD: 'added' },
      custom: { nested: { value: null }, list: ['c'] },
    })
    expect((await handleProvidersApi(req, url, segments)).status).toBe(200)
    const stored = await readSettings()
    expect(stored.env).toEqual({ KEEP: 'original', EDIT: 'new', ADD: 'added' })
    expect(stored.custom).toEqual({ nested: { value: null, extra: true }, list: ['c'] })
    expect(stored.future).toBe(true)
  })

  test('PUT /settings applies simultaneous fragments to the current settings inside the write lease', async () => {
    const replies = await Promise.all(['FIRST', 'SECOND'].map(key => {
      const { req, url, segments } = makeRequest('PUT', '/api/providers/settings', {
        env: { [key]: 'updated' }, custom: { nested: { [key]: true } },
      })
      return handleProvidersApi(req, url, segments)
    }))
    expect(replies.map(reply => reply.status)).toEqual([200, 200])
    expect(await readSettings()).toMatchObject({
      env: { FIRST: 'updated', SECOND: 'updated' },
      custom: { nested: { FIRST: true, SECOND: true } },
    })
  })

  test('PUT /settings can remove a custom environment key from a complete editor preview', async () => {
    const env = {
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      ANTHROPIC_MODEL: 'main',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus',
      KEEP: 'unchanged',
    }
    await new ProviderService().updateManagedSettings({ env: { ...env, REMOVE: 'old' }, custom: { extra: true } })
    const { req, url, segments } = makeRequest('PUT', '/api/providers/settings', { env, custom: { edit: true } })
    expect((await handleProvidersApi(req, url, segments)).status).toBe(200)
    const stored = await readSettings()
    expect(stored.env).toEqual(env)
    expect(stored.custom).toEqual({ extra: true, edit: true })
  })

  test('PUT /settings rejects malformed provider environment fragments without changing stored bytes', async () => {
    await new ProviderService().updateManagedSettings({ env: { KEEP: 'original' } })
    const file = path.join(getEchoFlowInternalDir(tmpDir), 'settings.json')
    const original = await fs.readFile(file)
    const badEnv = [['oops'], 'oops', null, { KEY: 1 }].map(env => ({ env, theme: 'changed' }))
    const { url, segments } = makeRequest('PUT', '/api/providers/settings')
    for (const body of [[], 'oops', null, ...badEnv]) {
      const req = new Request(url, { method: 'PUT', body: JSON.stringify(body) })
      expect((await handleProvidersApi(req, url, segments)).status).toBe(400)
      expect(await fs.readFile(file)).toEqual(original)
    }
  })

  test('PUT /settings keeps hidden routing data if a full preview is saved before the provider update fails', async () => {
    const service = new ProviderService()
    const provider = await service.addProvider(sampleInput({
      imageGeneration: { model: 'image-model', apiKey: 'fixture-image-key' },
    }))
    await service.activateProvider(provider.id)
    const before = (await readSettings()).env as Record<string, string>
    const hidden = {
      ECHOFLOW_IMAGE_MODEL: 'image-model', ECHOFLOW_IMAGE_API_KEY: 'fixture-image-key',
      ECHOFLOW_IMAGE_PROVIDER_ID: provider.id, CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
    }
    expect(before).toMatchObject(hidden)
    const env = Object.fromEntries(Object.entries(before).filter(([key]) => !Object.hasOwn(hidden, key)))
    const { req, url, segments } = makeRequest('PUT', '/api/providers/settings', { env: { ...env, CUSTOM: 'added' } })
    expect((await handleProvidersApi(req, url, segments)).status).toBe(200)
    await expect(service.updateProvider('missing', { name: 'Renamed' })).rejects.toThrow()
    expect((await readSettings()).env).toEqual({ ...before, CUSTOM: 'added' })

    await service.updateProvider(provider.id, { imageGeneration: null })
    expect((await readSettings()).env).not.toHaveProperty('ECHOFLOW_IMAGE_API_KEY')
  })

  test('PUT /settings refuses to overwrite an invalid environment stored after startup', async () => {
    await new ProviderService().updateManagedSettings({ env: {} })
    const file = path.join(getEchoFlowInternalDir(tmpDir), 'settings.json')
    const original = '{"env":"unknown format","future":true}'
    await fs.writeFile(file, original)
    const { req, url, segments } = makeRequest('PUT', '/api/providers/settings', { env: { KEY: 'new' } })
    expect((await handleProvidersApi(req, url, segments)).status).toBe(409)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
  })

  // ─── GET /api/providers ──────────────────────────────────────────────────

  test('GET /api/providers should return empty list initially', async () => {
    const { req, url, segments } = makeRequest('GET', '/api/providers')
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { providers: unknown[] }
    expect(body.providers).toEqual([])
  })

  test('GET /api/providers should list added providers', async () => {
    // Seed a provider via service
    const svc = new ProviderService()
    await svc.addProvider(sampleInput())

    const { req, url, segments } = makeRequest('GET', '/api/providers')
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { providers: { name: string; apiKey: string }[] }
    expect(body.providers).toHaveLength(1)
    expect(body.providers[0].name).toBe('Test Provider')
    expect(body.providers[0].apiKey).toBe('sk-test-key-123')
  })

  test('GET /api/providers preserves a drag across built-in rows after reopening settings', async () => {
    const svc = new ProviderService()
    const a = await svc.addProvider(sampleInput({ name: 'A' }))
    const b = await svc.addProvider(sampleInput({ name: 'B' }))
    await svc.activateProvider(a.id)
    const draggedOrder = ['grok-official', b.id, 'claude-official', 'openai-official', a.id, 'deepseek-account']

    const reorder = makeRequest('PUT', '/api/providers/reorder', { orderedIds: draggedOrder })
    const reorderRes = await handleProvidersApi(reorder.req, reorder.url, reorder.segments)
    expect(reorderRes.status).toBe(200)
    expect(((await reorderRes.json()) as { providerOrder: string[] }).providerOrder).toEqual(draggedOrder)
    expect((await readProvidersConfig()).providerOrder).toEqual(draggedOrder)
    expect((await new ProviderService().listProviders()).providerOrder).toEqual(draggedOrder)

    // Reopening Settings refetches this route, rather than the reorder response.
    const { req, url, segments } = makeRequest('GET', '/api/providers')
    const res = await handleProvidersApi(req, url, segments)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      providers: { id: string }[]
      providerOrder: string[]
      activeId: string | null
    }
    expect(body.providerOrder).toEqual(draggedOrder)
    expect(body.providers.map((provider) => provider.id)).toEqual([b.id, a.id])
    expect(body.activeId).toBe(a.id)
  })

  test('GET /api/providers preserves built-in positions after a legacy saved-only reorder', async () => {
    const svc = new ProviderService()
    const a = await svc.addProvider(sampleInput({ name: 'A' }))
    const b = await svc.addProvider(sampleInput({ name: 'B' }))
    await svc.reorderProviders(['grok-official', b.id, 'claude-official', 'openai-official', a.id, 'deepseek-account'])

    const reorder = makeRequest('PUT', '/api/providers/reorder', { orderedIds: [a.id, b.id] })
    const reorderRes = await handleProvidersApi(reorder.req, reorder.url, reorder.segments)
    expect(reorderRes.status).toBe(200)

    const { req, url, segments } = makeRequest('GET', '/api/providers')
    const res = await handleProvidersApi(req, url, segments)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { providers: { id: string }[]; providerOrder: string[] }
    expect(body.providerOrder).toEqual([
      'grok-official', a.id, 'claude-official', 'openai-official', b.id, 'deepseek-account',
    ])
    expect(body.providers.map((provider) => provider.id)).toEqual([a.id, b.id])
  })

  test('GET /api/providers carries the DeepSeek account mapping the user saved', async () => {
    const list = async () => {
      const { req, url, segments } = makeRequest('GET', '/api/providers')
      return (await (await handleProvidersApi(req, url, segments)).json()) as {
        deepSeekAccountModels: Record<string, string>
      }
    }
    expect((await list()).deepSeekAccountModels).toMatchObject({
      main: 'deepseek-flash[1m]',
      fable: 'deepseek-flash[1m]',
      haiku: 'deepseek-flash[1m]',
      sonnet: 'deepseek-flash[1m]',
      opus: 'deepseek-flash[1m]',
    })

    const saved = {
      main: 'deepseek-flash',
      haiku: 'deepseek-flash',
      sonnet: 'deepseek-v4-pro',
      opus: 'deepseek-v4-pro',
    }
    await new ProviderService().updateOfficialProviderModels('deepseek-account', saved)
    expect((await list()).deepSeekAccountModels).toEqual(saved)
  })

  // ─── GET /api/providers/auth-status ──────────────────────────────────────

  test('GET /api/providers/auth-status scopes the check to providerId and never returns keys', async () => {
    const originalApiKey = process.env.ANTHROPIC_API_KEY
    const originalAuthToken = process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    try {
      const svc = new ProviderService()
      const keyed = await svc.addProvider(sampleInput({ name: 'Keyed', apiKey: 'sk-fixture-secret-123' }))
      const keyless = await svc.addProvider(sampleInput({ name: 'Keyless', apiKey: '' }))
      await svc.activateProvider(keyed.id)
      // Every explicit pick below is judged beside an inherited server credential,
      // which no CLI started for an explicit provider receives.
      process.env.ANTHROPIC_API_KEY = 'fake-server-env-key'
      const authStatus = async (query: string) => {
        const { req, url, segments } = makeRequest('GET', `/api/providers/auth-status${query}`)
        const res = await handleProvidersApi(req, url, segments)
        expect(res.status).toBe(200)
        const text = await res.text()
        for (const secret of ['sk-fixture-secret-123', 'fake-server-env-key', 'fake-settings-token']) {
          expect(text).not.toContain(secret)
        }
        return JSON.parse(text) as Record<string, unknown>
      }
      const globalDefault = { hasAuth: true, source: 'agentmates-provider', activeProvider: 'Keyed' }

      // Without (or with a blank) providerId the global default is evaluated as before.
      expect(await authStatus('')).toEqual(globalDefault)
      expect(await authStatus('?providerId=')).toEqual(globalDefault)
      expect(await authStatus('?providerId=%20%20')).toEqual(globalDefault)

      const keylessStatus = { hasAuth: false, source: 'none', activeProvider: 'Keyless' }
      expect(await authStatus(`?providerId=${encodeURIComponent(keyless.id)}`)).toEqual(keylessStatus)
      expect(await authStatus(`?providerId=${encodeURIComponent(` ${keyless.id} `)}`)).toEqual(keylessStatus)
      expect(await authStatus(`?providerId=${encodeURIComponent(keyed.id)}`)).toEqual(globalDefault)
      expect(await authStatus('?providerId=claude-official')).toEqual({ hasAuth: false, source: 'none' })
      expect(await authStatus('?providerId=openai-official')).toEqual({
        hasAuth: false, source: 'none', activeProvider: 'ChatGPT Official',
      })
      expect(await authStatus('?providerId=not-a-provider')).toEqual({ hasAuth: false, source: 'none' })

      // The original settings file is read by the Claude Official CLI itself.
      await fs.writeFile(
        path.join(tmpDir, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'fake-settings-token' } }),
        'utf-8',
      )
      expect(await authStatus('?providerId=claude-official')).toEqual({ hasAuth: true, source: 'original-settings' })
      expect(await authStatus(`?providerId=${encodeURIComponent(keyless.id)}`)).toEqual(keylessStatus)
    } finally {
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = originalApiKey
      if (originalAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
      else process.env.ANTHROPIC_AUTH_TOKEN = originalAuthToken
    }
  })

  // ─── POST /api/providers ─────────────────────────────────────────────────

  test('POST /api/providers should create a provider', async () => {
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      presetId: 'custom',
      name: 'New Provider',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'anthropic',
      autoCompactWindow: 64000,
      disableExperimentalBetas: true,
      models: {
        main: 'gpt-4',
        haiku: 'gpt-4-haiku',
        sonnet: 'gpt-4-sonnet',
        opus: 'gpt-4-opus',
      },
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(201)
    const body = (await res.json()) as { provider: { name: string; models: { main: string }; autoCompactWindow: number; disableExperimentalBetas?: boolean } }
    expect(body.provider.name).toBe('New Provider')
    expect(body.provider.models.main).toBe('gpt-4')
    expect(body.provider.autoCompactWindow).toBe(64000)
    expect(body.provider.disableExperimentalBetas).toBe(true)
  })

  test('POST /api/providers should return 400 for invalid input', async () => {
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      name: '', // invalid: empty name
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(400)
  })

  // ─── PUT /api/providers/reorder ──────────────────────────────────────────

  test('PUT /api/providers/reorder should reorder providers', async () => {
    const svc = new ProviderService()
    const a = await svc.addProvider(sampleInput({ name: 'A' }))
    const b = await svc.addProvider(sampleInput({ name: 'B' }))

    const { req, url, segments } = makeRequest('PUT', '/api/providers/reorder', {
      orderedIds: [b.id, a.id],
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { providers: { name: string }[]; providerOrder: string[] }
    expect(body.providers.map((p) => p.name)).toEqual(['B', 'A'])
    expect(body.providerOrder).toEqual([
      b.id,
      a.id,
      'claude-official',
      'openai-official',
      'grok-official',
      'deepseek-account',
    ])
  })

  test('PUT /api/providers/reorder should return 400 for a non-permutation', async () => {
    const svc = new ProviderService()
    const a = await svc.addProvider(sampleInput({ name: 'A' }))
    await svc.addProvider(sampleInput({ name: 'B' }))

    const { req, url, segments } = makeRequest('PUT', '/api/providers/reorder', {
      orderedIds: [a.id], // missing B
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(400)
  })

  test('PUT /api/providers/reorder should return 400 for empty orderedIds', async () => {
    const { req, url, segments } = makeRequest('PUT', '/api/providers/reorder', {
      orderedIds: [],
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(400)
  })

  test('POST /api/providers/reorder should be method-not-allowed', async () => {
    const { req, url, segments } = makeRequest('POST', '/api/providers/reorder', {
      orderedIds: [],
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(405)
  })

  test('POST /api/providers should return 400 for invalid auto compact window', async () => {
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      presetId: 'custom',
      name: 'New Provider',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      apiFormat: 'anthropic',
      autoCompactWindow: 8000,
      models: {
        main: 'gpt-4',
        haiku: 'gpt-4-haiku',
        sonnet: 'gpt-4-sonnet',
        opus: 'gpt-4-opus',
      },
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(400)
  })

  // ─── GET /api/providers/:id ──────────────────────────────────────────────

  test('GET /api/providers/:id should return a provider', async () => {
    const svc = new ProviderService()
    const added = await svc.addProvider(sampleInput())

    const { req, url, segments } = makeRequest('GET', `/api/providers/${added.id}`)
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { provider: { id: string; name: string } }
    expect(body.provider.id).toBe(added.id)
  })

  test('GET /api/providers/:id should return 404 for unknown id', async () => {
    const { req, url, segments } = makeRequest('GET', '/api/providers/unknown-id')
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(404)
  })

  // ─── PUT /api/providers/:id ──────────────────────────────────────────────

  test('PUT /api/providers/:id should update a provider', async () => {
    const svc = new ProviderService()
    const added = await svc.addProvider(sampleInput())

    const { req, url, segments } = makeRequest('PUT', `/api/providers/${added.id}`, {
      name: 'Renamed Provider',
      disableExperimentalBetas: true,
    })
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { provider: { name: string; disableExperimentalBetas?: boolean } }
    expect(body.provider.name).toBe('Renamed Provider')
    expect(body.provider.disableExperimentalBetas).toBe(true)
  })

  // ─── DELETE /api/providers/:id ───────────────────────────────────────────

  test('DELETE /api/providers/:id should delete an inactive provider', async () => {
    const svc = new ProviderService()
    await svc.addProvider(sampleInput({ name: 'First' }))
    const second = await svc.addProvider(sampleInput({ name: 'Second' }))

    const { req, url, segments } = makeRequest('DELETE', `/api/providers/${second.id}`)
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean }
    expect(body.ok).toBe(true)
  })

  test('DELETE /api/providers/:id should return 409 for active provider', async () => {
    const svc = new ProviderService()
    const active = await svc.addProvider(sampleInput())
    await svc.activateProvider(active.id)

    const { req, url, segments } = makeRequest('DELETE', `/api/providers/${active.id}`)
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(409)
  })

  // ─── POST /api/providers/:id/activate ────────────────────────────────────

  test('acknowledges atomic model selection and preserves later picks on unrelated edits and reactivation', async () => {
    const service = new ProviderService()
    const provider = await service.addProvider(sampleInput({
      proxy: { mode: 'direct' }, requestCompatibility: { maxOutputTokens: 4096 },
    }))
    const request = async (method: string, route: string, body?: Record<string, unknown>) => {
      const { req, url, segments } = makeRequest(method, '/api/providers/' + route, body)
      const response = await handleProvidersApi(req, url, segments)
      expect(response.status).toBe(200)
      return response.json()
    }
    const activate = provider.id + '/activate'
    expect(await request('POST', activate, { modelId: 'session-only' })).toMatchObject({
      ok: true, modelSelectionCommitted: true,
    })
    expect(await readSettings()).toMatchObject({ model: provider.models.main })
    await service.setCurrentModel('claude-current:1m', provider.id)
    const edit = await request('PUT', provider.id, { models: provider.models, notes: 'new' })
    expect(edit).toMatchObject({
      modelSelectionCommitted: true,
      provider: { id: provider.id, notes: 'new', proxy: provider.proxy, requestCompatibility: provider.requestCompatibility },
    })
    expect(edit).not.toHaveProperty('committedModelId')
    expect(await request('POST', activate)).not.toHaveProperty('committedModelId')
    expect(await readSettings()).toMatchObject({
      model: 'claude-current', modelContext: '1m', env: { CLAUDE_CODE_ATTRIBUTION_HEADER: '1' },
    })
    const models = { ...provider.models, main: 'local:7b:1m' }
    expect(await request('PUT', provider.id, { models })).toMatchObject({ modelSelectionCommitted: true })
    expect(await readSettings()).toMatchObject({
      model: 'local:7b', modelContext: '1m', env: { CLAUDE_CODE_ATTRIBUTION_HEADER: '0' },
    })
    expect(await request('POST', 'official')).toMatchObject({ ok: true, modelSelectionCommitted: true })
  })

  test('uses the authorized provider writer and request signal instead of retrying a revoked activation', async () => {
    const service = new ProviderService()
    const provider = await service.addProvider(sampleInput())
    const { req, url, segments } = makeRequest('POST', '/api/providers/' + provider.id + '/activate')
    const writer = spyOn(service, 'activateProvider').mockRejectedValue(new DOMException('Revoked', 'AbortError'))
    try {
      const response = await handleProvidersApi(req, url, segments, service)
      expect(response.status).toBe(499)
      expect(writer).toHaveBeenCalledTimes(1)
      expect(writer).toHaveBeenCalledWith(provider.id, req.signal)
      expect((await service.listProviders()).activeId).toBeNull()
    } finally {
      writer.mockRestore()
    }
  })

  test('POST /api/providers/:id/activate should activate a provider', async () => {
    const svc = new ProviderService()
    await svc.addProvider(sampleInput({ name: 'First' }))
    const second = await svc.addProvider(
      sampleInput({
        name: 'Second',
        baseUrl: 'https://second.example.com',
        apiKey: 'sk-second',
      }),
    )

    const { req, url, segments } = makeRequest(
      'POST',
      `/api/providers/${second.id}/activate`,
    )
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean }
    expect(body.ok).toBe(true)

    // Verify settings were synced
    const settings = await readSettings()
    const env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://second.example.com')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-second')
    expect(env.ANTHROPIC_API_KEY).toBe('')
    expect(env.ANTHROPIC_MODEL).toBe('model-main')
  })

  test('POST /api/providers/:id/activate should not require modelId', async () => {
    const svc = new ProviderService()
    const provider = await svc.addProvider(sampleInput())

    const { req, url, segments } = makeRequest(
      'POST',
      `/api/providers/${provider.id}/activate`,
      {},
    )
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
  })

  test('POST /api/providers/:id/activate should ignore modelId because session runtime selects the model', async () => {
    const svc = new ProviderService()
    const provider = await svc.addProvider(sampleInput())

    const { req, url, segments } = makeRequest(
      'POST',
      `/api/providers/${provider.id}/activate`,
      { modelId: 'non-existent-model' },
    )
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(200)
  })

  test('GET and PUT /api/providers/:id/models configure a built-in OAuth provider', async () => {
    const getRequest = makeRequest('GET', '/api/providers/openai-official/models')
    const initial = await handleProvidersApi(
      getRequest.req,
      getRequest.url,
      getRequest.segments,
    )
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({
      models: { main: 'gpt-6-sol', opus: 'gpt-6-astra' },
    })

    const configured = {
      main: 'gpt-6-astra',
      haiku: 'gpt-6-luna',
      sonnet: 'gpt-6-astra',
      opus: 'gpt-6-astra',
    }
    const putRequest = makeRequest('PUT', '/api/providers/openai-official/models', {
      models: configured,
    })
    const updated = await handleProvidersApi(
      putRequest.req,
      putRequest.url,
      putRequest.segments,
    )
    expect(updated.status).toBe(200)
    expect(await updated.json()).toEqual({ models: configured })
  })

  test('PUT /api/providers/:id/models rejects saved providers', async () => {
    const svc = new ProviderService()
    const provider = await svc.addProvider(sampleInput())
    const request = makeRequest('PUT', `/api/providers/${provider.id}/models`, {
      models: provider.models,
    })

    const response = await handleProvidersApi(request.req, request.url, request.segments)
    expect(response.status).toBe(404)
  })

  test('PUT /api/providers/:id/models rejects an empty main model', async () => {
    const request = makeRequest('PUT', '/api/providers/openai-official/models', {
      models: {
        main: '   ',
        haiku: '',
        sonnet: '',
        opus: '',
      },
    })

    const response = await handleProvidersApi(request.req, request.url, request.segments)
    expect(response.status).toBe(400)
  })

  // ─── Method not allowed ──────────────────────────────────────────────────

  test('should return 405 for unsupported methods', async () => {
    const { req, url, segments } = makeRequest('PATCH', '/api/providers')
    const res = await handleProvidersApi(req, url, segments)

    expect(res.status).toBe(405)
  })
})

describe('custom OpenAI request contract (offline fixtures)', () => {
  beforeEach(setup)
  afterEach(teardown)

  const apiKey = 'sk-apismart-offline-fixture'

  async function createCustomOpenAI() {
    const preset = {
      id: 'custom', name: 'Custom OpenAI fixture', baseUrl: 'https://openai-fixture.example.test/v1',
      apiFormat: 'openai_chat' as const,
      defaultModels: { main: 'deepseek-v4-pro-0813', haiku: 'deepseek-v4-flash-0731-tem', sonnet: 'deepseek-v4-pro-0813', opus: 'deepseek-v4-pro-0813' },
    }
    // Exercise the same API boundary as the desktop's save action.
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      presetId: preset.id, name: preset.name, baseUrl: preset.baseUrl,
      apiFormat: preset.apiFormat, apiKey, models: preset.defaultModels,
    })
    const result = await handleProvidersApi(req, url, segments)
    expect(result.status).toBe(201)
    const saved = await result.json()
    return { preset, provider: saved.provider }
  }

  async function proxy(providerId: string, body: Record<string, unknown>) {
    const { req, url } = makeRequest('POST', `/proxy/providers/${providerId}/v1/messages`, body)
    return handleProxyRequest(req, url)
  }

  test('custom provider save, model fetch, connectivity, and actual chat all use exactly one /v1', async () => {
    const { preset, provider } = await createCustomOpenAI()
    const originalFetch = globalThis.fetch
    const calls: Array<{ url: string; method: string | undefined; body: any }> = []
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method: init?.method, body })
      if (url === 'https://openai-fixture.example.test/v1/models' && init?.method === 'GET') {
        return Response.json({ object: 'list', data: [
          { id: 'deepseek-v4-pro-0813', object: 'model', owned_by: 'deepseek' },
          { id: 'deepseek-v4-flash-0731-tem', object: 'model', owned_by: 'deepseek' },
        ] })
      }
      if (url !== 'https://openai-fixture.example.test/v1/chat/completions' || init?.method !== 'POST') {
        return Response.json({ error: 'Wrong request endpoint' }, { status: 404 })
      }
      return Response.json({
        id: 'chatcmpl-offline', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      })
    })
    try {
      const catalog = makeRequest('POST', '/api/providers/models', { baseUrl: preset.baseUrl, apiKey })
      const models = await handleProvidersApi(catalog.req, catalog.url, catalog.segments)
      expect(models.status).toBe(200)
      expect(await models.json()).toMatchObject({ ok: true, models: [
        { id: 'deepseek-v4-flash-0731-tem' }, { id: 'deepseek-v4-pro-0813' },
      ] })
      const check = await new ProviderService().testProviderConfig({
        baseUrl: preset.baseUrl, apiKey, apiFormat: preset.apiFormat, modelId: preset.defaultModels.main,
      })
      expect(check.connectivity.success).toBe(true)
      expect(check.proxy?.success).toBe(true)
      for (const model of [preset.defaultModels.main, preset.defaultModels.haiku]) {
        const response = await proxy(provider.id, {
          model, max_tokens: 64, system: 'Be helpful.', messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
        })
        expect(calls.at(-1)?.body).toMatchObject({ model, stream: false, messages: [
          { role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'hello' },
        ] })
      }
      expect(calls.map(call => call.url)).toEqual([
        'https://openai-fixture.example.test/v1/models',
        ...Array(4).fill('https://openai-fixture.example.test/v1/chat/completions'),
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('streamed tool calls survive the proxy and their result is sent back with DeepSeek reasoning', async () => {
    const { preset, provider } = await createCustomOpenAI()
    const originalFetch = globalThis.fetch
    const calls: any[] = []
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://openai-fixture.example.test/v1/chat/completions')
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
      calls.push(JSON.parse(String(init?.body)))
      const chunks = calls.length === 1 ? [
        { delta: { role: 'assistant', reasoning_content: 'Need the weather.' } },
        { delta: { tool_calls: [{ index: 0, id: 'call_weather', type: 'function', function: { name: 'weather', arguments: '{"city":' } }] } },
        { delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } },
        { delta: {}, finish_reason: 'tool_calls' },
      ] : [
        { delta: { role: 'assistant', content: 'It is sunny.' } },
        { delta: {}, finish_reason: 'stop' },
      ]
      const data = chunks.map(choice => `data: ${JSON.stringify({
        id: 'chatcmpl-offline-tool', object: 'chat.completion.chunk', model: preset.defaultModels.main,
        choices: [{ index: 0, ...choice }],
      })}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(data, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    try {
      const tool = { name: 'weather', description: 'Get weather', input_schema: {
        type: 'object', properties: { city: { type: 'string' } }, required: ['city'],
      } }
      const first = await proxy(provider.id, { model: preset.defaultModels.main, stream: true, max_tokens: 64,
        messages: [{ role: 'user', content: 'Weather in Paris?' }], tools: [tool], tool_choice: { type: 'auto' },
      })
      expect(first.status).toBe(200)
      const events = (await first.text()).split('\n\n').flatMap(block => {
        const data = block.split('\n').find(line => line.startsWith('data: '))?.slice(6)
        return data ? [JSON.parse(data)] : []
      })
      expect(calls[0]).toMatchObject({ stream: true, stream_options: { include_usage: true },
        tools: [{ type: 'function', function: { name: 'weather', parameters: tool.input_schema } }], tool_choice: 'auto',
      })
      expect(events).toContainEqual(expect.objectContaining({ type: 'content_block_start', content_block: {
        type: 'tool_use', id: 'call_weather', name: 'weather', input: {},
      } }))
      const toolInput = events.filter(event => event.delta?.type === 'input_json_delta')
        .map(event => event.delta.partial_json).join('')
      expect(JSON.parse(toolInput)).toEqual({ city: 'Paris' })
      const thinking = events.filter(event => event.delta?.type === 'thinking_delta')
        .map(event => event.delta.thinking).join('')
      expect(thinking).toBe('Need the weather.')
      expect(events.find(event => event.type === 'message_delta')?.delta.stop_reason).toBe('tool_use')
      expect(events.at(-1)?.type).toBe('message_stop')
      const second = await proxy(provider.id, { model: preset.defaultModels.main, stream: true, max_tokens: 64,
        messages: [
          { role: 'user', content: 'Weather in Paris?' },
          { role: 'assistant', content: [
            { type: 'thinking', thinking },
            { type: 'tool_use', id: 'call_weather', name: 'weather', input: JSON.parse(toolInput) },
          ] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_weather', content: 'sunny' }] },
        ], tools: [tool],
      })
      expect(second.status).toBe(200)
      expect(await second.text()).toContain('It is sunny.')
      expect(calls[1].messages).toEqual([
        { role: 'user', content: 'Weather in Paris?' },
        { role: 'assistant', content: null, reasoning_content: 'Need the weather.', tool_calls: [
          { id: 'call_weather', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_weather', content: 'sunny' },
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

/**
 * A custom Anthropic-compatible endpoint must stay a direct connection:
 * the CLI and the connectivity probe must reach
 * https://anthropic-fixture.example.test/api/v1/messages — exactly one /v1 — over Bearer, with
 * ANTHROPIC_API_KEY cleared so no inherited x-api-key rides along, and with the
 * local proxy staying out of the path entirely. These tests pin that contract
 * against offline fixtures.
 */
describe('custom Anthropic request contract (offline fixtures)', () => {
  beforeEach(setup)
  afterEach(teardown)

  const apiKey = 'sk-or-v1-offline-fixture'

  async function loadPreset() {
    return {
      id: 'custom', name: 'Custom Anthropic fixture', baseUrl: 'https://anthropic-fixture.example.test/api',
      apiFormat: 'anthropic' as const, authStrategy: 'auth_token' as const,
      defaultModels: { main: 'anthropic/claude-sonnet-5.5', haiku: 'anthropic/claude-sonnet-5.5', sonnet: 'anthropic/claude-sonnet-5.5', opus: 'anthropic/claude-opus-5.5' },
      modelContextWindows: { 'anthropic/claude-sonnet-5.5': 1000000, 'anthropic/claude-opus-5.5': 1000000 },
    }
  }

  async function createProvider() {
    const preset = await loadPreset()
    // Exercised through the same API boundary the desktop's save action uses.
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      presetId: preset.id,
      name: preset.name,
      baseUrl: preset.baseUrl,
      apiFormat: preset.apiFormat,
      authStrategy: preset.authStrategy,
      apiKey,
      models: preset.defaultModels,
      modelContextWindows: preset.modelContextWindows,
    })
    const result = await handleProvidersApi(req, url, segments)
    expect(result.status).toBe(201)
    const saved = await result.json()
    return { preset, provider: saved.provider as { id: string } }
  }

  test('activation configures the CLI for a direct Bearer connection, not the local proxy', async () => {
    const { provider } = await createProvider()
    const activate = makeRequest('POST', `/api/providers/${provider.id}/activate`)
    const activated = await handleProvidersApi(activate.req, activate.url, activate.segments)
    expect(activated.status).toBe(200)

    const env = (await readSettings()).env as Record<string, string>
    // The saved custom root excludes /v1/messages, which the CLI appends.
    expect(env.ANTHROPIC_BASE_URL).toBe('https://anthropic-fixture.example.test/api')
    expect(env.ANTHROPIC_BASE_URL).not.toContain('127.0.0.1')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(apiKey)
    // Left over from an inherited key, this would be read as an Anthropic credential.
    expect(env.ANTHROPIC_API_KEY).toBe('')
    expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toMatchObject({
      'anthropic/claude-sonnet-5.5': 1000000,
      'anthropic/claude-opus-5.5': 1000000,
    })
  })

  test('the connectivity probe reaches /api/v1/messages over Bearer and stops after one request', async () => {
    const preset = await loadPreset()
    const originalFetch = globalThis.fetch
    const calls: Array<{ url: string; headers: Headers; body: any }> = []
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      })
      return Response.json({
        id: 'msg-offline', type: 'message', role: 'assistant', model: preset.defaultModels.main,
        stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 3, output_tokens: 1 },
      })
    })
    try {
      const result = await new ProviderService().testProviderConfig({
        presetId: preset.id,
        baseUrl: preset.baseUrl,
        apiKey,
        modelId: preset.defaultModels.main,
        apiFormat: preset.apiFormat,
        authStrategy: preset.authStrategy,
      })
      expect(result.connectivity.success).toBe(true)
      expect(result.connectivity.modelUsed).toBe('anthropic/claude-sonnet-5.5')
      // An anthropic-format provider reaches the custom endpoint directly, so there is no
      // proxy step to validate and the probe must not fire a second request.
      expect(result.proxy).toBeUndefined()
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe('https://anthropic-fixture.example.test/api/v1/messages')
      expect(calls[0].headers.get('authorization')).toBe(`Bearer ${apiKey}`)
      expect(calls[0].headers.get('x-api-key')).toBeNull()
      expect(calls[0].headers.get('anthropic-version')).toBe('2023-06-01')
      expect(calls[0].body).toMatchObject({ model: 'anthropic/claude-sonnet-5.5', max_tokens: 16 })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

/**
 * OpenCode Go binds the wire format to the URL path and does no cross-protocol
 * translation, so one provider record has to reach three different endpoints
 * depending on the model. These tests pin that contract: which URL each model
 * family reaches, which credential header goes with it, and the client-identity
 * headers the gateway refuses to serve without.
 */
describe('OpenCode Go preset request contract', () => {
  beforeEach(setup)
  afterEach(teardown)

  const apiKey = 'sk-opencode-go-offline-fixture'
  const SESSION_ID = 'session-opencode-go-1'

  async function loadPreset() {
    const { PROVIDER_PRESETS } = await import('../config/providerPresets.js')
    const preset = PROVIDER_PRESETS.find(item => item.id === 'opencode-go')
    expect(preset).toBeDefined()
    return preset!
  }

  async function createProvider(overrides?: { presetId?: string; apiFormat?: string }) {
    const preset = await loadPreset()
    const { req, url, segments } = makeRequest('POST', '/api/providers', {
      presetId: overrides?.presetId ?? preset.id,
      name: preset.name,
      baseUrl: preset.baseUrl,
      apiFormat: overrides?.apiFormat ?? preset.apiFormat,
      apiKey,
      models: preset.defaultModels,
    })
    const result = await handleProvidersApi(req, url, segments)
    expect(result.status).toBe(201)
    const saved = await result.json()
    return { preset, provider: saved.provider as { id: string } }
  }

  type UpstreamCall = { url: string; headers: Headers; body: any }

  /**
   * Records every upstream call and answers with a payload matching the endpoint
   * that was reached, so a misrouted request surfaces as a transform failure
   * rather than being masked by a permissive stub.
   */
  function stubUpstream(calls: UpstreamCall[]) {
    const originalFetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, headers: new Headers(init?.headers), body })
      if (url.endsWith('/chat/completions')) {
        return Response.json({
          id: 'chatcmpl-offline', object: 'chat.completion', model: body?.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        })
      }
      if (url.endsWith('/responses')) {
        return Response.json({
          id: 'resp-offline', object: 'response', status: 'completed', model: body?.model,
          output: [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
        })
      }
      if (url.endsWith('/messages')) {
        return Response.json({
          id: 'msg-offline', type: 'message', role: 'assistant', model: body?.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 3, output_tokens: 1 },
        })
      }
      const geminiResponse = {
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      }
      if (url.endsWith(':generateContent')) return Response.json(geminiResponse)
      if (url.endsWith(':streamGenerateContent?alt=sse')) {
        return new Response(`data: ${JSON.stringify(geminiResponse)}\r\n\r\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return Response.json({ error: 'Wrong request endpoint' }, { status: 404 })
    })
    return () => { globalThis.fetch = originalFetch }
  }

  async function proxy(providerId: string, body: Record<string, unknown>, headers?: Record<string, string>) {
    const req = new Request(`http://localhost:3456/proxy/providers/${providerId}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': SESSION_ID, ...headers },
      body: JSON.stringify(body),
    })
    return handleProxyRequest(req, new URL(req.url))
  }

  test('routes each model family to the endpoint the gateway serves it on, with that endpoint credential', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const cases = [
        { model: 'glm-5.3', endpoint: '/zen/go/v1/chat/completions', credential: 'bearer' },
        { model: 'kimi-k3', endpoint: '/zen/go/v1/chat/completions', credential: 'bearer' },
        { model: 'minimax-m3', endpoint: '/zen/go/v1/messages', credential: 'x-api-key' },
        { model: 'qwen3.8-max', endpoint: '/zen/go/v1/messages', credential: 'x-api-key' },
        { model: 'union-alpha', endpoint: '/zen/go/v1/messages', credential: 'x-api-key' },
        { model: 'grok-4.6', endpoint: '/zen/go/v1/responses', credential: 'bearer' },
        { model: 'gpt-5.6-luna', endpoint: '/zen/go/v1/responses', credential: 'bearer' },
      ] as const

      for (const { model, endpoint, credential } of cases) {
        calls.length = 0
        const response = await proxy(provider.id, {
          model, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status, `${model} status`).toBe(200)
        // The response is transformed back into an Anthropic message for the CLI.
        expect(await response.json(), `${model} body`).toMatchObject({
          type: 'message', model, content: [{ type: 'text', text: 'ok' }],
        })
        expect(calls, `${model} calls`).toHaveLength(1)
        expect(new URL(calls[0].url).pathname, `${model} endpoint`).toBe(endpoint)
        expect(calls[0].body.model, `${model} upstream model`).toBe(model)

        const headers = calls[0].headers
        if (credential === 'x-api-key') {
          expect(headers.get('x-api-key'), `${model} x-api-key`).toBe(apiKey)
          // The Messages path parses only x-api-key; a Bearer there is ignored.
          expect(headers.get('authorization'), `${model} must not send Bearer`).toBeNull()
        } else {
          expect(headers.get('authorization'), `${model} bearer`).toBe(`Bearer ${apiKey}`)
          expect(headers.get('x-api-key'), `${model} must not send x-api-key`).toBeNull()
        }
      }
    } finally {
      restore()
    }
  })

  test('preserves the scoped request identity in gateway headers without trusting unrelated metadata', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    try {
      for (const [session, user, expected] of [
        [first, first, first], [second, second, second], [first, first, first],
        [first, second, SESSION_ID], ['unverified', 'unverified', SESSION_ID],
      ] as const) {
        calls.length = 0
        const response = await proxy(provider.id, {
          model: 'glm-5.3', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
          metadata: { session_id: session, user_id: JSON.stringify({ session_id: user }) },
        })
        expect(response.status).toBe(200)
        expect(calls[0].headers.get('x-opencode-session')).toBe(expected)
      }
    } finally {
      restore()
    }
  })

  test('sends the per-conversation session id and own client id on every path', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      for (const model of ['glm-5.3', 'minimax-m3', 'grok-4.6', 'gemini-4-argon-contributor']) {
        calls.length = 0
        const response = await proxy(provider.id, {
          model, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status, `${model} status`).toBe(200)
        // Without this the gateway answers 400 MissingSessionID on every path.
        expect(calls[0].headers.get('x-opencode-session'), `${model} session`).toBe(SESSION_ID)
        // Identify as this client, never as a generic HTTP library or the CLI we fork.
        expect(calls[0].headers.get('user-agent'), `${model} ua`).toMatch(/^agentmates\//)
        expect(calls[0].headers.get('user-agent'), `${model} ua`).not.toContain('claude-cli/')
      }
    } finally {
      restore()
    }
  })

  // The gateway rejects Gemini on every OpenAI and Anthropic path with
  // `ModelProtocolUnsupported`; it serves it only over Google generateContent,
  // which lives outside /zen/go/v1.
  test('serves Gemini over Google generateContent with the Gemini credential header', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      // The id as the CLI sends it for a 1M-context slot.
      const response = await proxy(provider.id, {
        model: 'gemini-4-argon-contributor[1m]', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        type: 'message', model: 'gemini-4-argon-contributor', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
      })
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe('https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon-contributor:generateContent')
      expect(calls[0].headers.get('x-goog-api-key')).toBe(apiKey)
      expect(calls[0].headers.get('authorization')).toBeNull()
      expect(calls[0].headers.get('x-opencode-session')).toBe(SESSION_ID)
      expect(calls[0].headers.get('user-agent')).toMatch(/^agentmates\//)
      expect(calls[0].body).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        generationConfig: { maxOutputTokens: 32 },
      })
    } finally {
      restore()
    }
  })

  test('streams Gemini and follows a response split across requests', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const originalFetch = globalThis.fetch
    const frames = [
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'CONTINUATION', continuationToken: 'token-1' }] },
      { candidates: [{ content: { role: 'model', parts: [{ text: ' there' }] }, finishReason: 'STOP' }] },
    ]
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
      return new Response(`data: ${JSON.stringify(frames[calls.length - 1])}\r\n\r\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    try {
      const response = await proxy(provider.id, {
        model: 'gemini-4-argon-contributor', max_tokens: 32, stream: true,
        thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' },
        messages: [{ role: 'user', content: 'hello' }],
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain('"text":"Hello"')
      expect(text).toContain('"text":" there"')
      expect(text).toContain('"stop_reason":"end_turn"')
      expect(text).toContain('event: message_stop')

      expect(calls).toHaveLength(2)
      expect(calls[0].url).toBe('https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon-contributor:streamGenerateContent?alt=sse')
      expect(calls[0].body.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'high' })
      // The continuation is the same request plus the token, on the same session.
      expect(calls[1].url).toBe(calls[0].url)
      expect(calls[1].body).toEqual({ ...calls[0].body, continuationToken: 'token-1' })
      expect(calls[1].headers.get('x-opencode-session')).toBe(SESSION_ID)
      expect(calls[1].headers.get('x-goog-api-key')).toBe(apiKey)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('reports every Gemini failure to the CLI as an error, never as a reply', async () => {
    const { provider } = await createProvider()
    const originalFetch = globalThis.fetch
    const sse = (chunk: unknown) => new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const cases: Array<{
      name: string
      stream: boolean
      upstream: Array<() => Response>
      status: number
      message: string
    }> = [
      {
        name: 'quota exhausted',
        stream: false,
        upstream: [() => Response.json({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 })],
        // The upstream status reaches the CLI so its rate-limit retry applies.
        status: 429,
        message: 'Upstream returned HTTP 429: {"error":{"code":429,"message":"Resource exhausted"',
      },
      {
        name: 'connection failure',
        stream: true,
        upstream: [() => { throw new TypeError('fetch failed') }],
        status: 502,
        message: 'fetch failed',
      },
      {
        name: 'stream without a body',
        stream: true,
        upstream: [() => new Response(null, { status: 200 })],
        status: 502,
        message: 'Upstream returned no body for stream',
      },
      {
        name: 'malformed function call with no output',
        stream: false,
        upstream: [() => Response.json({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] })],
        status: 502,
        message: 'Gemini stopped with MALFORMED_FUNCTION_CALL',
      },
      {
        name: 'refused continuation',
        stream: true,
        upstream: [
          () => sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'Partial' }] }, finishReason: 'CONTINUATION', continuationToken: 'token-1' }] }),
          () => Response.json({ error: { code: 500, message: 'backend unavailable', status: 'INTERNAL' } }, { status: 500 }),
        ],
        // Headers were already sent; the failure arrives as the stream's error event.
        status: 200,
        message: 'Gemini continuation returned HTTP 500: backend unavailable',
      },
    ]
    try {
      for (const { name, stream, upstream, status, message } of cases) {
        let call = 0
        globalThis.fetch = offlineFetch(async () => upstream[call++]!())
        const response = await proxy(provider.id, {
          model: 'gemini-4-argon-contributor', max_tokens: 32, stream, messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status, name).toBe(status)
        const text = await response.text()
        const reported = response.headers.get('content-type')?.includes('json') ? JSON.parse(text).error.message : text
        expect(reported, name).toContain(message)
        expect(text, name).not.toContain('message_stop')
        expect(call, name).toBe(upstream.length)
      }
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('reports a Gemini policy block as a refusal rather than an error the CLI would retry', async () => {
    const { provider } = await createProvider()
    const originalFetch = globalThis.fetch
    try {
      for (const stream of [false, true]) {
        let calls = 0
        globalThis.fetch = offlineFetch(async () => {
          calls++
          const body = { candidates: [{ finishReason: 'SAFETY' }] }
          return stream
            ? new Response(`data: ${JSON.stringify(body)}\r\n\r\n`, { headers: { 'Content-Type': 'text/event-stream' } })
            : Response.json(body)
        })
        const response = await proxy(provider.id, {
          model: 'gemini-4-argon-contributor', max_tokens: 32, stream, messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status, `stream=${stream}`).toBe(200)
        expect(await response.text(), `stream=${stream}`).toContain('"stop_reason":"refusal"')
        expect(calls, `stream=${stream}`).toBe(1)
      }
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('omits the session header rather than sending an empty one without a conversation', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const req = new Request(`http://localhost:3456/proxy/providers/${provider.id}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect((await handleProxyRequest(req, new URL(req.url))).status).toBe(200)
      expect(calls[0].headers.get('x-opencode-session')).toBeNull()
    } finally {
      restore()
    }
  })

  test('does not run the nested-media compatibility rewrite on a per-model Messages route', async () => {
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const response = await proxy(provider.id, {
        model: 'minimax-m3',
        max_tokens: 32,
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: [
              { type: 'text', text: 'screenshot' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ],
          }],
        }],
      })
      expect(response.status).toBe(200)
      // A native Messages endpoint accepts nested media, so lifting it out would
      // be an unrequested rewrite of the caller's request.
      expect(calls[0].body.messages[0].content[0]).toMatchObject({
        type: 'tool_result',
        content: [
          { type: 'text', text: 'screenshot' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      })
    } finally {
      restore()
    }
  })

  test('keeps forwarding an anthropic-format provider without per-model rules as before', async () => {
    const { provider } = await createProvider({ presetId: 'custom', apiFormat: 'anthropic' })
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      // No per-model override and nesting supported: the CLI talks to the
      // upstream directly, so the proxy is not the right entry point.
      const response = await proxy(provider.id, {
        model: 'glm-5.3', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
      })
      expect(response.status).toBe(400)
      expect(calls).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test('does not leak the gateway client headers onto an unrelated provider', async () => {
    const { provider } = await createProvider({ presetId: 'custom', apiFormat: 'openai_chat' })
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const response = await proxy(provider.id, {
        model: 'glm-5.3', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
      })
      expect(response.status).toBe(200)
      expect(calls[0].url).toBe('https://opencode.ai/zen/go/v1/chat/completions')
      expect(calls[0].headers.get('x-opencode-session')).toBeNull()
      expect(calls[0].headers.get('user-agent') ?? '').not.toMatch(/^agentmates\//)
    } finally {
      restore()
    }
  })

  test('the connectivity probe resolves the per-model protocol and sends the session header', async () => {
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const service = new ProviderService()
      for (const [model, endpoint, authHeader] of [
        ['glm-5.3', '/chat/completions', 'authorization'],
        ['kimi-k3', '/chat/completions', 'authorization'],
        ['minimax-m3', '/messages', 'x-api-key'],
        ['grok-4.6', '/responses', 'authorization'],
        ['gemini-4-argon-contributor', '/inference/go/google/v1beta/models/gemini-4-argon-contributor:generateContent', 'x-goog-api-key'],
      ] as const) {
        calls.length = 0
        const result = await service.testProviderConfig({
          baseUrl: 'https://opencode.ai/zen/go/v1',
          apiKey,
          modelId: model,
          apiFormat: 'openai_chat',
          presetId: 'opencode-go',
        })
        expect(result.connectivity.success, `${model} connectivity`).toBe(true)
        expect(result.proxy?.success, `${model} pipeline`).toBe(true)
        expect(calls).toHaveLength(2)
        expect(calls.every(call => call.url.endsWith(endpoint)), `${model} endpoints`).toBe(true)
        expect(calls.every(call => call.headers.get('x-opencode-session')), `${model} session`).toBe(true)
        expect(calls[0].headers.get('x-opencode-session')).toBe(calls[1].headers.get('x-opencode-session'))
        for (const { headers, body } of calls) {
          expect(headers.get(authHeader)).toBe(authHeader === 'authorization' ? `Bearer ${apiKey}` : apiKey)
          expect(body.thinking).toBeUndefined()
          expect(body.output_config).toBeUndefined()
          expect(body.reasoning_effort).toBeUndefined()
        }
        const budgets = calls.map(({ body }) => {
          if (endpoint.endsWith(':generateContent')) return body.generationConfig.maxOutputTokens
          return endpoint === '/responses' ? body.max_output_tokens : body.max_tokens
        })
        expect(budgets, `${model} budgets`).toEqual([16, 64])
      }
    } finally {
      restore()
    }
  })

  test('a record apiFormat that contradicts the preset cannot disable per-model routing', async () => {
    // cc-switch imports default the record to anthropic, and the edit form lets it
    // be changed by hand. Either way the preset owns the decision, because one
    // recorded value cannot express a per-model split — and a record that won would
    // send every model down one endpoint with no session header.
    const { provider } = await createProvider({ presetId: 'opencode-go', apiFormat: 'anthropic' })
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      for (const [model, endpoint] of [
        ['glm-5.3', '/zen/go/v1/chat/completions'],
        ['minimax-m3', '/zen/go/v1/messages'],
      ] as const) {
        calls.length = 0
        const response = await proxy(provider.id, {
          model, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
        })
        expect(response.status, `${model} status`).toBe(200)
        expect(new URL(calls[0].url).pathname, `${model} endpoint`).toBe(endpoint)
        expect(calls[0].headers.get('x-opencode-session'), `${model} session`).toBe(SESSION_ID)
      }
    } finally {
      restore()
    }
  })

  test('preset client headers win over headers the caller passed in', async () => {
    // The anthropic path forwards the caller's custom headers, so a client that
    // sends its own user agent or session id would otherwise out-rank the values
    // the gateway requires.
    const { provider } = await createProvider()
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const response = await proxy(
        provider.id,
        { model: 'minimax-m3', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] },
        { 'user-agent': 'some-third-party-sdk/1.0', 'x-opencode-session': 'caller-supplied-bogus' },
      )
      expect(response.status).toBe(200)
      expect(calls[0].headers.get('user-agent')).toMatch(/^agentmates\//)
      expect(calls[0].headers.get('x-opencode-session')).toBe(SESSION_ID)
    } finally {
      restore()
    }
  })

  test('resolves the probe format from the preset even when the payload contradicts it', async () => {
    const calls: UpstreamCall[] = []
    const restore = stubUpstream(calls)
    try {
      const result = await new ProviderService().testProviderConfig({
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey,
        modelId: 'glm-5.3',
        apiFormat: 'anthropic',
        presetId: 'opencode-go',
      })
      expect(result.connectivity.success).toBe(true)
      expect(result.proxy?.success).toBe(true)
      expect(calls.every(call => call.url.endsWith('/chat/completions'))).toBe(true)
      expect(calls.every(call => call.headers.get('x-opencode-session'))).toBe(true)
    } finally {
      restore()
    }
  })

})
