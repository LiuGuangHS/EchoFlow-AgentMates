import { expect, test } from 'bun:test'
import { ApiClient, type FetchAdapter } from './client'
import { openPhone, phoneId, projectDirectory } from './localRuntime'
import { loadRuntimeDirectory, modelInput, savePhoneModel, type LocalModel, type Provider } from './runtimeCatalog'

const launch = { instanceId: 'native-id', credential: 'launch-secret', port: 41911, workDir: '/private/project' }
const form: LocalModel = {
  apiFormat: 'openai_chat', baseUrl: 'https://api.example.org/v1/', apiKey: 'fake-key', model: 'my-model',
}
const saved: Provider = { ...modelInput(form), id: 'saved', hasApiKey: true }
const host = { id: phoneId, url: 'http://127.0.0.1:41911', name: '此手机', auth: 'lan' as const }

test('the workspace can start before providers are configured or readable', async () => {
  const paths: string[] = []
  const fetch: FetchAdapter = async (url, init) => {
    const path = new URL(url).pathname
    paths.push(init.method + ' ' + path)
    expect(init.headers.Authorization).toBe('Bearer ' + launch.credential)
    return Response.json(path === '/api/status' ? { status: 'ok', instanceId: launch.instanceId }
      : { error: 'unavailable' }, { status: path === '/api/status' ? 200 : 503 })
  }
  const phone = await openPhone({
    available: true, async start() { return launch }, async stop() { throw new Error('unexpected stop') },
  }, (device, key, localInstanceId) => new ApiClient(device, key, { localInstanceId, fetch }))
  expect(phone.host).toEqual(host)
  expect(paths).toEqual(['GET /api/status'])
})

test('a mismatched launch is stopped before reading providers or sessions', async () => {
  const stopped: string[] = []
  await expect(openPhone({
    available: true, async start() { return launch }, async stop(id) { stopped.push(id) },
  }, (device, key, localInstanceId) => new ApiClient(device, key, {
    localInstanceId, fetch: async () => Response.json({ status: 'ok', instanceId: 'previous' }),
  }))).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
  expect(stopped).toEqual([launch.instanceId])
})

test('a legacy receipt without a credential fails locally and cleans up by instance ID', async () => {
  const stopped: string[] = []
  const requests: string[] = []
  await expect(openPhone({
    available: true, async start() { return { ...launch, credential: '' } }, async stop(id) { stopped.push(id) },
  }, (device, key, localInstanceId) => new ApiClient(device, key, {
    localInstanceId, fetch: async url => { requests.push(url); return Response.json({}) },
  }))).rejects.toMatchObject({ code: 'INVALID_LOCAL_RUNTIME' })
  expect(requests).toEqual([])
  expect(stopped).toEqual([launch.instanceId])
})

test('a failed verification only releases the exclusive launch through its cleanup ID', async () => {
  const stopped: string[] = []
  const receipt = { ...launch, startupCleanupId: 'exclusive-launch' }
  await expect(openPhone({
    available: true, async start() { return receipt }, async stop(id) { stopped.push(id) },
  }, (device, key, localInstanceId) => new ApiClient(device, key, {
    localInstanceId, fetch: async () => Response.json({ status: 'ok', instanceId: 'previous' }),
  }))).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
  expect(stopped).toEqual([receipt.startupCleanupId])
})

test('a failed verification of a reused or concurrently shared phone cannot stop its other user', async () => {
  const stopped: string[] = []
  const runtime = {
    available: true,
    async start() { return { ...launch, startupCleanupId: false as const } },
    async stop(id: string) { stopped.push(id) },
  }
  const verify = (instanceId: string) => openPhone(runtime, (device, key, localInstanceId) =>
    new ApiClient(device, key, {
      localInstanceId, fetch: async () => Response.json({ status: 'ok', instanceId }),
    }))
  const [phone] = await Promise.all([
    verify(launch.instanceId),
    expect(verify('previous')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' }),
  ])
  await expect(verify('previous')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
  expect(stopped).toEqual([])
  expect(phone).toEqual({ ...launch, host })
})

test('configure and switch a real custom model using the provider and model APIs only', async () => {
  const paths: string[] = []
  let selection: unknown
  const client = new ApiClient(host, launch.credential, {
    fetch: async (url, init) => {
      const path = new URL(url).pathname
      paths.push(init.method + ' ' + path)
      if (path === '/api/providers' && init.method === 'POST') {
        expect(JSON.parse(String(init.body))).toMatchObject({ apiFormat: 'openai_chat', models: { main: form.model } })
        return Response.json({ provider: saved })
      }
      if (path === '/api/models/current') selection = JSON.parse(String(init.body))
      if (path === '/api/providers') return Response.json({ providers: [saved], activeId: paths.includes('POST /api/providers/saved/activate') ? saved.id : null })
      if (path === '/api/providers/presets') return Response.json({ presets: [] })
      return Response.json({})
    },
  })
  await savePhoneModel(client, form)
  expect(selection).toEqual({ modelId: form.model, expectedProviderId: saved.id })
  expect(paths).toEqual(['POST /api/providers', 'GET /api/providers', 'POST /api/providers/saved/activate', 'PUT /api/models/current'])
  const models = await loadRuntimeDirectory(client, new AbortController().signal)
  expect(models.sources.map(item => item.id)).toEqual(['saved'])
  expect(paths.some(path => path.includes('auth-status'))).toBe(false)
  await expect(savePhoneModel(new ApiClient({ ...host, id: 'paired' }, 'remote'), form)).rejects.toThrow('切换')
})

test('a saved key is never silently reused for a different endpoint or protocol', () => {
  expect(modelInput({ ...form, apiKey: '' }, saved).apiKey).toBe('')
  expect(() => modelInput({ ...form, apiKey: '', baseUrl: 'https://other.example.org' }, saved)).toThrow('密钥')
  expect(() => modelInput({ ...form, apiKey: '', apiFormat: 'anthropic' }, saved)).toThrow('密钥')
  for (const baseUrl of ['http://other.example.org', 'https://a:b@example.org', 'https://example.org/?secret=bad'])
    expect(() => modelInput({ ...form, baseUrl })).toThrow('HTTPS')
})

test('editing the main model preserves a named preset and independent model mappings', () => {
  const existing = {
    ...saved, name: 'My service', presetId: 'example',
    models: { ...saved.models, haiku: 'fast', fable: 'other' },
  }
  const input = modelInput({ ...form, model: 'new', apiKey: '' }, existing)
  expect(input).toMatchObject({
    presetId: 'example', name: 'My service',
    models: { main: 'new', haiku: 'fast', fable: 'other', sonnet: 'new', opus: 'new' },
  })
  expect(input).not.toHaveProperty('authStrategy')
})

test('named projects stay directly inside the private project root', () => {
  expect(projectDirectory(launch.workDir, '')).toBe(launch.workDir)
  expect(projectDirectory(launch.workDir, '  ')).toBe(launch.workDir)
  expect(projectDirectory(launch.workDir, ' 笔记 ')).toBe('/private/project/笔记')
  expect(projectDirectory(launch.workDir, '周末 计划')).toBe('/private/project/周末 计划')
  expect(projectDirectory(launch.workDir, 'x'.repeat(64))).toBe('/private/project/' + 'x'.repeat(64))
  for (const name of ['..', '.claude', ' .hidden', 'a/b', 'a\\b', 'nul\0', 'a'.repeat(65)])
    expect(() => projectDirectory(launch.workDir, name)).toThrow()
})
