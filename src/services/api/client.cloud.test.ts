import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { GoogleAuth, PassThroughClient } from 'google-auth-library'
import {
  createSandboxedTestEnvironment,
  createServerTestSandbox,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import * as auth from '../../utils/auth.js'
import { runWithAgentProviderRoute } from '../../utils/model/providerEnvScope.js'
import { getAnthropicClient } from './client.js'

class Foundry {
  constructor(readonly options: { apiKey?: string, azureADTokenProvider?: () => Promise<string> }) {}
}
class Vertex {
  constructor(readonly options: { googleAuth: GoogleAuth }) {}
}
class Credential {}
class Bedrock {}

const token = mock(async () => 'fixture-identity')
const provider = mock((_credential: Credential, _scope: string) => token)
function installCloudFixtures() {
  // Replacing a loaded Bun mock updates existing exports only. Recreate the
  // namespace so a missing or newly marked export is visible on the next load.
  for (const name of ['@anthropic-ai/bedrock-sdk', '@anthropic-ai/foundry-sdk', '@anthropic-ai/vertex-sdk', '@azure/identity']) {
    delete require.cache[name]
  }
  mock.module('@anthropic-ai/bedrock-sdk', () => ({ AnthropicBedrock: Bedrock }))
  mock.module('@anthropic-ai/foundry-sdk', () => ({ AnthropicFoundry: Foundry }))
  mock.module('@anthropic-ai/vertex-sdk', () => ({ AnthropicVertex: Vertex }))
  mock.module('@azure/identity', () => ({ DefaultAzureCredential: Credential, getBearerTokenProvider: provider }))
}

let sandbox: string
const original = { ...process.env }
beforeEach(async () => {
  sandbox = await createServerTestSandbox()
  const env = createSandboxedTestEnvironment(sandbox, {
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    ANTHROPIC_FOUNDRY_RESOURCE: 'fixture',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  provider.mockClear()
  token.mockClear()
  installCloudFixtures()
})
afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, original)
  removeTestSandbox(sandbox, 'cloud-client')
})

async function foundryClient() {
  const client = await getAnthropicClient({ maxRetries: 2 })
  if (!(client instanceof Foundry)) throw new Error('Expected the Foundry client')
  expect(client.options).toMatchObject({ maxRetries: 2, fetch: expect.any(Function) })
  expect(client.options.apiKey).toBe(process.env.ANTHROPIC_FOUNDRY_API_KEY)
  return client.options.azureADTokenProvider
}

test('Foundry uses the selected key or proxy without requesting an Azure credential', async () => {
  const identity = mock(() => { throw new Error('Unexpected Azure identity load') })
  mock.module('@azure/identity', identity)
  process.env.ANTHROPIC_FOUNDRY_API_KEY = 'fixture-key'
  expect(await foundryClient()).toBeUndefined()
  delete process.env.ANTHROPIC_FOUNDRY_API_KEY
  process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH = '1'
  const proxy = await foundryClient()
  expect(await proxy?.()).toBe('')
  expect(provider).not.toHaveBeenCalled()
  expect(identity).not.toHaveBeenCalled()
})

test('Vertex refreshes standard auth once and pins the fallback project before later changes', async () => {
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  process.env.CLAUDE_CODE_USE_VERTEX = '1'
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'fallback-project'
  using network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected metadata request'))
  using refresh = spyOn(auth, 'refreshGcpCredentialsIfNeeded').mockResolvedValue(false)
  const client = await getAnthropicClient({ maxRetries: 0 })
  if (!(client instanceof Vertex)) throw new Error('Expected the Vertex client')
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(client.options.googleAuth.cachedCredential).toBeNull()
  process.env.GCLOUD_PROJECT = 'later-project'
  expect(await client.options.googleAuth.getProjectId()).toBe('fallback-project')
  refresh.mockRejectedValueOnce(new Error('Fixture refresh failed'))
  await expect(getAnthropicClient({ maxRetries: 0 })).rejects.toThrow('Fixture refresh failed')
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(network).not.toHaveBeenCalled()
})

test('Foundry defers Azure tokens and a later Vertex proxy uses only its own project', async () => {
  using refresh = spyOn(auth, 'refreshGcpCredentialsIfNeeded').mockResolvedValue(false)
  const azure = await foundryClient()
  expect(provider.mock.calls).toEqual([[expect.any(Credential), 'https://cognitiveservices.azure.com/.default']])
  expect(token).not.toHaveBeenCalled()
  expect(await azure?.()).toBe('fixture-identity')
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  process.env.CLAUDE_CODE_USE_VERTEX = '1'
  process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH = '1'
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'fixture-project'
  const client = await getAnthropicClient({ maxRetries: 0 })
  if (!(client instanceof Vertex)) throw new Error('Expected the Vertex client')
  const { googleAuth } = client.options
  expect(googleAuth).toBeInstanceOf(GoogleAuth)
  expect(await googleAuth.getClient()).toBeInstanceOf(PassThroughClient)
  expect(await googleAuth.getProjectId()).toBe('fixture-project')
  expect(client.options).not.toHaveProperty('azureADTokenProvider')
  expect(refresh).not.toHaveBeenCalled()
  expect(provider).toHaveBeenCalledTimes(1)
  expect(token).toHaveBeenCalledTimes(1)
})

test.each([
  { selector: 'BEDROCK', sdk: '@anthropic-ai/bedrock-sdk', broken: { AnthropicBedrock: () => null } },
  { selector: 'VERTEX', sdk: '@anthropic-ai/vertex-sdk', broken: { AnthropicVertex: undefined } },
  { selector: 'FOUNDRY', sdk: '@anthropic-ai/foundry-sdk', broken: { __stubMissing: true, AnthropicFoundry: Foundry } },
  { selector: 'FOUNDRY', sdk: '@azure/identity', broken: { DefaultAzureCredential: null, getBearerTokenProvider: provider } },
  { selector: 'FOUNDRY', sdk: '@azure/identity', broken: { DefaultAzureCredential: Credential, getBearerTokenProvider: false } },
])('an unavailable $sdk stops before authentication ($selector)', async ({ selector, sdk, broken }) => {
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  process.env[`CLAUDE_CODE_USE_${selector}`] = '1'
  delete require.cache[sdk]
  mock.module(sdk, () => broken)
  using oauth = spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  using helper = spyOn(auth, 'getApiKeyFromApiKeyHelper').mockResolvedValue(null)
  using gcp = spyOn(auth, 'refreshGcpCredentialsIfNeeded').mockResolvedValue(false)
  using aws = spyOn(auth, 'refreshAndGetAwsCredentials').mockResolvedValue(null)
  using fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  await expect(getAnthropicClient({ maxRetries: 0 })).rejects.toThrow('Unavailable cloud dependency: ' + sdk)
  for (const operation of [oauth, helper, gcp, aws, fetch, provider, token]) {
    expect(operation).not.toHaveBeenCalled()
  }
  installCloudFixtures()
  await getAnthropicClient({ maxRetries: 0 })
  expect(oauth).toHaveBeenCalledTimes(1)
})

test('a broken optional module cannot leak its loader error or block a routed Agent', async () => {
  const failure = new Error('private fixture value')
  mock.module('@anthropic-ai/foundry-sdk', () => ({
    AnthropicFoundry: new Proxy(Foundry, {
      get(_target, property) {
        if (property === 'prototype') throw failure
        return Reflect.get(Foundry, property)
      },
    }),
  }))
  using oauth = spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  const route = {
    providerId: 'routed', providerName: 'Isolated', model: 'other',
    env: { ANTHROPIC_API_KEY: 'test-only', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
  }
  const client = await runWithAgentProviderRoute(route, () =>
    getAnthropicClient({ maxRetries: 0, model: route.model }),
  )
  expect(client.apiKey).toBe('test-only')
  await expect(getAnthropicClient({ maxRetries: 0 })).rejects.toThrow(
    /^Unavailable cloud dependency: @anthropic-ai\/foundry-sdk$/,
  )
  expect(oauth).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
})

test('Vertex proxy without a project never invokes native discovery', async () => {
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  process.env.CLAUDE_CODE_USE_VERTEX = '1'
  process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH = '1'
  using refresh = spyOn(auth, 'refreshGcpCredentialsIfNeeded').mockResolvedValue(false)
  const vertex = await getAnthropicClient({ maxRetries: 0 })
  if (!(vertex instanceof Vertex)) throw new Error('Expected Vertex')
  const { googleAuth } = vertex.options
  process.env.GCLOUD_PROJECT = 'later-project'
  await expect(googleAuth.getProjectId()).rejects.toThrow('ANTHROPIC_VERTEX_PROJECT_ID')
  const reported = await new Promise<Error | null | undefined>(resolve => {
    googleAuth.getProjectId(error => resolve(error))
  })
  expect(reported?.message).toContain('ANTHROPIC_VERTEX_PROJECT_ID')
  expect(refresh).not.toHaveBeenCalled()
})

test('Vertex rejects a non-constructible proxy dependency before checking credentials', async () => {
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  process.env.CLAUDE_CODE_USE_VERTEX = '1'
  process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH = '1'
  const actual = { GoogleAuth, PassThroughClient }
  using oauth = spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  try {
    mock.module('google-auth-library', () => ({ GoogleAuth: actual.GoogleAuth, PassThroughClient: () => null }))
    await expect(getAnthropicClient({ maxRetries: 0 })).rejects.toThrow(/^Unavailable cloud dependency: google-auth-library$/)
    expect(oauth).not.toHaveBeenCalled()
  } finally {
    mock.module('google-auth-library', () => actual)
  }
})
