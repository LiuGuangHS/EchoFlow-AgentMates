import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { offlineFetch } from '../../__tests__/helpers/offlineFetch.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { deviceTokenName, echoFlowAccountService, type EchoFlowAccount } from '../echoflowApiService.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from '../echoFlowConfigRoot.js'
import { MainStationContentClient, MainStationContentError, resolveMainStationSkKey } from './contentClient.js'

let dir: string
let prevDir: string | undefined
let prevHome: string | undefined
let prevFetch: typeof fetch

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ms-content-'))
  prevDir = process.env.CLAUDE_CONFIG_DIR
  prevHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.HOME = path.join(dir, 'home')
  prevFetch = globalThis.fetch
})

afterEach(async () => {
  mock.restore()
  globalThis.fetch = prevFetch
  if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = prevDir
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await fs.rm(dir, { recursive: true, force: true })
})

function mainAccount() {
  const account: EchoFlowAccount = {
    userId: 'alice',
    endpoint: 'main',
    live: true,
    tokens: [
      { id: 'other', name: 'personal', hasKey: true, keyPreview: 'held' },
      { id: 'app', name: deviceTokenName(), hasKey: true, keyPreview: 'held' },
      { id: 'masked', name: 'masked', hasKey: false, keyPreview: '***' },
      { id: 'empty', name: 'empty', hasKey: true, keyPreview: 'held', unlimitedQuota: false, remainQuota: 0 },
    ],
  }
  const read = spyOn(echoFlowAccountService, 'getAccount').mockResolvedValue(account)
  const select = spyOn(echoFlowAccountService, 'selectAccountToken').mockImplementation(async (endpoint, id, userId) => {
    if (endpoint !== 'main' || userId !== account.userId) throw new Error('unexpected account')
    return { key: 'sk-' + id, id, name: id }
  })
  const create = spyOn(echoFlowAccountService, 'createAccountToken').mockRejectedValue(new Error('unexpected creation'))
  const prepare = spyOn(echoFlowAccountService, 'getOrPrepareDeviceToken').mockRejectedValue(new Error('unexpected preparation'))
  return { account, read, select, create, prepare }
}

describe('read-only main-station access', () => {
  test('lazily pins the explicit key once and stops a request on a change of login', async () => {
    const { read, select, account } = mainAccount()
    const login = new AbortController()
    spyOn(echoFlowAccountService, 'accountSignal').mockReturnValue(login.signal)
    const client = MainStationContentClient.forRequest('other')
    const request = mock(async () => Response.json({ data: {} }))
    globalThis.fetch = offlineFetch(request)
    expect(read).not.toHaveBeenCalled()
    expect(await client.getBearerKey()).toBe('sk-other')
    await client.getJson('/api/desktop-content/one')
    account.userId = 'bob'
    login.abort()
    await expect(client.postJson('/api/desktop-content/two')).rejects.toMatchObject({ code: 'auth_required' })
    expect(await client.getBearerKey()).toBeNull()
    expect(select).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(1)
  })

  test('honors explicit keys, prefers this installation and supports old main accounts', async () => {
    const { account, select, read, prepare, create } = mainAccount()
    expect(await resolveMainStationSkKey()).toBe('sk-app')
    expect(select).toHaveBeenCalledWith('main', 'app', 'alice')
    expect(await resolveMainStationSkKey(echoFlowAccountService, 'other')).toBe('sk-other')
    for (const id of ['masked', 'empty', 'missing', '']) {
      expect(await resolveMainStationSkKey(echoFlowAccountService, id)).toBeNull()
    }
    expect(select).toHaveBeenCalledTimes(2)
    account.tokens![1]!.name = 'echoflow-code'
    expect(await resolveMainStationSkKey()).toBe('sk-app')
    account.tokens = account.tokens!.slice(0, 1)
    expect(await resolveMainStationSkKey()).toBe('sk-other')
    account.tokens = []
    expect(await resolveMainStationSkKey()).toBeNull()
    expect(read.mock.calls.every(([endpoint]) => endpoint === 'main')).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  test('rejects a different station, dead login and unlisted receipts without borrowing a key', async () => {
    const { account, select, prepare, create } = mainAccount()
    account.endpoint = 'dedicated'
    expect(await resolveMainStationSkKey()).toBeNull()
    account.endpoint = 'main'
    account.live = false
    expect(await resolveMainStationSkKey()).toBeNull()
    account.live = true
    const name = deviceTokenName()
    account.tokens = [{ name, id: 'created:' + name, hasKey: true, keyPreview: 'held' }]
    expect(await resolveMainStationSkKey()).toBeNull()
    expect(select).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
})

describe('MainStationContentClient', () => {
  test('sends sk- bearer, caches by ETag on 304, and falls back to stale on 5xx', async () => {
    const seen: { auth: string | null; inm: string | null }[] = []
    let mode: 'ok' | '304' | '503' = 'ok'
    globalThis.fetch = offlineFetch(mock(async (_input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      seen.push({ auth: h.get('authorization'), inm: h.get('if-none-match') })
      if (mode === '304') return new Response(null, { status: 304, headers: { ETag: 'W/"abc"' } })
      if (mode === '503') return new Response('oops', { status: 503 })
      return Response.json({ success: true, data: { items: [1, 2] } }, { headers: { ETag: 'W/"abc"' } })
    }))

    const client = new MainStationContentClient(async () => 'sk-held')
    const first = await client.getJson('/api/desktop-content/test')
    expect(first).toMatchObject({ data: { items: [1, 2] }, stale: false, fromCache: false })
    expect(seen[0]).toEqual({ auth: 'Bearer sk-held', inm: null })

    mode = '304'
    const second = await client.getJson('/api/desktop-content/test', { refresh: true })
    expect(second.fromCache).toBe(true)
    expect(second.stale).toBe(false)
    expect(seen[1]?.inm).toBe('W/"abc"')

    mode = '503'
    const third = await client.getJson('/api/desktop-content/test', { refresh: true })
    expect(third).toMatchObject({ stale: true, data: { items: [1, 2] } })
  })

  test.each(['getJson', 'postJson'] as const)('%s reports missing main-site access without sending a request', async method => {
    const spy = mock(async () => Response.json({}))
    globalThis.fetch = offlineFetch(spy)
    const client = new MainStationContentClient(async () => null)
    await expect(client[method]('/api/desktop-content/x')).rejects.toMatchObject({
      code: 'auth_required',
      status: 401,
      detail: 'Go to Settings → Model Configuration → EchoFlow SiHub Main, sign in, and enable or link a Main API Key. EchoFlow SiHub Dedicated uses separate authorization.',
    })
    expect(spy).not.toHaveBeenCalled()
  })

  test('checks ownership before a memory hit and isolates ETags and disk fallback across owners', async () => {
    const { account } = mainAccount()
    const path = '/api/desktop-content/shared'
    const client = new MainStationContentClient()
    const validators: (string | null)[] = []
    globalThis.fetch = offlineFetch(async (_url, init) => {
      validators.push(new Headers(init?.headers).get('if-none-match'))
      return Response.json({ data: { owner: account.userId } }, { headers: { ETag: 'v1' } })
    })
    expect((await client.getJson(path)).data).toEqual({ owner: 'alice' })
    account.userId = 'bob'
    expect((await client.getJson(path)).data).toEqual({ owner: 'bob' })
    expect(validators).toEqual([null, null])
    globalThis.fetch = offlineFetch(async () => { throw new Error('offline') })
    account.userId = 'chris'
    await expect(new MainStationContentClient().getJson(path)).rejects.toMatchObject({ code: 'upstream_unavailable' })
    account.userId = 'alice'
    account.live = false
    await expect(client.getJson(path)).rejects.toMatchObject({ code: 'auth_required' })
  })

  test('does not borrow memory or disk cache after the key rotates or disappears', async () => {
    const path = '/api/desktop-content/key-change'
    let key: string | null = 'sk-first'
    const client = new MainStationContentClient(async () => key)
    globalThis.fetch = offlineFetch(async () => Response.json({ data: { private: true } }))
    await client.getJson(path)
    key = null
    await expect(client.getJson(path)).rejects.toMatchObject({ code: 'auth_required' })
    key = 'sk-second'
    globalThis.fetch = offlineFetch(async () => new Response(null, { status: 503 }))
    await expect(client.getJson(path)).rejects.toMatchObject({ status: 503 })
    await expect(new MainStationContentClient(async () => key).getJson(path)).rejects.toMatchObject({ status: 503 })
  })

  test.each([401, 403])('invalidates cached data on %i even during forced refresh', async status => {
    const path = '/api/desktop-content/revoked'
    const client = new MainStationContentClient(async () => 'sk-revoked')
    globalThis.fetch = offlineFetch(async () => Response.json({ data: { private: true } }))
    await client.getJson(path)
    globalThis.fetch = offlineFetch(async () => new Response(null, { status }))
    await expect(client.getJson(path, { refresh: true })).rejects.toMatchObject({ code: 'auth_required', status })
    globalThis.fetch = offlineFetch(async () => new Response(null, { status: 503 }))
    await expect(client.getJson(path)).rejects.toMatchObject({ status: 503 })
    await expect(new MainStationContentClient(async () => 'sk-revoked').getJson(path)).rejects.toMatchObject({ status: 503 })
  })

  test.each(['getJson', 'postJson'] as const)('%s rejects an auth_required envelope instead of serving stale content', async method => {
    const client = new MainStationContentClient(async () => 'sk-expired')
    globalThis.fetch = offlineFetch(async () => Response.json({ data: { private: true } }))
    await client.getJson('/api/desktop-content/item')
    globalThis.fetch = offlineFetch(async () => Response.json({ success: false, error: 'auth_required' }))
    await expect(client[method]('/api/desktop-content/item', { refresh: true })).rejects.toMatchObject({ code: 'auth_required' })
  })

  test.each(['getJson', 'postJson'] as const)('%s discards a late response from the previous login', async method => {
    mainAccount()
    const owner = new AbortController()
    spyOn(echoFlowAccountService, 'accountSignal').mockReturnValue(owner.signal)
    globalThis.fetch = offlineFetch(async () => {
      owner.abort()
      return Response.json({ data: { private: true } })
    })
    await expect(new MainStationContentClient()[method]('/api/desktop-content/late')).rejects.toMatchObject({ code: 'auth_required' })
  })

  test.each(['getJson', 'postJson'] as const)('%s keeps the Main bearer off other origins', async method => {
    const getKey = mock(async () => 'sk-held')
    const send = mock(async () => Response.json({ data: {} }))
    globalThis.fetch = offlineFetch(send)
    const client = new MainStationContentClient(getKey)
    await expect(client[method]('https://other.invalid/catalog')).rejects.toMatchObject({ code: 'invalid_response' })
    expect(getKey).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  test('persists parallel catalogs separately without storing the identity or key in the cache index', async () => {
    mainAccount()
    globalThis.fetch = offlineFetch(async url => Response.json({ data: { path: new URL(String(url)).pathname } }))
    const paths = ['/api/desktop-content/home-scenes', '/api/desktop-content/playbooks']
    await Promise.all(paths.map(p => MainStationContentClient.forRequest().getJson(p)))
    const file = path.join(getEchoFlowInternalDir(getEchoFlowConfigDir()), 'cache', 'main-station-content.json')
    const raw = await fs.readFile(file, 'utf8')
    expect(raw).not.toContain('sk-app')
    expect(raw).not.toContain('alice')
    globalThis.fetch = offlineFetch(async () => new Response(null, { status: 503 }))
    for (const p of paths) {
      const result = await new MainStationContentClient().getJson(p)
      expect(result).toMatchObject({ stale: true, data: { path: p } })
    }
  })

  test('a denied download prevents a concurrent stale read from repopulating the market cache', async () => {
    mainAccount()
    const catalog = '/api/desktop-content/concurrent'
    const delayed = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(async url => {
      if (String(url).endsWith('/download')) return new Response(null, { status: 403 })
      started.resolve()
      return delayed.promise
    })
    const pending = MainStationContentClient.forRequest().getJson(catalog)
    await started.promise
    await expect(MainStationContentClient.forRequest().postJson('/download')).rejects.toMatchObject({ code: 'auth_required' })
    delayed.resolve(Response.json({ data: { stale: true } }))
    await expect(pending).rejects.toMatchObject({ code: 'auth_required' })
    globalThis.fetch = offlineFetch(async () => new Response(null, { status: 503 }))
    await expect(MainStationContentClient.forRequest().getJson(catalog)).rejects.toMatchObject({ status: 503 })
  })

  test('unsigned downloads omit Authorization header and enforce byte limits', async () => {
    let auth: string | null = 'init'
    globalThis.fetch = offlineFetch(mock(async (_i: string | URL | Request, init?: RequestInit) => {
      auth = new Headers(init?.headers).get('authorization')
      return new Response('0123456789')
    }))
    const client = new MainStationContentClient(async () => 'sk-secret')
    const res = await client.downloadUnsigned('https://cdn.example.com/pkg.tar.gz', 100)
    expect(auth).toBeNull()
    expect(res.bytes.toString()).toBe('0123456789')
    await expect(client.downloadUnsigned('https://cdn.example.com/pkg.tar.gz', 4)).rejects.toBeInstanceOf(MainStationContentError)
  })

  test('handles disk cache body persisted as parsed object across instances', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ success: true, data: { hello: 'world' } })))
    const c1 = new MainStationContentClient(async () => 'sk-k')
    await c1.getJson('/api/desktop-content/cache-check')
    globalThis.fetch = offlineFetch(mock(async () => { throw new Error('offline') }))
    const c2 = new MainStationContentClient(async () => 'sk-k')
    const res = await c2.getJson('/api/desktop-content/cache-check')
    expect(res.stale).toBe(true)
    expect(res.data).toEqual({ hello: 'world' })
  })
})
