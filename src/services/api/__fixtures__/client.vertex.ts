import { mock, spyOn } from 'bun:test'
import { GoogleAuth, PassThroughClient } from 'google-auth-library'
import assert from 'node:assert/strict'
import { offlineFetch } from '../../../server/__tests__/helpers/offlineFetch.js'

const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
const auth = await import('../../../utils/auth.js')
const refresh = spyOn(auth, 'refreshGcpCredentialsIfNeeded').mockResolvedValue(false)
const vertex = mock(function (options: { googleAuth: GoogleAuth; region: string }) {
  return { options }
})
mock.module('@anthropic-ai/vertex-sdk', () => ({ AnthropicVertex: vertex }))
const { getAnthropicClient } = await import('../client.js')

async function createVertex() {
  const before = vertex.mock.calls.length
  await getAnthropicClient({ model: 'claude-sonnet-4-6', maxRetries: 0 })
  assert.equal(vertex.mock.calls.length, before + 1)
  const call = vertex.mock.calls[before]
  assert.ok(call)
  const [{ googleAuth, region }] = call
  assert.equal(region, 'us-central1')
  assert.ok(googleAuth instanceof GoogleAuth)
  return googleAuth
}

const scenario = process.argv[2]
if (scenario === 'proxy') {
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'fixture-project'
  process.env.GCLOUD_PROJECT = 'other-project'
  const googleAuth = await createVertex()
  const client = await googleAuth.getClient()
  assert.ok(client instanceof PassThroughClient)
  assert.deepEqual(Array.from((await googleAuth.getRequestHeaders()).keys()), [])
  assert.equal(await googleAuth.getAccessToken(), undefined)
  assert.equal(await googleAuth.getProjectId(), 'fixture-project')

  const { transporter } = client
  const url = new URL('https://vertex.invalid/fixture')
  transporter.defaults.fetchImplementation = offlineFetch(async (input, init) => {
    assert.equal(String(input), url.href)
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    return Response.json({ ok: true })
  })
  const response: Promise<Response> = transporter.fetch(url, { method: 'GET' })
  assert.equal((await response).status, 200)
  const reply = await transporter.fetch<{ ok: boolean }>({ url, responseType: 'json' })
  const ok: boolean = reply.data.ok
  assert.equal(ok, true)
  assert.equal('preconnect' in transporter.fetch, false)
  const proxyResponse: Response = await googleAuth.fetch(url, { method: 'GET' })
  assert.equal(proxyResponse.status, 200)
  const result = await googleAuth.request<{ ok: boolean }>({ url, responseType: 'json' })
  assert.equal(result.data.ok, true)
  assert.equal(refresh.mock.calls.length, 0)
} else if (scenario === 'missing project') {
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  const googleAuth = await createVertex()
  assert.ok((await googleAuth.getClient()) instanceof PassThroughClient)
  assert.deepEqual(Array.from((await googleAuth.getRequestHeaders()).keys()), [])
  // A later environment change traps native discovery before it can reach gcloud or metadata.
  process.env.GCLOUD_PROJECT = 'later-project'
  await assert.rejects(googleAuth.getProjectId(), /ANTHROPIC_VERTEX_PROJECT_ID/)
  const error = await new Promise<Error | null | undefined>(resolve => {
    googleAuth.getProjectId(err => resolve(err))
  })
  assert.match(error?.message ?? '', /ANTHROPIC_VERTEX_PROJECT_ID/)
  const configured = await createVertex()
  assert.equal(await configured.getProjectId(), 'later-project')
  assert.equal(refresh.mock.calls.length, 0)
} else {
  assert.equal(scenario, 'standard auth')
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'fallback-project'
  const withKeyFile = await createVertex()
  assert.equal(withKeyFile.cachedCredential, null)
  process.env.GOOGLE_CLOUD_PROJECT = 'cloud-project'
  assert.equal(await withKeyFile.getProjectId(), 'cloud-project')
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  const withProject = await createVertex()
  assert.equal(await withProject.getProjectId(), 'cloud-project')
  delete process.env.GOOGLE_CLOUD_PROJECT
  const fallback = await createVertex()
  process.env.GCLOUD_PROJECT = 'later-project'
  assert.equal(await fallback.getProjectId(), 'fallback-project')
  assert.equal(refresh.mock.calls.length, 3)
  refresh.mockRejectedValueOnce(new Error('fixture refresh failed'))
  await assert.rejects(createVertex(), /fixture refresh failed/)
  assert.equal(refresh.mock.calls.length, 4)
  assert.equal(vertex.mock.calls.length, 3)
}
assert.equal(network.mock.calls.length, 0)
