import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { GoogleAuth, PassThroughClient } from 'google-auth-library'
import {
  createSandboxedTestEnvironment,
  createServerTestSandbox,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import * as auth from '../../utils/auth.js'
import { getAnthropicClient } from './client.js'

class Foundry {
  constructor(readonly options: { azureADTokenProvider?: () => Promise<string> }) {}
}
class Vertex {
  constructor(readonly options: { googleAuth: GoogleAuth }) {}
}
class Credential {}

const token = mock(async () => 'fixture-identity')
const provider = mock((_credential: Credential, _scope: string) => token)
mock.module('@anthropic-ai/foundry-sdk', () => ({ AnthropicFoundry: Foundry }))
mock.module('@anthropic-ai/vertex-sdk', () => ({ AnthropicVertex: Vertex }))
mock.module('@azure/identity', () => ({ DefaultAzureCredential: Credential, getBearerTokenProvider: provider }))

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
  return client.options.azureADTokenProvider
}

test('Foundry uses the selected key or proxy without requesting an Azure credential', async () => {
  process.env.ANTHROPIC_FOUNDRY_API_KEY = 'fixture-key'
  expect(await foundryClient()).toBeUndefined()
  delete process.env.ANTHROPIC_FOUNDRY_API_KEY
  process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH = '1'
  const proxy = await foundryClient()
  expect(await proxy?.()).toBe('')
  expect(provider).not.toHaveBeenCalled()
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
