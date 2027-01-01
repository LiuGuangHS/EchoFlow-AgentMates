import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  deviceTokenChoice, deviceTokenName, EchoFlowApiService, hasUsableAccountKey, isMaskedApplicationToken,
} from './echoflowApiService.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { diagnosticsService } from './diagnosticsService.js'

let temporaryConfigDir: string
let previousConfigDir: string | undefined
let originalFetch: typeof fetch

beforeEach(async () => {
  temporaryConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echoflow-api-service-test-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = temporaryConfigDir
  originalFetch = globalThis.fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await fs.rm(temporaryConfigDir, { recursive: true, force: true })
})

function stubSite(quota = 1_000_000) {
  const calls: { url: string; headers: Headers }[] = []
  globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init?.headers) })
    if (url.endsWith('/api/user/self')) {
      const headers = new Headers(init?.headers)
      const id = headers.has('authorization') ? headers.get('new-api-user') : 851842
      return Response.json({
        success: true,
        data: { id, username: 'zhijun2003', quota, group: 'default' },
      })
    }
    return Response.json({ success: true, data: { items: [] } })
  }))
  return calls
}

async function readAccountFile(): Promise<string> {
  return await fs.readFile(
    path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json'),
    'utf-8',
  )
}

describe('EchoFlowApiService credentials', () => {
  test.each([
    new Response('<html>Access denied</html>', { status: 403 }),
    Response.json({ success: false, message: 'token service temporarily unavailable' }),
  ])('preserves a live session on an ambiguous gateway refusal %#', async response => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    globalThis.fetch = offlineFetch(mock(async () => response))
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'service_unavailable' })
    expect((await service.getAccount())?.live).toBe(true)
  })

  test('retains the live credential during throttling', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    globalThis.fetch = offlineFetch(mock(async () => new Response('', { status: 429 })))
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'service_unavailable', status: 429 })
    expect((await service.getAccount())?.live).toBe(true)
  })

  test.each([
    { schemaVersion: 4, userId: 'legacy-looking', managementToken: 'fixture' },
    { schemaVersion: 3, accounts: { main: { userId: '7', credential: 'future', managementToken: 'fixture' }, dedicated: null } },
    { schemaVersion: 3, accounts: { main: { userId: '7', credential: 'session', tokens: {} }, dedicated: null } },
    { accounts: { future: {} } },
  ])('refuses to overwrite unrecognized account data %#', async (fixture) => {
    const accountPath = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    await fs.mkdir(path.dirname(accountPath))
    const original = JSON.stringify(fixture)
    await fs.writeFile(accountPath, original)
    await expect(new EchoFlowApiService().disconnectAccount()).rejects.toThrow()
    expect(await readAccountFile()).toBe(original)
  })

  test('preserves a corrupt account file when disconnecting', async () => {
    const accountPath = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    await fs.mkdir(path.dirname(accountPath))
    await fs.writeFile(accountPath, '{')
    await expect(new EchoFlowApiService().disconnectAccount()).rejects.toThrow()
    expect(await readAccountFile()).toBe('{')
  })

  test('retains version two extension fields during migration and rebinding', async () => {
    const accountPath = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    await fs.mkdir(path.dirname(accountPath))
    const main = { userId: '851842', managementToken: 'old', extra: 1, tokens: [{ id: '9', name: 'test', note: 2 }] }
    const old = { schemaVersion: 2, extra: 3, accounts: { main, dedicated: null, extra: 4 } }
    await fs.writeFile(accountPath, JSON.stringify(old))
    globalThis.fetch = offlineFetch(mock(async (input) => Response.json({ success: true, data: String(input).endsWith('/self') ? {} : [{ id: 9, name: 'test' }] })))
    const service = new EchoFlowApiService()
    await service.bindAccount('851842', 'new')
    expect(JSON.parse(await readAccountFile())).toMatchObject({ schemaVersion: 3, extra: 3, accounts: { extra: 4, main: { extra: 1, tokens: [{ note: 2 }] } } })
    const backup = (await fs.readdir(path.dirname(accountPath))).find(file => file.includes('.bak-before-migration-'))!
    expect(await fs.readFile(path.join(path.dirname(accountPath), backup), 'utf8')).toBe(JSON.stringify(old))
  })

  test('retains a created key across an account lookup outage without replaying create', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    let posts = 0
    globalThis.fetch = offlineFetch(mock(async (_url, init) => {
      if (init?.method !== 'POST') return new Response('', { status: 503 })
      posts++
      return Response.json({ success: true, data: { id: 9, key: 'sk-once' } })
    }))
    const account = await service.createAccountToken()
    expect(account.refreshedAt).toBeUndefined()
    expect(posts).toBe(1)
    await expect(new EchoFlowApiService().selectAccountToken('main', '9')).resolves.toMatchObject({ key: 'sk-once' })
  })

  test.each([true, false])('durably saves the one-time key before the post-create list (gateway ID %s)', async hasId => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const reading = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    globalThis.fetch = offlineFetch(async (_url, init) => {
      if (init?.method === 'POST') {
        return Response.json({ success: true, data: hasId ? { id: 9, key: 'sk-issued-once' } : 'sk-issued-once' })
      }
      reading.resolve()
      return reply.promise
    })
    const pending = service.createAccountToken('main', 'test-app')
    await reading.promise
    try {
      const restored = new EchoFlowApiService()
      const id = hasId ? '9' : 'created:test-app'
      expect(JSON.parse(await readAccountFile()).accounts.main.tokens).toMatchObject([
        { id, key: 'sk-issued-once', awaitingListing: true },
      ])
      if (hasId) {
        expect(await restored.selectAccountToken('main', id)).toMatchObject({ key: 'sk-issued-once' })
      } else {
        await expect(restored.selectAccountToken('main', id)).rejects.toMatchObject({ code: 'token_invalid' })
      }
      expect(JSON.stringify(await restored.getAccount('main'))).not.toContain('sk-issued-once')
    } finally {
      reply.resolve(Response.json({ success: true, data: [{ id: 9, name: 'test-app', key: 'sk-****once' }] }))
      await pending
    }
    expect(await service.selectAccountToken('main', '9')).toMatchObject({ key: 'sk-issued-once' })
    expect((await service.getAccount('main'))?.tokens).toHaveLength(1)
  })

  test('requires sign-in after a structured 403 even if the reason must be redacted', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ message: 'invalid session: fixture' }, { status: 403 })))
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'token_invalid', detail: undefined })
    expect((await service.getAccount())?.live).toBe(false)
  })

  test('a failed group lookup reports its reason before any create is sent', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', { kind: 'bearer', userId: '7', accessToken: 'fixture' })
    const methods: string[] = []
    globalThis.fetch = offlineFetch(mock(async (_url, init) => {
      methods.push(init?.method ?? 'GET')
      return Response.json({ message: 'groups temporarily unavailable' }, { status: 503 })
    }))
    await expect(service.createAccountToken('dedicated')).rejects.toMatchObject({ code: 'service_unavailable', detail: 'groups temporarily unavailable' })
    expect(methods).toEqual(['GET'])
  })

  test.each(['{', 'null', '[]', '"accepted"'])('reports an uncertain create for an unusable successful reply %s', async body => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const requests = mock(async () => new Response(body, { status: 200 }))
    globalThis.fetch = offlineFetch(requests)
    await expect(service.createAccountToken()).rejects.toMatchObject({
      code: 'service_unavailable', detail: expect.stringContaining('check the gateway token list'),
    })
    expect(requests).toHaveBeenCalledTimes(1)
  })

  test('reports an uncertain create when the gateway loses its reply', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const lostReply = mock(async () => { throw new Error('connection closed') })
    globalThis.fetch = offlineFetch(lostReply)
    await expect(service.createAccountToken()).rejects.toMatchObject({
      code: 'service_unavailable', detail: expect.stringContaining('check the gateway token list'),
    })
    expect(lostReply).toHaveBeenCalledTimes(1)
    expect((await service.getAccount())?.live).toBe(true)
  })

  test('never writes a create response across an account change by another service', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const started = Promise.withResolvers<void>()
    const creation = Promise.withResolvers<Response>()
    globalThis.fetch = offlineFetch(mock(async (input, init) => {
      if (init?.method === 'POST') { started.resolve(); return creation.promise }
      return Response.json({ success: true, data: String(input).endsWith('/self')
        ? { id: new Headers(init?.headers).get('new-api-user') } : [] })
    }))
    const result = service.createAccountToken()
    await started.promise
    await new EchoFlowApiService().setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new' })
    creation.resolve(Response.json({ success: true, data: 'sk-old-key' }))
    await expect(result).rejects.toThrow()
    expect((await service.getAccount())?.userId).toBe('8')
    expect(await readAccountFile()).not.toContain('sk-old-key')
  })
  test('lists tokens with the session cookie and the New-Api-User header', async () => {
    const calls = stubSite()
    const service = new EchoFlowApiService()

    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })
    await service.listTokensWithCredential('main')

    const tokenCall = calls.at(-1)
    expect(tokenCall?.url).toBe('https://api.echoflowai.cc/api/token/?page=1&page_size=100')
    expect(tokenCall?.headers.get('cookie')).toBe('session=live')
    expect(tokenCall?.headers.get('new-api-user')).toBe('851842')
  })

  test('persists only the session metadata, never the site cookie', async () => {
    stubSite()
    const service = new EchoFlowApiService()

    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    const raw = await readAccountFile()
    expect(raw).toContain('"credential": "session"')
    expect(raw).not.toContain('session=live')
  })

  test('marks a session account live only while its credential is held in memory', async () => {
    stubSite()
    const service = new EchoFlowApiService()

    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })
    expect((await service.getAccount('main'))?.live).toBe(true)

    service.clearCredential('main')
    const account = await service.getAccount('main')
    expect(account?.live).toBe(false)
    expect(account?.userId).toBe('851842')
  })

  test('refresh and disconnect refuse a mismatched user before touching credentials or contacting the station', async () => {
    const calls = stubSite()
    const service = new EchoFlowApiService()
    await service.bindAccount('2', 'fixture-new')
    const login = service.accountCredentialSignal('main')
    const before = await readAccountFile()
    calls.length = 0
    await expect(service.refreshAccount('main', '1')).rejects.toMatchObject({ code: 'grant_changed', status: 409 })
    await expect(service.disconnectAccount('main', '1')).rejects.toMatchObject({ code: 'grant_changed', status: 409 })
    expect(calls).toHaveLength(0)
    expect(login.aborted).toBe(false)
    expect(await readAccountFile()).toBe(before)
  })

  test.each(['write', 'rename'])('an in-flight scoped disconnect stops if a new login starts during %s', async phase => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.bindAccount('1', 'fixture-first')
    const before = await readAccountFile()
    const controller = new AbortController()
    let login: Promise<unknown> | undefined
    const interrupt = () => {
      if (login) return
      login = service.setCredential('main', { kind: 'token', userId: '2', managementToken: 'fixture-second' }, controller.signal)
        .catch(() => {})
      controller.abort()
    }
    const writeFile = fs.writeFile
    const renameFile = fs.rename
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (phase === 'write' && String(args[0]).includes('echoflow-account.json.tmp.')) interrupt()
    })
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await renameFile(from, to)
      if (phase === 'rename' && String(to).endsWith('echoflow-account.json')) interrupt()
    })
    try {
      await expect(service.disconnectAccount('main', '1')).rejects.toMatchObject({ code: 'grant_changed', status: 409 })
      await login
      expect(await readAccountFile()).toBe(before)
      expect(await service.getAccount()).toMatchObject({ userId: '1', live: true })
    } finally {
      write.mockRestore()
      rename.mockRestore()
      await login
    }
  })

  test('does not restore a credential whose verification finishes after sign-out', async () => {
    const verification = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async () => {
      started.resolve()
      return verification.promise
    }))
    const service = new EchoFlowApiService()
    const restoring = service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    await started.promise
    await service.disconnectAccount('main')
    verification.resolve(Response.json({ success: true, data: { id: 851842, username: 'fixture' } }))

    await expect(restoring).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toBeNull()
    await expect(new EchoFlowApiService().getAccount('main')).resolves.toBeNull()
  })

  test('does not restore account metadata from a refresh finishing after sign-out', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const verification = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/user/self')) {
        started.resolve()
        return verification.promise
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
    const refreshing = service.refreshAccount('main')
    await started.promise
    await service.disconnectAccount('main')
    verification.resolve(Response.json({ success: true, data: { id: 851842, username: 'fixture' } }))

    await expect(refreshing).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toBeNull()
    await expect(new EchoFlowApiService().getAccount('main')).resolves.toBeNull()
  })

  test('does not replace a newer login with a late restored user', async () => {
    const verification = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (_input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get('cookie') === 'session=old-fixture') {
        started.resolve()
        return verification.promise
      }
      return Response.json({ success: true, data: { id: 8, username: 'new-fixture' } })
    }))
    const service = new EchoFlowApiService()
    const restoring = service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=old-fixture' })
    await started.promise
    await service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new-fixture' })
    verification.resolve(Response.json({ success: true, data: { id: 851842, username: 'old-fixture' } }))

    await expect(restoring).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
    expect(await readAccountFile()).not.toContain('old-fixture')
  })

  test.each(['refreshAccount', 'createAccountToken'] as const)('does not let %s reuse an old credential during a new login', async (operation) => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=old-fixture' })
    const verification = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    const requests = mock(async (_input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get('cookie') === 'session=new-fixture') {
        started.resolve()
        return verification.promise
      }
      return Response.json({ success: false, message: 'invalid session' }, { status: 401 })
    })
    globalThis.fetch = offlineFetch(requests)
    const signingIn = service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new-fixture' })
    try {
      await started.promise
      await expect(service[operation]('main')).rejects.toMatchObject({ code: 'token_invalid' })
      expect(requests).toHaveBeenCalledTimes(1)
    } finally {
      verification.resolve(Response.json({ success: true, data: { id: 8 } }))
      await signingIn.catch(() => {})
    }
    await expect(signingIn).resolves.toMatchObject({ userId: '8', live: true })
    await expect(service.getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
  })

  test('keeps a newer login live when an old refresh is rejected', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=old-fixture' })
    const verification = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (_input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get('cookie') === 'session=old-fixture') {
        started.resolve()
        return verification.promise
      }
      return Response.json({ success: true, data: { id: 8, username: 'new-fixture' } })
    }))
    const refreshing = service.refreshAccount('main')
    await started.promise
    await service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new-fixture' })
    verification.resolve(Response.json({ success: false, message: 'invalid session' }, { status: 401 }))

    await expect(refreshing).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
    await expect(new EchoFlowApiService().getAccount('main')).resolves.toMatchObject({ userId: '8', live: false })
  })

  test('does not commit an old refresh whose token list finishes after a newer login', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=old-fixture' })
    const listing = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/api/token/')) {
        expect(new Headers(init?.headers).get('cookie')).toBe('session=old-fixture')
        started.resolve()
        return listing.promise
      }
      const id = new Headers(init?.headers).get('cookie') === 'session=old-fixture' ? 851842 : 8
      return Response.json({ success: true, data: { id } })
    }))
    const refreshing = service.refreshAccount('main')
    await started.promise
    await service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new-fixture' })
    listing.resolve(Response.json({ success: true, data: { items: [{ id: 11, name: 'old-token', key: 'sk-old-fixture' }] } }))

    await expect(refreshing).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
    expect(await readAccountFile()).not.toContain('sk-old-fixture')
  })

  test.each(['profile', 'currency', 'list'] as const)('cancelling a login aborts the pending %s request and prevents publication', async phase => {
    const service = new EchoFlowApiService()
    const login = new AbortController()
    const pending = Promise.withResolvers<AbortSignal | null | undefined>()
    const release = Promise.withResolvers<void>()
    const requests: string[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      const { pathname } = new URL(String(input))
      const step = pathname === '/api/status' ? 'currency' : pathname === '/api/token/' ? 'list' : 'profile'
      requests.push(step)
      if (step === phase) {
        pending.resolve(init?.signal)
        await release.promise
      }
      return Response.json({ success: true, data: { id: '7', items: [] } })
    })
    const saving = service.setCredential('main', { kind: 'token', userId: '7', managementToken: 'fixture' }, login.signal)
    const signal = await pending.promise
    login.abort()
    release.resolve()
    await expect(saving).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal?.aborted).toBe(true)
    expect(requests.at(-1)).toBe(phase)
    expect(service.accountVersion('main').pending).toBe(false)
    expect(await service.getAccount()).toBeNull()
  })

  test.each(['write', 'rename'] as const)('cancelling a switch during account %s preserves the old session and key', async step => {
    const service = new EchoFlowApiService()
    const old = { kind: 'session', userId: '1', cookie: 'session=first' } as const
    const login = new AbortController()
    globalThis.fetch = offlineFetch(async (input, init) => {
      const id = new Headers(init?.headers).get('new-api-user')
      if (String(input).includes('/api/token/')) {
        return Response.json({ success: true, data: [{ id: '9', name: 'desk', key: 'sk-old-fixture' }] })
      }
      return Response.json({ success: true, data: { id } })
    })
    await service.setCredential('main', old)
    await service.refreshAccount()
    const before = await readAccountFile()
    const writeFile = fs.writeFile
    const renameFile = fs.rename
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (step === 'write' && String(args[0]).includes('echoflow-account.json.tmp.')) login.abort()
    })
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await renameFile(from, to)
      if (step === 'rename' && String(to).endsWith('echoflow-account.json')) login.abort()
    })
    try {
      await expect(service.setCredential('main', { kind: 'session', userId: '2', cookie: 'session=second' }, login.signal))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(service.liveSessionCredential()).toEqual(old)
      expect((await service.selectAccountToken('main', '9', old.userId)).key).toBe('sk-old-fixture')
      expect(await readAccountFile()).toBe(before)
      if (step === 'write') expect(rename).not.toHaveBeenCalled()
    } finally {
      rename.mockRestore()
      write.mockRestore()
    }
  })

  test.each(['clear', 'disconnect'] as const)('invalidates a pending disk commit on %s before renaming it', async (action) => {
    stubSite()
    const service = new EchoFlowApiService()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const accountPath = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    const writeFile = fs.writeFile
    let gated = false
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (!gated && String(args[0]).startsWith(`${accountPath}.tmp.`)) {
        gated = true
        started.resolve()
        await release.promise
      }
    })
    const rename = spyOn(fs, 'rename')
    const restoring = service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    let disconnecting: Promise<void> | undefined
    try {
      await started.promise
      if (action === 'clear') service.clearCredential('main')
      else disconnecting = service.disconnectAccount('main')
      release.resolve()

      await expect(restoring).rejects.toMatchObject({ code: 'token_invalid' })
      await disconnecting
      // A stale identity must never be renamed into the account file, even
      // temporarily; disconnect may only commit its own null account.
      expect(rename.mock.calls.filter(([, target]) => target === accountPath)).toHaveLength(action === 'clear' ? 0 : 1)
      await expect(service.getAccount('main')).resolves.toBeNull()
      expect((await fs.readdir(path.join(temporaryConfigDir, 'echoflow-code'))).some(name => name.includes('.tmp.'))).toBe(false)
    } finally {
      release.resolve()
      await Promise.allSettled([restoring, disconnecting])
      write.mockRestore()
      rename.mockRestore()
    }
  })

  test('does not publish a credential on disk failure and allows the next commit', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    const accountPath = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    const renameFile = fs.rename
    let failed = false
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failed && to === accountPath) {
        failed = true
        throw new Error('fixture disk failure')
      }
      await renameFile(from, to)
    })
    try {
      await expect(service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' }))
        .rejects.toThrow('fixture disk failure')
      await expect(service.listTokensWithCredential('main')).rejects.toMatchObject({ code: 'token_invalid' })
      await expect(service.getAccount('main')).resolves.toBeNull()

      await expect(service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=retry-fixture' }))
        .resolves.toMatchObject({ userId: '851842', live: true })
    } finally {
      rename.mockRestore()
    }
  })

  test('retains both endpoints when their account writes overlap', async () => {
    const mainVerification = Promise.withResolvers<Response>()
    const dedicatedVerification = Promise.withResolvers<Response>()
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => String(input).includes('expapi.')
      ? dedicatedVerification.promise
      : mainVerification.promise))
    const service = new EchoFlowApiService()
    const main = service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    const dedicated = service.setCredential('dedicated', { kind: 'bearer', userId: '7', accessToken: 'bearer-fixture' })
    mainVerification.resolve(Response.json({ success: true, data: { id: 851842 } }))
    dedicatedVerification.resolve(Response.json({ data: { id: 7 } }))
    await Promise.all([main, dedicated])

    await expect(service.getAccounts()).resolves.toMatchObject({
      main: { userId: '851842', live: true },
      dedicated: { userId: '7', live: true },
    })
    await expect(new EchoFlowApiService().getAccounts()).resolves.toMatchObject({
      main: { userId: '851842', live: false },
      dedicated: { userId: '7', live: false },
    })
    const raw = await readAccountFile()
    expect(raw).not.toContain('session=fixture')
    expect(raw).not.toContain('bearer-fixture')
  })

  test('does not bind a management-token account whose list finishes after sign-out', async () => {
    const listing = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7 } })
      started.resolve()
      return listing.promise
    }))
    const service = new EchoFlowApiService()
    const binding = service.bindAccount('7', 'management-fixture')
    await started.promise
    await service.disconnectAccount('main')
    listing.resolve(Response.json({ success: true, data: { items: [] } }))

    await expect(binding).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(new EchoFlowApiService().getAccount('main')).resolves.toBeNull()
    expect(await readAccountFile()).not.toContain('management-fixture')
  })

  test('uses the bound management token instead of the previous live session', async () => {
    const calls = stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=fixture' })
    await service.bindAccount(' 8 ', ' management-fixture ')
    await service.refreshAccount('main')

    expect(calls.at(-1)?.headers.get('authorization')).toBe('management-fixture')
    expect(calls.at(-1)?.headers.get('cookie')).toBeNull()
    await expect(new EchoFlowApiService().getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
  })

  test('does not attach a late created key to a newer login', async () => {
    stubSite()
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=old-fixture' })
    const creation = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    globalThis.fetch = offlineFetch(mock(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        started.resolve()
        return creation.promise
      }
      return Response.json({ success: true, data: { id: 8 } })
    }))
    const creating = service.createAccountToken('main')
    await started.promise
    await service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=new-fixture' })
    creation.resolve(Response.json({ success: true, data: 'sk-old-created-fixture' }))

    await expect(creating).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toMatchObject({ userId: '8', live: true })
    expect(await readAccountFile()).not.toContain('sk-old-created-fixture')
  })

  test('rejects a restored session whose cookie belongs to another user', async () => {
    stubSite()
    const service = new EchoFlowApiService()

    const error = await service
      .setCredential('main', { kind: 'session', userId: '999', cookie: 'session=other-user' })
      .catch((thrown: unknown) => thrown)

    expect(error).toMatchObject({ code: 'token_invalid' })
    await expect(service.getAccount('main')).resolves.toBeNull()
  })

  test('keeps the last known balance when the same site session is restored', async () => {
    stubSite(1_000_000)
    const first = new EchoFlowApiService()
    await first.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })
    await first.refreshAccount('main')

    // A restart holds no credential until the restore replays it; the record
    // it walks past still owns the balance the UI showed before the restart.
    await new EchoFlowApiService()
      .setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    await expect(new EchoFlowApiService().getAccount('main')).resolves.toMatchObject({ balance: 2 })
  })

  test('drops the saved balance when a different site user is restored', async () => {
    stubSite(1_000_000)
    const first = new EchoFlowApiService()
    await first.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })
    await first.refreshAccount('main')

    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 8, username: 'other', quota: 500_000, group: 'default' } })
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
    await new EchoFlowApiService()
      .setCredential('main', { kind: 'session', userId: '8', cookie: 'session=other-user' })

    const account = await new EchoFlowApiService().getAccount('main')
    expect(account?.balance).toBeUndefined()
  })

  test('rejects a session the gateway cannot attribute to an account', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { quota: 500_000, group: 'default', username: 'no-id' } })
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
    const service = new EchoFlowApiService()

    const error = await service
      .setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })
      .catch((thrown: unknown) => thrown)

    expect(error).toMatchObject({ code: 'token_invalid' })
  })

  test('accepts the site user id under either field name', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({
      success: true,
      data: { user_id: 851842, quota: 500_000, group: 'default', username: 'echo' },
    })))
    const service = new EchoFlowApiService()

    await expect(service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' }))
      .resolves.toMatchObject({ userId: '851842' })
  })

  test('sends the tenant headers the site console sends with a session credential', async () => {
    const calls = stubSite()
    const service = new EchoFlowApiService()

    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    const self = calls.find((call) => call.url.endsWith('/api/user/self'))
    expect(self?.headers.get('x-forwarded-host')).toBe('api.echoflowai.cc')
    expect(self?.headers.get('cache-control')).toBe('no-store')
  })

  test('replays the sign-in window fingerprint so the gateway recognises the session', async () => {
    const calls = stubSite()
    const service = new EchoFlowApiService()
    const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/134.0.0.0 Safari/537.36 EchoFlow Code/0.7.2'

    await service.setCredential('main', {
      kind: 'session',
      userId: '851842',
      cookie: 'session=live',
      browser: { userAgent, acceptLanguage: 'zh-CN' },
    })

    const self = calls.find((call) => call.url.endsWith('/api/user/self'))
    // Without these the gateway answers "Session network fingerprint changed".
    expect(self?.headers.get('user-agent')).toBe(userAgent)
    expect(self?.headers.get('accept-language')).toBe('zh-CN')
    expect(self?.headers.get('origin')).toBe('https://api.echoflowai.cc')
    expect(self?.headers.get('sec-fetch-site')).toBe('same-origin')
    // The cookie is still the credential; the browser identity rides along.
    expect(self?.headers.get('cookie')).toBe('session=live')
  })

  test('keeps the upstream rejection message instead of throwing it away', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json(
      { success: false, message: '无权进行此操作，未登录且未提供 access token' },
      { status: 401 },
    )))
    const service = new EchoFlowApiService()

    await expect(
      service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' }),
    ).rejects.toMatchObject({
      code: 'token_invalid',
      status: 401,
      detail: '无权进行此操作，未登录且未提供 access token',
    })
  })

  test('records typed gateway failure metadata without response content', async () => {
    const record = spyOn(diagnosticsService, 'recordEvent').mockImplementation(async input => ({
      ok: true,
      event: { ...input, id: 'fixture', timestamp: '2026-01-01T00:00:00Z', severity: input.severity ?? 'info' },
    }))
    let selfCalls = 0
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/user/self') && selfCalls++ === 0) {
        return Response.json({ success: true, data: { id: '851842', quota: 1_000_000 } })
      }
      return new Response('<html>PRIVATE_GATEWAY_BODY</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      })
    }))
    const service = new EchoFlowApiService()

    try {
      await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=private' })
      await expect(service.refreshAccount('main')).rejects.toMatchObject({
        code: 'service_unavailable',
        status: 502,
      })
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        type: 'echoflow_gateway_request_failed',
        severity: 'warn',
        details: expect.objectContaining({
          endpoint: 'main',
          credentialKind: 'session',
          method: 'GET',
          transport: 'direct',
          errorCode: 'service_unavailable',
          status: 502,
        }),
      }))
      expect(JSON.stringify(record.mock.calls)).not.toContain('PRIVATE_GATEWAY_BODY')
    } finally {
      record.mockRestore()
    }
  })

  test('creates a call token with the site defaults and lists it afterwards', async () => {
    const calls: { url: string; body: string | undefined }[] = []
    let created = false
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 851842, username: 'zhijun2003', quota: 1_000_000 } })
      }
      if (url.endsWith('/api/token/') && init?.method === 'POST') {
        created = true
        return Response.json({ success: true, message: '', data: 'sk-created' })
      }
      return Response.json({
        success: true,
        data: { items: created ? [{ id: 9, name: 'echoflow-code', key: 'sk-created', status: 'enabled' }] : [] },
      })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    const account = await service.createAccountToken('main', 'echoflow-code')

    const post = calls.find((call) => call.url.endsWith('/api/token/') && call.body)
    expect(post && JSON.parse(post.body!)).toEqual({
      name: 'echoflow-code',
      expired_time: -1,
      remain_quota: 0,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: '',
      // The gateway rejects a create with "At least one group must be
      // selected when smart routing is disabled"; the site console's own
      // default form answers with smart routing on.
      routing_priority: 'auto',
    })
    expect(account.tokens?.map((token) => token.name)).toEqual(['echoflow-code'])
  })

  test('surfaces the gateway refusal message instead of a bare invalid_response', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 851842, username: 'zhijun2003', quota: 1_000_000 } })
      }
      if (url.endsWith('/api/token/') && init?.method === 'POST') {
        return Response.json({
          success: false,
          message: 'At least one group must be selected when smart routing is disabled',
        })
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    await expect(service.createAccountToken('main', 'echoflow-code')).rejects.toMatchObject({
      code: 'invalid_response',
      detail: 'At least one group must be selected when smart routing is disabled',
    })
  })

  test('rejects a session credential for the dedicated gateway', async () => {
    stubSite()
    const service = new EchoFlowApiService()

    await expect(
      service.setCredential('dedicated', { kind: 'session', userId: '851842', cookie: 'session=live' }),
    ).rejects.toMatchObject({ code: 'token_invalid' })
  })
})

describe('EchoFlowApiService site network bridge', () => {
  const previousUrl = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
  const previousToken = process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN

  beforeEach(() => {
    process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = 'http://127.0.0.1:4567'
    process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = 'bridge-token'
  })

  afterEach(() => {
    if (previousUrl === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL
    else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_URL = previousUrl
    if (previousToken === undefined) delete process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN
    else process.env.ECHOFLOW_SITE_NETWORK_BRIDGE_TOKEN = previousToken
  })

  function stubBridge(relay: { status: number; body: string; retryAfter?: string; retryAfterMs?: string }) {
    const calls: { url: string; authorization: string | null; payload: Record<string, unknown> }[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/fetch')) {
        calls.push({
          url,
          authorization: new Headers(init?.headers).get('x-echoflow-site-bridge'),
          payload: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
        })
      }
      return url.endsWith('/fetch') ? Response.json(relay) : new Response(relay.body, { status: relay.status })
    }))
    return calls
  }

  test('relays a session call through Chromium instead of calling the gateway from Bun', async () => {
    const calls = stubBridge({ status: 200, body: '{"success":true,"data":{"id":851842,"username":"zhijun2003"}}' })
    const service = new EchoFlowApiService()

    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://127.0.0.1:4567/fetch')
    expect(calls[0]?.authorization).toBe('bridge-token')
    expect(calls[0]?.payload).toEqual({
      url: 'https://api.echoflowai.cc/api/user/self',
      method: 'GET',
      headers: { 'New-Api-User': '851842', 'X-Forwarded-Host': 'api.echoflowai.cc', 'Cache-Control': 'no-store' },
    })
    // The partition's cookie jar is the credential; sending it here would
    // override the browser's own cookies.
    expect(JSON.stringify(calls[0]?.payload)).not.toContain('session=live')
  })

  test.each([408, 429, 0])('retains the session when the relay reports status %i', async (status) => {
    stubBridge({ status: 200, body: '{"success":true,"data":{"id":7}}' })
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '7', cookie: 'session=fixture' })
    stubBridge({ status, body: '' })
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'service_unavailable' })
    expect((await service.getAccount())?.live).toBe(true)
  })

  test('management 429 preserves filtered bridge delays during application key preparation', async () => {
    stubBridge({ status: 200, body: '{"success":true,"data":{"id":7}}' })
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '7', cookie: 'session=fixture' })
    const prepare = () => service.getOrPrepareDeviceToken('main', { userId: '7', createIfNeeded: true })
    const retryAfter = 'Fri, 01 Jan 2027 06:00:00 GMT'
    stubBridge({ status: 429, body: 'sk-private', retryAfter, retryAfterMs: '61000' })
    await expect(prepare()).rejects.toMatchObject({
      code: 'rate_limited', status: 429, detail: undefined, retryAfter, retryAfterMs: '61000',
    })
    stubBridge({ status: 429, body: 'sk-private', retryAfter: 'sk-private', retryAfterMs: 'session=fixture' })
    await expect(prepare()).rejects.toMatchObject({
      code: 'rate_limited', status: 429, detail: undefined, retryAfter: undefined, retryAfterMs: undefined,
    })
    expect(await service.hasPendingDeviceToken('main', '7')).toBe(false)
  })

  test('the Chromium bridge puts the pasted key only in the token-search request headers', async () => {
    stubBridge({ status: 200, body: '{"success":true,"data":{"id":7}}' })
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '7', cookie: 'session=fixture' })
    const fetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input, init) => {
      if (String(init?.body).includes('/api/token/?')) {
        return Response.json({ status: 200, body: '{"success":true,"data":[{"id":11,"name":"fixture"}]}' })
      }
      return fetch(input, init)
    })
    await service.refreshAccount()
    const calls = stubBridge({ status: 200, body: '{"success":true,"data":[{"id":11}]}' })
    await service.bindAccountTokenKey('main', '11', 'sk-pastedFixture12345678', '7')
    expect(calls[0]?.payload).toEqual({
      url: 'https://api.echoflowai.cc/api/token/search',
      method: 'GET',
      headers: {
        'New-Api-User': '7', 'X-Forwarded-Host': 'api.echoflowai.cc', 'Cache-Control': 'no-store',
        'X-Token-Search': 'sk-pastedFixture12345678',
      },
    })
  })

  test('keeps the gateway reason when the relayed call is refused', async () => {
    stubBridge({ status: 401, body: '{"error":{"message":"Session network fingerprint changed, please login again"}}' })
    const service = new EchoFlowApiService()

    await expect(
      service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=live' }),
    ).rejects.toMatchObject({
      code: 'token_invalid',
      status: 401,
      detail: 'Session network fingerprint changed, please login again',
    })
  })

  test('relays the dedicated bearer through Chromium just like the sign-in page', async () => {
    const calls = stubBridge({ status: 200, body: '{"data":{"id":7,"username":"gateway-user","quota":500000}}' })
    const service = new EchoFlowApiService()

    await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://127.0.0.1:4567/fetch')
    expect(calls[0]?.payload).toMatchObject({
      url: 'https://expapi.echoflowai.cc/api/v1/auth/me',
      method: 'GET',
    })
  })

  test('leaves management-token credentials on the direct path', async () => {
    stubBridge({ status: 200, body: '{"success":true,"data":{"items":[]}}' })
    const direct: { url: string; authorization: string | null }[] = []
    const inner = globalThis.fetch
    globalThis.fetch = offlineFetch(async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).endsWith('/fetch')) {
        direct.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') })
        return Response.json({ success: true, data: { items: [] } })
      }
      return inner(input, init)
    })
    const service = new EchoFlowApiService()

    await service.listTokens('851842', 'management-token')

    expect(direct).toEqual([{ url: 'https://api.echoflowai.cc/api/token/?page=1&page_size=100', authorization: 'management-token' }])
  })
})

function stubGateway() {
  const calls: { url: string; headers: Headers }[] = []
  globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init?.headers) })
    if (url.endsWith('/api/v1/auth/me')) {
      return Response.json({
        data: { id: 7, username: 'gateway-user', quota: 500_000, group: 'default' },
      })
    }
    return Response.json({ success: true, data: { items: [] } })
  }))
  return calls
}

describe('EchoFlowApiService dedicated bearer accounts', () => {
  test('reads the dedicated account from the gateway with the bearer token', async () => {
    const calls = stubGateway()
    const service = new EchoFlowApiService()

    const account = await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    expect(account).toMatchObject({ userId: '7', username: 'gateway-user', endpoint: 'dedicated', live: true })
    expect(calls.map(call => call.url).sort()).toEqual(['https://expapi.echoflowai.cc/api/status', 'https://expapi.echoflowai.cc/api/v1/auth/me'])
    expect(calls.find(call => call.url.endsWith('/auth/me'))?.headers.get('authorization')).toBe('Bearer eyJhbGciOi.dedicated-token.sig')

    const raw = await readAccountFile()
    expect(raw).toContain('"credential": "bearer"')
    expect(raw).not.toContain('dedicated-token')
  })

  test('lists call tokens from the dedicated keys endpoint on refresh', async () => {
    // The dedicated gateway does have a call-token list — under /api/v1/keys,
    // not the main site's /api/token/. This test replaces the old one that
    // asserted "no token list", which is what made create look successful
    // while the UI showed an empty token list.
    const calls = stubGateway()
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })
    calls.length = 0

    const account = await service.refreshAccount('dedicated')

    expect(account).toMatchObject({ userId: '7', endpoint: 'dedicated', live: true })
    expect(calls.map(call => call.url)).toEqual([
      'https://expapi.echoflowai.cc/api/v1/auth/me',
      'https://expapi.echoflowai.cc/api/v1/keys?page=1&page_size=100',
    ])
  })

  test('keeps the dedicated create key when the list omits it', async () => {
    let created = false
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/v1/auth/me')) return Response.json({ data: { id: 7, username: 'gateway-user', quota: 500_000 } })
      if (url.endsWith('/api/v1/groups/available')) return Response.json({ data: [{ id: 3, name: 'default' }] })
      if (url.endsWith('/api/v1/keys') && method === 'POST') {
        created = true
        return Response.json({ data: { id: 11, name: 'echoflow-code', key: 'sk-dedicated-created' } })
      }
      if (url.includes('/api/v1/keys?')) return Response.json({ data: { items: created ? [{ id: 11, name: 'echoflow-code' }] : [] } })
      return Response.json({ data: {} })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', { kind: 'bearer', userId: '7', accessToken: 'dedicated-token' })

    await service.createAccountToken('dedicated')

    await expect(service.selectAccountToken('dedicated', '11')).resolves.toMatchObject({
      key: 'sk-dedicated-created',
    })
  })

  test('creates a dedicated call token at the keys endpoint with a group', async () => {
    // sub2api's key resource lives at /api/v1/keys and rejects a create
    // without a group_id; /api/token/ is a 404 there.
    const calls: { url: string; method: string; body: unknown }[] = []
    let created = false
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/api/v1/auth/me')) {
        return Response.json({ data: { id: 7, username: 'gateway-user', quota: 500_000 } })
      }
      if (url.endsWith('/api/v1/groups/available')) {
        return Response.json({ data: [{ id: 3, name: 'default' }] })
      }
      if (url.endsWith('/api/v1/keys') && method === 'POST') {
        created = true
        return Response.json({ data: { id: 11, name: 'echoflow-code', key: 'sk-dedicated' } })
      }
      if (url.includes('/api/v1/keys?')) {
        return Response.json({
          data: {
            items: created ? [{ id: 11, name: 'echoflow-code', key: 'sk-dedicated', status: 'active' }] : [],
            total: created ? 1 : 0,
            pages: 1,
          },
        })
      }
      return Response.json({ data: {} })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    const account = await service.createAccountToken('dedicated', 'echoflow-code')

    const post = calls.find((call) => call.url.endsWith('/api/v1/keys') && call.method === 'POST')
    expect(post && post.body).toEqual({ name: 'echoflow-code', group_id: 3 })
    expect(account.tokens?.map((token) => token.name)).toEqual(['echoflow-code'])
  })

  test('rejects a bearer credential for the main site', async () => {
    stubSite()
    const service = new EchoFlowApiService()

    await expect(
      service.setCredential('main', { kind: 'bearer', userId: '7', accessToken: 'gateway-token' }),
    ).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('rejects a dedicated 200 refusal envelope instead of creating a live account', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/v1/auth/me')) {
        return Response.json({ success: false, message: 'sign-in required' })
      }
      return Response.json({ data: { items: [] } })
    }))
    const service = new EchoFlowApiService()

    await expect(service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })).rejects.toMatchObject({
      code: 'service_unavailable',
      detail: 'sign-in required',
    })
  })
})

describe('EchoFlowApiService route selection', () => {
  // A route belongs to the gateway, not to the credential. Keying the paths on
  // `credential.kind` sent a management token bound to the dedicated gateway to
  // `/api/user/self` and `/api/token/`, which 404 there.
  test('sends a dedicated management token down the dedicated account routes', async () => {
    // Accepts either gateway's envelope so this test asserts routing only.
    const calls: string[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`)
      return Response.json({ success: true, data: { id: 7, username: 'gateway-user', quota: 500_000, items: [] } })
    }))
    const service = new EchoFlowApiService()

    await service.setCredential('dedicated', {
      kind: 'token',
      userId: '7',
      managementToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    expect(calls).toHaveLength(3)
    expect(calls).toContain('GET https://expapi.echoflowai.cc/api/v1/auth/me')
    expect(calls).toContain('GET https://expapi.echoflowai.cc/api/v1/keys?page=1&page_size=100')
    expect(calls).toContain('GET https://expapi.echoflowai.cc/api/status')
  })

  test('creates a dedicated call token for a management-token credential too', async () => {
    const calls: string[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push(`${method} ${String(input)}`)
      if (String(input).endsWith('/api/v1/auth/me')) {
        return Response.json({ data: { id: 7, username: 'gateway-user', quota: 500_000 } })
      }
      if (String(input).endsWith('/api/v1/groups/available')) {
        return Response.json({ data: [{ id: 3, name: 'default' }] })
      }
      return Response.json({ data: { items: [] } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'token',
      userId: '7',
      managementToken: 'eyJhbGciOi.dedicated-token.sig',
    })
    calls.length = 0

    await service.createAccountToken('dedicated').catch(() => {})

    expect(calls.some((call) => call.includes('/api/token/'))).toBe(false)
    expect(calls).toContain('POST https://expapi.echoflowai.cc/api/v1/keys')
  })

  test('new dedicated keys default to the product name and keep an existing historical name', async () => {
    const old = { id: 7, name: 'EchoFlow SiHub 自用软件令牌' }
    const rows = [old]
    globalThis.fetch = offlineFetch(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/v1/auth/me') return Response.json({ data: { id: '7' } })
      if (url.pathname === '/api/v1/groups/available') return Response.json({ data: [{ id: 3 }] })
      if (url.pathname === '/api/v1/keys' && init?.method === 'POST') {
        rows.push({ id: 8, name: JSON.parse(String(init.body)).name })
        return Response.json({ data: { id: 8, key: 'sk-issued-fixture' } })
      }
      return Response.json({ data: { items: rows } })
    })
    const service = new EchoFlowApiService()
    await service.bindAccount('7', 'fixture', 'dedicated')
    const account = await service.createAccountToken('dedicated')
    expect(account.tokens?.map(token => token.name)).toEqual([old.name, 'EchoFlow AgentMates'])
  })

  test('keeps the gateway reason when the group list is refused', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/me')) {
        return Response.json({ data: { id: 7, username: 'gateway-user', quota: 500_000 } })
      }
      if (url.endsWith('/api/v1/groups/available')) {
        return Response.json({ success: false, message: 'sign-in required' })
      }
      return Response.json({ data: { items: [] } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    await expect(service.createAccountToken('dedicated')).rejects.toMatchObject({
      code: 'invalid_response',
      detail: 'sign-in required',
    })
  })

  test('says the created token never showed up in the gateway list', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/v1/auth/me')) {
        return Response.json({ data: { id: 7, username: 'gateway-user', quota: 500_000 } })
      }
      if (url.endsWith('/api/v1/groups/available')) {
        return Response.json({ data: [{ id: 3, name: 'default' }] })
      }
      if (url.endsWith('/api/v1/keys') && method === 'POST') {
        return Response.json({ data: { id: 11, name: 'echoflow-code' } })
      }
      return Response.json({ data: { items: [] } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'bearer',
      userId: '7',
      accessToken: 'eyJhbGciOi.dedicated-token.sig',
    })

    const error = await service.createAccountToken('dedicated').catch((thrown: unknown) => thrown)
    expect(error).toMatchObject({ code: 'invalid_response' })
    expect(String((error as { detail?: string }).detail)).toContain('not present')
  })

  test('surfaces the gateway refusal when the token list is refused', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ success: false, message: 'sign-in required' })))
    const service = new EchoFlowApiService()

    await expect(service.listTokens('7', 'eyJhbGciOi.dedicated-token.sig')).rejects.toMatchObject({
      code: 'invalid_response',
      detail: 'sign-in required',
    })
  })
})

describe('EchoFlowApiService list pagination', () => {
  // Both gateways number list pages from one using `page` and `page_size`.
  test('reads the main call-token list starting at page one', async () => {
    const urls: string[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      urls.push(String(input))
      return Response.json({ success: true, data: { items: [] } })
    }))

    await new EchoFlowApiService().listTokens('7', 'eyJhbGciOi.dedicated-token.sig')

    expect(urls[0]).toBe('https://api.echoflowai.cc/api/token/?page=1&page_size=100')
  })

  test('reads the dedicated call-token list starting at page one', async () => {
    const urls: string[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      urls.push(String(input))
      return Response.json({ success: true, data: { items: [] } })
    }))

    await new EchoFlowApiService().listTokens('7', 'eyJhbGciOi.dedicated-token.sig', 'dedicated')

    expect(urls[0]).toBe('https://expapi.echoflowai.cc/api/v1/keys?page=1&page_size=100')
  })

  // A refused page with no reason is still a refusal, not an empty list.
  test('throws when a list page is refused without a reason', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({ success: false })))

    await expect(new EchoFlowApiService().listTokens('7', 'eyJhbGciOi.dedicated-token.sig')).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })
})

describe('EchoFlowApiService call token visibility', () => {
  test('masks legacy ids and names independently and rejects stored placeholder keys', async () => {
    const file = path.join(temporaryConfigDir, 'echoflow-code', 'echoflow-account.json')
    await fs.mkdir(path.dirname(file))
    const secret = 'sk-private-legacy-9876'
    const tokens = [
      { id: secret.slice(3), name: secret, key: secret },
      { id: '7', name: 'sk-secret-name', key: 'secret-name' },
      { id: 'sk-keyless-old', name: 'old' },
      { id: '8', name: 'masked', key: 'sk-abcd****1234' },
      { id: '9', name: 'empty', key: 'sk-' },
    ]
    await fs.writeFile(file, JSON.stringify({ userId: '1', managementToken: 'fixture', tokens }))
    const service = new EchoFlowApiService()
    const account = await service.getAccount()
    for (const value of [secret.slice(3), 'secret-name', 'sk-keyless-old']) {
      expect(JSON.stringify(account)).not.toContain(value)
    }
    const id = account!.tokens![0]!.id
    expect(id).toMatch(/^local-/)
    await expect(service.selectAccountToken('main', id, '1')).resolves.toMatchObject({ id, name: id, key: secret })
    for (const token of account!.tokens!.slice(2)) {
      expect(token.keyPreview).toBe('')
      await expect(service.selectAccountToken('main', token.id)).rejects.toMatchObject({
        code: 'token_invalid', detail: expect.stringContaining('no stored key'),
      })
    }
    globalThis.fetch = offlineFetch(async url => Response.json({
      success: true, data: String(url).endsWith('/self') ? { id: 1 } : [{ key: secret }],
    }))
    expect((await service.refreshAccount()).tokens?.[0]?.id).toBe(id)
  })

  test('rejects a management credential for a different reported account before listing tokens', async () => {
    const gateway = mock(async () => Response.json({ success: true, data: { id: 2, items: [] } }))
    globalThis.fetch = offlineFetch(gateway)
    const service = new EchoFlowApiService()
    await expect(service.bindAccount('1', 'credential')).rejects.toMatchObject({ code: 'token_invalid' })
    expect(gateway).toHaveBeenCalledTimes(1)
    expect(await service.getAccount()).toBeNull()
  })

  test('invalidates rejected management credentials on list failure without losing stored call keys', async () => {
    const service = new EchoFlowApiService()
    let rejected = false
    globalThis.fetch = offlineFetch(async url => {
      if (String(url).endsWith('/self')) return Response.json({ success: true, data: { id: 1 } })
      if (rejected) return Response.json({ success: false, message: 'expired token' })
      return Response.json({ success: true, data: [{ id: 5, name: 'desk', key: 'sk-remember-me' }] })
    })
    await service.bindAccount('1', 'credential')
    rejected = true
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'token_invalid' })
    expect((await service.getAccount())?.live).toBe(false)
    await expect(service.selectAccountToken('main', '5', '1')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.createAccountToken()).rejects.toMatchObject({ code: 'token_invalid' })
    expect(await readAccountFile()).toContain('sk-remember-me')
    rejected = false
    expect((await service.bindAccount('1', 'renewed')).live).toBe(true)
  })

  test('preserves the last good token list when a refreshed response has no list', async () => {
    const service = new EchoFlowApiService()
    let listing: unknown = [{ id: 5, key: 'sk-remember-me' }]
    globalThis.fetch = offlineFetch(async url => Response.json({
      success: true, data: String(url).endsWith('/self') ? { id: 1 } : listing,
    }))
    await service.bindAccount('1', 'credential')
    listing = { missing: true }
    await expect(service.refreshAccount()).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(service.selectAccountToken('main', '5', '1')).resolves.toMatchObject({ key: 'sk-remember-me' })
  })

  // The gateway hands the key out once, at create time. Its token list carries
  // the name and id but no key, so a list entry has to survive without one —
  // dropping it made every list look empty and the account read "no tokens".
  test('keeps a listed call token that carries no key', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({
      success: true,
      data: { items: [{ id: 11, name: 'echoflow-code' }] },
    })))

    const tokens = await new EchoFlowApiService().listTokens('7', 'eyJhbGciOi.dedicated-token.sig')

    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ id: '11', name: 'echoflow-code' })
    expect(tokens[0]?.key).toBeUndefined()
  })

  test('does not expose a fake preview for a keyless listed token', async () => {
    globalThis.fetch = offlineFetch(mock(async () => Response.json({
      success: true,
      data: { items: [{ id: 11, name: 'echoflow-code' }] },
    })))

    const service = new EchoFlowApiService()
    await service.setCredential('dedicated', {
      kind: 'token', userId: '7', managementToken: 'dedicated-token',
    })
    const account = await service.refreshAccount('dedicated')

    expect(account.tokens?.[0]?.keyPreview).toBe('')
  })

  test('keeps the key the gateway hands out at create time', async () => {
    const created = 'sk-live-key'
    let lastCreatedName = ''
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { quota: 500_000, group: 'default', username: 'echo' } })
      }
      if (url.endsWith('/api/token/') && method === 'POST') {
        lastCreatedName = typeof init?.body === 'string' ? (JSON.parse(init.body) as { name?: string }).name ?? '' : ''
        return Response.json({ success: true, data: created })
      }
      return Response.json({ success: true, data: { items: [{ id: 11, name: lastCreatedName }] } })
    }))

    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'token', userId: '7', managementToken: 'eyJhbGciOi.dedicated-token.sig' })

    const account = await service.createAccountToken('main')
    const deviceName = account.tokens?.[0]?.name ?? ''

    // The key never leaves the server (the public account only carries a
    // preview), but it has to be stored so a provider can use the token.
    expect(deviceName).toMatch(/^echoflow-desktop-[0-9a-f]{6}$/)
    expect(account.tokens?.[0]).not.toHaveProperty('key')
    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ name: deviceName, key: created })
  })
})

describe('EchoFlowApiService token key lifecycle', () => {
  const credential = { kind: 'token' as const, userId: '7', managementToken: 'eyJhbGciOi.dedicated-token.sig' }

  function tokenGateway(listed: () => unknown[], created: () => string) {
    let lastName = 'echoflow-code'
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/user/self')) {
        const userId = new Headers(init?.headers).get('new-api-user')
        return Response.json({
          success: true,
          data: { ...(userId ? { id: userId } : {}), quota: 500_000, group: 'default', username: 'echo' },
        })
      }
      if (url.endsWith('/api/token/') && method === 'POST') {
        lastName = typeof init?.body === 'string' ? (JSON.parse(init.body) as { name?: string }).name ?? 'echoflow-code' : 'echoflow-code'
        return Response.json({ success: true, data: created() })
      }
      const items = listed().map((item) => item && typeof item === 'object' && (item as { name?: string }).name === 'echoflow-code'
        ? { ...(item as object), name: lastName } : item)
      return Response.json({ success: true, data: { items } })
    }))
  }

  test('reports missing create keys and never attaches a known new id to an older namesake', async () => {
    const service = new EchoFlowApiService()
    let data: unknown = { id: 11, key: 'sk-***' }
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (String(url).endsWith('/self')) return Response.json({ success: true, data: { id: 7 } })
      return Response.json({ success: true, data: init?.method === 'POST' ? data : [{ id: 11, name: 'desk' }] })
    })
    await service.setCredential('main', credential)
    await expect(service.createAccountToken('main', 'desk')).rejects.toMatchObject({
      code: 'invalid_response', detail: expect.stringContaining('key'),
    })
    data = { id: 12, key: 'sk-once' }
    await service.createAccountToken('main', 'desk')
    await expect(service.selectAccountToken('main', '11')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.selectAccountToken('main', '12')).resolves.toMatchObject({ key: 'sk-once' })
  })

  test('a refresh started before create cannot erase the new one-time key', async () => {
    const service = new EchoFlowApiService()
    tokenGateway(() => [], () => 'sk-once')
    await service.setCredential('main', credential)
    const started = Promise.withResolvers<void>()
    const delayed = Promise.withResolvers<Response>()
    let created = false
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (String(url).endsWith('/self')) return Response.json({ success: true, data: { id: 7 } })
      if (init?.method === 'POST') {
        created = true
        return Response.json({ success: true, data: { id: 9, key: 'sk-once' } })
      }
      if (created) return Response.json({ success: true, data: [{ id: 9, name: 'desk' }] })
      started.resolve()
      return delayed.promise
    })
    const refreshing = service.refreshAccount()
    await started.promise
    try {
      await service.createAccountToken('main', 'desk')
    } finally {
      delayed.resolve(Response.json({ success: true, data: [] }))
    }
    expect((await refreshing).tokens?.[0]?.id).toBe('9')
    await expect(service.selectAccountToken('main', '9')).resolves.toMatchObject({ key: 'sk-once' })
  })

  test('a later refresh can still disable a token when the earlier refresh finishes first', async () => {
    tokenGateway(() => [], () => 'sk-unused')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const ready = Promise.withResolvers<void>()
    let lists = 0
    globalThis.fetch = offlineFetch(async url => {
      if (String(url).endsWith('/self')) return Response.json({ success: true, data: { id: 7 } })
      if (++lists === 1) return first.promise
      ready.resolve()
      return second.promise
    })
    const earlier = service.refreshAccount()
    const later = service.refreshAccount()
    await ready.promise
    first.resolve(Response.json({ success: true, data: [{ id: 9, key: 'sk-fixture', status: 1 }] }))
    await earlier
    second.resolve(Response.json({ success: true, data: [{ id: 9, status: 2 }] }))
    expect((await later).tokens?.[0]?.status).toBe('2')
    await expect(service.selectAccountToken('main', '9')).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('preserves the one-time key but marks the account offline on a rejected post-create list', async () => {
    const service = new EchoFlowApiService()
    tokenGateway(() => [], () => 'sk-once')
    await service.setCredential('main', credential)
    globalThis.fetch = offlineFetch(async (_url, init) => init?.method === 'POST'
      ? Response.json({ success: true, data: { id: 9, key: 'sk-once' } })
      : Response.json({ message: 'expired token' }, { status: 401 }))
    const created = await service.createAccountToken('main', 'desk')
    expect(created.live).toBe(false)
    expect((await service.getAccount())?.live).toBe(false)
    expect(await readAccountFile()).toContain('sk-once')
    expect(JSON.stringify(created)).not.toContain('sk-once')
  })

  test('refuses a listed token the gateway never keyed instead of sending sk-', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-unused')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)

    const error = await service.selectAccountToken('main', '11').catch((thrown: unknown) => thrown)

    expect(error).toMatchObject({ code: 'token_invalid' })
    expect(String((error as { detail?: string }).detail)).toContain('create a new token')
  })

  test('keeps a stored key when re-signing in refreshes the keyless gateway list', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-live-key')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    await service.setCredential('main', credential)

    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-live-key' })
  })

  test('keeps a stored key when a management token is bound again', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-live-key')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    await service.bindAccount('7', 'eyJhbGciOi.dedicated-token.sig', 'main')

    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-live-key' })
  })

  test('does not carry one account user’s token key into another user’s list', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-user-a')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    await service.setCredential('main', { ...credential, userId: '8' })

    await expect(service.selectAccountToken('main', '11')).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('keeps a stored key when the same site session is restored', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-live-key')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    await service.setCredential('main', { kind: 'session', userId: '7', cookie: 'session=live' })

    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-live-key' })
  })

  test('drops the saved key when a different site user is restored', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-user-a')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    await service.setCredential('main', { kind: 'session', userId: '8', cookie: 'session=other' })

    await expect(service.selectAccountToken('main', '11')).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('creates a token from the stored management token after a restart', async () => {
    tokenGateway(() => [{ id: 11, name: 'echoflow-code' }], () => 'sk-after-restart')
    const before = new EchoFlowApiService()
    await before.setCredential('main', credential)

    const after = new EchoFlowApiService()

    const account = await after.createAccountToken('main')

    expect(account.tokens?.some((token) => /^echoflow-desktop-[0-9a-f]{6}$/.test(token.name))).toBe(true)
    await expect(after.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-after-restart' })
  })

  test('keeps the created key when the token list fails right after create', async () => {
    let lists = 0
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { quota: 500_000, group: 'default', username: 'echo' } })
      }
      if (url.includes('/api/token/') && (init?.method ?? 'GET') === 'POST') {
        return Response.json({ success: true, data: 'sk-one-shot' })
      }
      if (url.endsWith('/api/status')) return Response.json({ success: true, data: {} })
      lists += 1
      if (lists === 1) return Response.json({ success: true, data: { items: [] } })
      return Response.json({ success: false, message: 'list unavailable' }, { status: 503 })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)

    const account = await service.createAccountToken('main')

    expect(account.tokens?.some((token) => /^echoflow-desktop-[0-9a-f]{6}$/.test(token.name))).toBe(true)
    const deviceName = account.tokens?.find((token) => /^echoflow-desktop-/.test(token.name))!.name
    expect(await readAccountFile()).toContain('sk-one-shot')
    expect(account.tokens?.[0]).toMatchObject({ keyState: 'pending_listing', hasKey: false, keyPreview: '' })
    await expect(service.selectAccountToken('main', `created:${deviceName}`)).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('reattaches a synthetic created token when its real id appears later', async () => {
    let listed: unknown[] = []
    tokenGateway(() => listed, () => 'sk-late-listed')
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    listed = [{ id: 12, name: 'echoflow-code' }]
    await service.refreshAccount('main')

    await expect(service.selectAccountToken('main', '12')).resolves.toMatchObject({ key: 'sk-late-listed' })
  })

  test('does not move a newly created key onto an older same-named token', async () => {
    const listed = [{ id: 11, name: 'echoflow-code' }]
    let created = 'sk-first'
    tokenGateway(() => listed, () => created)
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    // The gateway now has a second token, but its list still shows only the
    // older one — the new key must not overwrite the older token's key.
    created = 'sk-second'
    const account = await service.createAccountToken('main')

    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-first' })
    expect(account.tokens?.some((token) => token.id.startsWith('created:echoflow-desktop-'))).toBe(true)
    const synthetic = account.tokens!.find((token) => token.id.startsWith('created:echoflow-desktop-'))!
    expect(await readAccountFile()).toContain('sk-second')
    await expect(service.selectAccountToken('main', synthetic.id)).rejects.toMatchObject({ code: 'token_invalid' })
  })

  test('does not overwrite an existing same-named token with a newly created key', async () => {
    let listed = [{ id: 11, name: 'echoflow-code' }]
    let created = 'sk-first'
    tokenGateway(() => listed, () => created)
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.createAccountToken('main')

    listed = [{ id: 11, name: 'echoflow-code' }, { id: 12, name: 'echoflow-code' }]
    created = 'sk-second'
    await service.createAccountToken('main')

    await expect(service.selectAccountToken('main', '11')).resolves.toMatchObject({ key: 'sk-first' })
    await expect(service.selectAccountToken('main', '12')).rejects.toMatchObject({ code: 'token_invalid' })
  })
})

describe('EchoFlowApiService currency and pagination alignment', () => {
  test('converts quota using /api/status currency_type and rate, and formats token remainQuotaText', async () => {
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/status')) {
        return Response.json({ success: true, data: { currency_type: 'CNY', quota_per_unit: 500000, usd_exchange_rate: 7.2 } })
      }
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 851842, username: 'u', quota: 500000, group: 'default' } })
      }
      return Response.json({ success: true, data: { items: [{ id: 9, name: 'k', remain_quota: 250000 }], total: 1 } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=c' })
    const account = await service.refreshAccount('main')
    expect(account.balance).toBeCloseTo(7.2)
    expect(account.currencySymbol).toBe('¥')
    expect(account.currencyTokens).toBe(false)
    expect(account.tokens?.[0]?.remainQuotaText).toBe('¥3.60')
  })

  test('supports TOKENS currency without currency formatting and defaults to USD on status failure', async () => {
    let statusMode: 'tokens' | 'fail' = 'tokens'
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/status')) {
        if (statusMode === 'fail') throw new Error('network down')
        return Response.json({ success: true, data: { currency_type: 'TOKENS', quota_per_unit: 1000000 } })
      }
      if (url.endsWith('/api/user/self')) {
        return Response.json({ success: true, data: { id: 851842, username: 'u', quota: 2500000, group: 'default' } })
      }
      return Response.json({ success: true, data: { items: [] } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=c' })
    const a1 = await service.refreshAccount('main')
    expect(a1.balance).toBe(2500000)
    expect(a1.currencyTokens).toBe(true)
    statusMode = 'fail'
    const s2 = new EchoFlowApiService()
    await s2.setCredential('main', { kind: 'session', userId: '851842', cookie: 'session=c' })
    const a2 = await s2.refreshAccount('main')
    expect(a2.currencySymbol).toBe('$')
    expect(a2.balance).toBe(5)
  })

  test('stops paginating when total is reached even if the page is full', async () => {
    const urls: string[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request) => {
      urls.push(String(input))
      return Response.json({ success: true, data: { items: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: 'k' })), total: 100 } })
    }))
    const tokens = await new EchoFlowApiService().listTokens('1', 'mgmt')
    expect(tokens).toHaveLength(100)
    expect(urls).toEqual(['https://api.echoflowai.cc/api/token/?page=1&page_size=100'])
  })
})

describe('application key persistence', () => {
  const credential = { kind: 'token' as const, userId: '7', managementToken: 'fixture-only' }
  const session = { kind: 'session' as const, userId: '7', cookie: 'session=fixture' }
  const prepare = (service: EchoFlowApiService, signal?: AbortSignal) =>
    service.getOrPrepareDeviceToken('main', { userId: '7', createIfNeeded: true, signal })

  function gateway() {
    const state = {
      rows: [] as Record<string, unknown>[],
      posts: 0,
      list: async (): Promise<Response> => Response.json({ success: true, data: { items: state.rows } }),
      create: async (name: string): Promise<Response> => {
        state.rows.push({ id: 99, name, key: 'sk-****1234', key_tail: '1234' })
        return Response.json({ success: true, data: { id: 99, key: 'sk-issued1234' } })
      },
    }
    globalThis.fetch = offlineFetch(async (url, init) => {
      const headers = new Headers(init?.headers)
      switch (new URL(String(url)).pathname) {
        case '/api/user/self': return Response.json({ success: true, data: { id: headers.get('new-api-user') } })
        case '/api/status':
        case '/api/usage/token/': return Response.json({ success: true, data: {} })
        case '/api/token/search':
          expect(headers.get('x-token-search')).toBe('sk-issued1234')
          return Response.json({ success: true, data: { items: state.rows.filter(row => row.id === 99) } })
        case '/api/token/':
          if (init?.method !== 'POST') return state.list()
          state.posts++
          return state.create(JSON.parse(String(init.body)).name)
        default: throw new Error('unexpected application key request')
      }
    })
    return state
  }

  test('application key list 429 retains the original delays and stops before issuance', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', session)
    station.list = async () => new Response('sk-private', {
      status: 429, headers: { 'Retry-After': '60.5', 'Retry-After-Ms': '60500' },
    })
    await expect(prepare(service)).rejects.toMatchObject({
      code: 'rate_limited', status: 429, detail: undefined, retryAfter: '60.5', retryAfterMs: '60500',
    })
    expect(station.posts).toBe(0)
    expect(await service.hasPendingDeviceToken('main', '7')).toBe(false)
  })

  test.each(['list', 'search'])('application key receipt %s 429 retains delays and recovers without a second POST', async stage => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    station.create = async name => {
      station.rows = [{ id: 99, name }]
      return Response.json({ success: true, data: 'sk-issued1234' })
    }
    const fetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (url, init) => {
      const path = new URL(String(url)).pathname
      if (station.posts && path === (stage === 'list' ? '/api/token/' : '/api/token/search')) {
        return new Response('sk-issued1234', {
          status: 429, headers: { 'Retry-After': '7', 'Retry-After-Ms': '7100' },
        })
      }
      return fetch(url, init)
    })
    await expect(prepare(service)).rejects.toMatchObject({ status: 429, retryAfter: '7', retryAfterMs: '7100' })
    expect(await service.hasPendingDeviceToken('main', '7')).toBe(true)
    globalThis.fetch = fetch
    expect((await prepare(new EchoFlowApiService())).id).toBe('99')
    expect(station.posts).toBe(1)
  })

  test('a stale empty list from another instance cannot erase a confirmed one-time key', async () => {
    const station = gateway()
    const writer = new EchoFlowApiService()
    await writer.setCredential('main', credential)
    const start = Promise.withResolvers<void>()
    const delayed = Promise.withResolvers<Response>()
    const list = station.list
    station.list = async () => {
      station.list = list
      start.resolve()
      return delayed.promise
    }
    const old = new EchoFlowApiService().refreshAccount()
    await start.promise
    try {
      expect((await prepare(writer)).id).toBe('99')
    } finally {
      delayed.resolve(Response.json({ success: true, data: [] }))
    }
    expect((await old).tokens?.[0]?.hasKey).toBe(true)
    expect((await prepare(new EchoFlowApiService())).key).toBe('sk-issued1234')
    expect(station.posts).toBe(1)
  })

  test('an unlisted application receipt stays private and unselectable until its gateway ID arrives', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    station.create = async () => Response.json({ success: true, data: 'sk-issued1234' })
    await expect(prepare(service)).rejects.toMatchObject({ code: 'token_list_failed' })
    const restarted = new EchoFlowApiService()
    const receipt = (await restarted.getAccount())!.tokens![0]!
    expect(receipt).toMatchObject({
      id: 'created:' + deviceTokenName(), keyState: 'pending_listing', hasKey: false, keyPreview: '',
    })
    expect(JSON.stringify(receipt)).not.toContain('1234')
    expect(isMaskedApplicationToken(receipt)).toBe(false)
    expect(deviceTokenChoice([receipt], receipt.id).token).toBeUndefined()
    expect(deviceTokenChoice([receipt]).canCreate).toBe(false)
    await expect(restarted.selectAccountToken('main', receipt.id, '7')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(restarted.bindAccountTokenKey('main', receipt.id, 'sk-fixtureOnly12341234', '7'))
      .rejects.toMatchObject({ code: 'token_invalid' })
    await expect(prepare(restarted)).rejects.toMatchObject({ code: 'token_list_failed' })
    station.rows = [{ id: 99, name: deviceTokenName(), key: 'sk-****1234' }]
    expect(await prepare(restarted)).toMatchObject({ id: '99', key: 'sk-issued1234' })
    expect((await restarted.getAccount())?.tokens).toHaveLength(1)
    expect(station.posts).toBe(1)
  })

  test.each(['sk-****1234', 'sk-issued1234'])('a listing without an ID cannot promote a pending receipt via a fallback ID %#', async key => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    station.create = async name => {
      station.rows = [{ name, key }]
      return Response.json({ success: true, data: 'sk-issued1234' })
    }
    await expect(prepare(service)).rejects.toMatchObject({ code: 'token_list_failed' })
    expect(await service.hasPendingDeviceToken('main', '7')).toBe(true)
    expect((await service.getAccount())?.tokens).toMatchObject([{ keyState: 'pending_listing', hasKey: false }])
    station.rows = [{ id: 99, name: deviceTokenName(), key: 'sk-****1234' }]
    expect((await prepare(service)).id).toBe('99')
    expect(station.posts).toBe(1)
  })

  test.each([{ key: 'sk-****9999' }, { key_tail: '9999' }])(
    'a continuous gateway ID with a changed mask pauses the stored key across restart %#', async mask => {
      const station = gateway()
      const service = new EchoFlowApiService()
      await service.setCredential('main', credential)
      await prepare(service)
      const original = station.rows
      station.rows = [{ id: 99, name: deviceTokenName(), status: 1, ...mask }]
      const account = await service.refreshAccount()
      const token = account.tokens![0]!
      expect(token).toMatchObject({ id: '99', status: '1', keyState: 'key_mismatch', hasKey: false, keyPreview: '' })
      expect(isMaskedApplicationToken(token)).toBe(false)
      expect(deviceTokenChoice([token])).toEqual({ canCreate: false })
      expect(await readAccountFile()).toContain('sk-issued1234')
      const reopened = new EchoFlowApiService()
      await expect(reopened.selectAccountToken('main', '99', '7')).rejects.toMatchObject({ code: 'token_invalid' })
      await expect(prepare(reopened)).rejects.toMatchObject({ code: 'token_unavailable' })
      station.rows = [{ id: 99, name: deviceTokenName() }]
      await reopened.refreshAccount()
      await expect(reopened.selectAccountToken('main', '99')).rejects.toMatchObject({ code: 'token_invalid' })
      station.rows = original
      await reopened.refreshAccount()
      expect((await prepare(reopened)).key).toBe('sk-issued1234')
      expect(station.posts).toBe(1)
    },
  )

  test('a temporarily missing row is unusable until its masked ID reappears after restart', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await prepare(service)
    const rows = station.rows
    station.rows = []
    await service.refreshAccount()
    await expect(service.selectAccountToken('main', '99')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.resetAccountTokenKey('main', '99', '7')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(service.bindAccountTokenKey('main', '99', 'sk-fixtureOnly12341234', '7')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(prepare(service)).rejects.toThrow()
    station.rows = rows
    const reopened = new EchoFlowApiService()
    expect((await prepare(reopened)).key).toBe('sk-issued1234')
    expect(station.posts).toBe(1)
  })

  test('a missing ID that returns with a conflicting mask cannot reclaim the saved application key', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await prepare(service)
    const original = station.rows
    station.rows = []
    await service.refreshAccount()
    station.rows = [{ id: 99, name: deviceTokenName(), key: 'sk-****9999' }]
    const reopened = new EchoFlowApiService()
    await reopened.refreshAccount()
    await expect(reopened.selectAccountToken('main', '99')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(prepare(reopened)).rejects.toMatchObject({ code: 'token_unavailable' })
    station.rows = original
    expect((await prepare(reopened)).key).toBe('sk-issued1234')
    expect(station.posts).toBe(1)
  })

  test('a known issuance ID cannot be replaced by another full key with the same name', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    station.create = async name => {
      station.rows = [{ id: 55, name, key: 'sk-unrelated' }]
      return Response.json({ success: true, data: { id: 99 } })
    }
    await expect(prepare(service)).rejects.toThrow()
    const reopened = new EchoFlowApiService()
    await expect(prepare(reopened)).rejects.toThrow()
    expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(true)
    station.rows.push({ id: 99, name: deviceTokenName(), key: 'sk-issued1234' })
    expect((await prepare(reopened)).id).toBe('99')
    expect(station.posts).toBe(1)
  })

  test('a contradictory key tail cannot claim a key-only receipt, even after restart', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    station.create = async name => {
      station.rows = [{ id: 55, name, key: 'sk-****9999', key_tail: '9999' }]
      return Response.json({ success: true, data: 'sk-issued1234' })
    }
    await expect(prepare(service)).rejects.toThrow()
    const reopened = new EchoFlowApiService()
    await expect(prepare(reopened)).rejects.toThrow()
    await expect(reopened.selectAccountToken('main', '55')).rejects.toThrow()
    expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(true)
    expect(station.posts).toBe(1)
  })

  test('a masked list arriving before a key-only response reconciles to its verified ID', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const start = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    station.create = async name => {
      station.rows = [{ id: 99, name, key: 'sk-****1234' }]
      start.resolve()
      return response.promise
    }
    const pending = prepare(service)
    await start.promise
    try {
      await service.refreshAccount()
    } finally {
      response.resolve(Response.json({ success: true, data: 'sk-issued1234' }))
    }
    await expect(pending).resolves.toMatchObject({ id: '99', key: 'sk-issued1234' })
    const reopened = new EchoFlowApiService()
    expect((await reopened.getAccount())?.tokens).toHaveLength(1)
    expect((await prepare(reopened)).id).toBe('99')
    expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(false)
    expect(station.posts).toBe(1)
  })

  test.each(['request', 'login'] as const)('a %s cancellation during reservation rename releases only an unsent request', async mode => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const controller = new AbortController()
    let replacement: Promise<unknown> | undefined
    const renameFile = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await renameFile(from, to)
      if (controller.signal.aborted || !String(to).endsWith('echoflow-account.json')) return
      if (!JSON.parse(await readAccountFile()).accounts.main.pendingDeviceToken) return
      if (mode === 'login') {
        replacement = service.setCredential('main', { ...credential, userId: '8' }, controller.signal).catch(() => {})
      }
      controller.abort()
    })
    try {
      await expect(prepare(service, mode === 'request' ? controller.signal : undefined)).rejects.toThrow()
    } finally {
      rename.mockRestore()
      await replacement
    }
    expect(station.posts).toBe(0)
    const reopened = new EchoFlowApiService()
    expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(false)
    expect((await prepare(reopened)).id).toBe('99')
    expect(station.posts).toBe(1)
  })

  test('a slow login cannot replace credentials published by a second instance during verification', async () => {
    gateway()
    const initial = new EchoFlowApiService()
    await initial.setCredential('main', session)
    const start = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fetch = globalThis.fetch
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (new Headers(init?.headers).get('cookie') === 'session=slow') {
        start.resolve()
        await release.promise
      }
      return fetch(url, init)
    })
    const pending = initial.setCredential('main', { ...session, cookie: 'session=slow' })
    await start.promise
    const current = new EchoFlowApiService()
    try {
      await current.setCredential('main', { ...session, userId: '8', cookie: 'session=new' })
    } finally {
      release.resolve()
    }
    await expect(pending).rejects.toMatchObject({ code: 'grant_changed' })
    expect(await current.getAccount()).toMatchObject({ userId: '8', live: true })
  })

  test('an in-flight issuance cannot write across another instance renewing the same account', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', session)
    const start = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    station.create = async () => {
      start.resolve()
      return reply.promise
    }
    const pending = prepare(service)
    await start.promise
    const current = new EchoFlowApiService()
    try {
      await current.setCredential('main', { ...session, cookie: 'session=renewed' })
    } finally {
      reply.resolve(Response.json({ success: true, data: { id: 99, key: 'sk-obsolete' } }))
    }
    await expect(pending).rejects.toMatchObject({ code: 'grant_changed' })
    expect(await readAccountFile()).not.toContain('sk-obsolete')
    expect(await current.hasPendingDeviceToken('main', '7')).toBe(true)
    await expect(prepare(current)).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(station.posts).toBe(1)
  })

  test('another instance switching away and back invalidates the old session before reservation', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', session)
    const other = new EchoFlowApiService()
    const refresh = service.refreshAccount.bind(service)
    const pause = spyOn(service, 'refreshAccount').mockImplementation(async (...args) => {
      const snapshot = await refresh(...args)
      await other.setCredential('main', { ...session, userId: '8', cookie: 'session=other' })
      await other.setCredential('main', { ...session, cookie: 'session=renewed' })
      await other.refreshAccount()
      return snapshot
    })
    try {
      await expect(prepare(service)).rejects.toMatchObject({ code: 'grant_changed' })
    } finally {
      pause.mockRestore()
    }
    expect(station.posts).toBe(0)
    expect((await prepare(other)).id).toBe('99')
  })

  test('a temporary failure persisting a one-time response retries only the local save', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    let failed = false
    const writeFile = fs.writeFile
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (!failed && String(args[1]).includes('sk-issued1234')) {
        failed = true
        throw new Error('temporary fixture failure')
      }
      await writeFile(...args)
    })
    try {
      await expect(prepare(service)).resolves.toMatchObject({ id: '99' })
    } finally {
      write.mockRestore()
    }
    expect(failed).toBe(true)
    expect((await prepare(new EchoFlowApiService())).key).toBe('sk-issued1234')
    expect(station.posts).toBe(1)
  })

  test('a key-only receipt survives switching owners and is recovered only by the original login', async () => {
    const station = gateway()
    const service = new EchoFlowApiService()
    await service.setCredential('main', session)
    station.create = async () => Response.json({ success: true, data: 'sk-issued1234' })
    await expect(prepare(service)).rejects.toMatchObject({ code: 'token_list_failed' })
    await service.setCredential('main', { ...session, userId: '8', cookie: 'session=other' })
    expect((await service.getAccount())?.tokens).toBeUndefined()
    await expect(service.selectAccountToken('main', 'created:' + deviceTokenName())).rejects.toThrow()
    station.rows = [{ id: 99, name: deviceTokenName(), key: 'sk-****1234', key_tail: '1234' }]
    const reopened = new EchoFlowApiService()
    await reopened.setCredential('main', { ...session, cookie: 'session=renewed' })
    await expect(prepare(reopened)).resolves.toMatchObject({ id: '99', key: 'sk-issued1234' })
    expect(station.posts).toBe(1)
  })
})

describe('EchoFlowApiService stage 4B token binding, health and batch management', () => {
  const credential = { kind: 'token' as const, userId: '7', managementToken: 'mgmt-token-xyz' }

  function stubWithTokens(tokens: unknown[], overrides?: (url: string, init?: RequestInit) => Response | undefined) {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      const custom = overrides?.(url, init)
      if (custom) return custom
      if (url.endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7, username: 'u', quota: 500_000 } })
      if (url.endsWith('/api/status')) return Response.json({ success: true, data: {} })
      if (url.endsWith('/api/token/') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string }
        return Response.json({ success: true, data: { id: 99, name: body.name, key: 'sk-new-device-key-123456' } })
      }
      if (url.includes('/api/token/?')) {
        return Response.json({ success: true, data: { items: tokens, total: tokens.length } })
      }
      return Response.json({ success: true })
    }))
    return calls
  }

  test('classifies token key health valid / invalid / unknown', async () => {
    let mode = 'valid'
    globalThis.fetch = offlineFetch(mock(async () => {
      if (mode === 'valid') return Response.json({ success: true, data: { name: 'desk' } })
      if (mode === '401') return Response.json({ message: 'unauthorized' }, { status: 401 })
      if (mode === '403') return Response.json({ message: 'forbidden' }, { status: 403 })
      if (mode === '500') return Response.json({ message: 'boom' }, { status: 500 })
      if (mode === '429') return Response.json({ message: 'rate limit' }, { status: 429 })
      if (mode === 'network') throw new Error('offline')
      return Response.json({ success: false, message: 'token is invalid' })
    }))
    const service = new EchoFlowApiService()
    expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('valid')
    mode = '401'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('invalid')
    mode = '403'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('invalid')
    mode = '500'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('unknown')
    mode = '429'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('unknown')
    mode = 'network'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('unknown')
    mode = 'envelope'; expect(await service.probeTokenKeyHealth('main', 'sk-abc')).toBe('invalid')
  })

  test('reuses unknown health without creating or deleting', async () => {
    const tokens = [
      { id: 11, name: 'user-own-key', status: '1', key: 'sk-stored-user-key-123456' },
      { id: 12, name: deviceTokenName(), status: '1', key: 'sk-stored-device-key-123456' },
    ]
    let unknownProbes = 0
    const calls = stubWithTokens(tokens, (url) => {
      if (url.endsWith('/api/usage/token/')) { unknownProbes++; return Response.json({ message: 'down' }, { status: 500 }) }
      return undefined
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const reused = await service.getOrPrepareDeviceToken('main', { createIfNeeded: true })
    expect(unknownProbes).toBe(1)
    expect(calls.filter(c => c.init?.method === 'POST')).toHaveLength(0)
    expect(calls.filter(c => c.init?.method === 'DELETE')).toHaveLength(0)
    expect(reused.id).toBe('12')
  })

  test('creates device-named key only when all known keys are invalid and never deletes current or non-prefix keys', async () => {
    const tokens = [
      { id: 11, name: 'user-key', status: '1' },
      { id: 12, name: `${'echoflow-desktop-'}${'a1b2c3'}-stale`, status: '2' },
    ]
    const devicePrefixName = (await import('./echoflowApiService.js')).deviceTokenName()
    tokens.push({ id: 13, name: devicePrefixName + '-old', status: '2' })
    const calls: { url: string; method: string }[] = []
    let createdDone = false
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/api/usage/token/')) return Response.json({ message: 'unauthorized' }, { status: 401 })
      if (url.endsWith('/api/token/') && method === 'POST') {
        createdDone = true
        return Response.json({ success: true, data: { id: 14, key: 'sk-fresh-device-key-abcdefgh' } })
      }
      if (url.endsWith('/api/token/13') && method === 'DELETE') return Response.json({ success: true })
      if (url.endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7 } })
      if (url.includes('/api/token/?')) {
        const items = createdDone
          ? [...tokens, { id: 14, name: devicePrefixName, key: '', status: '1' }]
          : tokens
        return Response.json({ success: true, data: { items, total: items.length } })
      }
      return Response.json({ success: true, data: {} })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const created = await service.getOrPrepareDeviceToken('main', { createIfNeeded: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(created.key).toBe('sk-fresh-device-key-abcdefgh')
    const posts = calls.filter(c => c.method === 'POST' && c.url.endsWith('/api/token/'))
    expect(posts).toHaveLength(1)
    const deletes = calls.filter(c => c.method === 'DELETE')
    expect(deletes.every(d => d.url.endsWith('/api/token/13'))).toBe(true)
    expect(deletes.some(d => d.url.includes('/14') || d.url.includes('/11'))).toBe(false)
  })

  test('an interrupted create is reserved before POST and reopening can recover only that application key', async () => {
    const rows: { id: number; name: string; key: string }[] = [
      { id: 8, name: deviceTokenName(), key: 'sk-****0000' },
    ]
    const issued = Promise.withResolvers<string>()
    const release = Promise.withResolvers<Response>()
    let posts = 0
    globalThis.fetch = offlineFetch(async (input, init) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/api/user/self') return Response.json({ success: true, data: { id: 7 } })
      if (pathname === '/api/token/' && init?.method === 'POST') {
        if (++posts > 1) return new Response(null, { status: 502 })
        issued.resolve(JSON.parse(String(init.body)).name)
        return release.promise
      }
      return Response.json({ success: true, data: { items: rows } })
    })
    const first = new EchoFlowApiService()
    await first.setCredential('main', credential)
    const pending = first.getOrPrepareDeviceToken('main', { createIfNeeded: true })
    const name = await issued.promise
    try {
      expect(name).not.toBe(deviceTokenName())
      const interrupted = JSON.parse(await readAccountFile())
      expect(interrupted.accounts.main.pendingDeviceToken).toBe(name)
      const reopened = new EchoFlowApiService()
      await expect(reopened.getOrPrepareDeviceToken('main', { createIfNeeded: true }))
        .rejects.toMatchObject({ code: 'token_unavailable' })
      expect(posts).toBe(1)
      rows.push({ id: 9, name, key: 'sk-****ored' })
      await expect(reopened.getOrPrepareDeviceToken('main', { createIfNeeded: true }))
        .rejects.toMatchObject({ code: 'token_unavailable' })
      expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(true)
      rows[1]!.key = 'sk-recovered'
      await expect(reopened.getOrPrepareDeviceToken('main', { createIfNeeded: true }))
        .resolves.toMatchObject({ id: '9', name, key: 'sk-recovered' })
      expect(JSON.parse(await readAccountFile()).accounts.main).not.toHaveProperty('pendingDeviceToken')
      expect(posts).toBe(1)
    } finally {
      release.resolve(new Response(null, { status: 502 }))
      await pending.catch(() => {})
    }
    expect(await first.hasPendingDeviceToken('main', '7')).toBe(false)
  })

  test('an unavailable reservation file prevents an automatic POST and an explicit retry can proceed', async () => {
    const calls = stubWithTokens([])
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const writeFile = fs.writeFile
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (String(args[1]).includes('"pendingDeviceToken"')) throw new Error('fixture reservation unavailable')
      await writeFile(...args)
    })
    try {
      await expect(service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).rejects.toThrow()
      expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(0)
    } finally {
      write.mockRestore()
    }
    await expect(service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).resolves.toMatchObject({ id: '99' })
    expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(1)
  })

  test('two account services seeing the same empty list reserve exactly one automatic POST', async () => {
    const calls = stubWithTokens([])
    const one = new EchoFlowApiService()
    const two = new EchoFlowApiService()
    await one.setCredential('main', credential)
    const ready = Promise.withResolvers<void>()
    let count = 0
    const gates = [one, two].map(service => {
      const issue = service.createAccountToken.bind(service)
      return spyOn(service, 'createAccountToken').mockImplementation(async (...args) => {
        if (++count === 2) ready.resolve()
        await ready.promise
        return issue(...args)
      })
    })
    try {
      const results = await Promise.allSettled([one, two].map(service =>
        service.getOrPrepareDeviceToken('main', { userId: '7', createIfNeeded: true })))
      expect(count).toBe(2)
      expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(1)
      expect(results.some(result => result.status === 'fulfilled' && result.value.id === '99')).toBe(true)
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'token_unavailable' })
      }
      expect((await two.getOrPrepareDeviceToken('main', { createIfNeeded: true })).id).toBe('99')
      expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(1)
    } finally {
      ready.resolve()
      for (const gate of gates) gate.mockRestore()
    }
  })

  test.each(['switch', 'disconnect'])('an unresolved device issuance survives %s and stays scoped to its owner', async mode => {
    const issued: string[] = []
    globalThis.fetch = offlineFetch(async (input, init) => {
      const userId = new Headers(init?.headers).get('new-api-user') ?? ''
      const { pathname } = new URL(String(input))
      if (pathname === '/api/user/self') return Response.json({ success: true, data: { id: userId } })
      if (pathname === '/api/token/' && init?.method === 'POST') {
        issued.push(userId)
        if (userId === '7') return new Response(null, { status: 502 })
        return Response.json({ success: true, data: { id: 9, key: 'sk-other-user' } })
      }
      return Response.json({ success: true, data: { items: [] } })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await expect(service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).rejects.toThrow()
    if (mode === 'disconnect') await service.disconnectAccount('main')
    await service.bindAccount('8', 'other-account')
    expect(await service.hasPendingDeviceToken('main', '8')).toBe(false)
    expect((await service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).key).toBe('sk-other-user')
    expect(await readAccountFile()).not.toContain(credential.managementToken)
    const reopened = new EchoFlowApiService()
    await reopened.setCredential('main', credential)
    await expect(reopened.getOrPrepareDeviceToken('main', { createIfNeeded: true })).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(issued).toEqual(['7', '8'])
    expect(await reopened.hasPendingDeviceToken('main', '7')).toBe(true)
  })

  test('fails closed when device-token creation returns no usable key', async () => {
    const deviceName = (await import('./echoflowApiService.js')).deviceTokenName()
    let createdDone = false
    const calls: { url: string; method: string }[] = []
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/api/usage/token/')) return Response.json({ message: 'unauthorized' }, { status: 401 })
      if (url.endsWith('/api/token/') && method === 'POST') {
        createdDone = true
        return Response.json({ success: true, data: { id: 15, name: deviceName } })
      }
      if (url.endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7 } })
      if (url.includes('/api/token/?')) {
        const items = createdDone ? [{ id: 15, name: deviceName, key: '', status: '1' }] : []
        return Response.json({ success: true, data: { items, total: items.length } })
      }
      return Response.json({ success: true, data: {} })
    }))

    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await expect(service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).rejects.toMatchObject({
      code: 'invalid_response',
      detail: 'the gateway did not provide a usable new key; check the token list before retrying',
    })
    expect(calls.some(call => call.url.includes('/api/token/7'))).toBe(false)
  })

  test('does not delete an exact-name device token with unknown status', async () => {
    const deviceName = (await import('./echoflowApiService.js')).deviceTokenName()
    const calls: { url: string; method: string }[] = []
    let createdDone = false
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/api/usage/token/')) return Response.json({ message: 'unauthorized' }, { status: 401 })
      if (url.endsWith('/api/token/') && method === 'POST') {
        createdDone = true
        return Response.json({ success: true, data: { id: 16, name: deviceName, key: 'sk-new-device-key-abcdef' } })
      }
      if (url.endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7 } })
      if (url.includes('/api/token/?')) {
        const items = createdDone
          ? [{ id: 16, name: deviceName, key: '', status: '1' }, { id: 17, name: deviceName, key: '', status: '' }]
          : [{ id: 17, name: deviceName, key: 'sk-old-device-key-abcdef', status: '' }]
        return Response.json({ success: true, data: { items, total: items.length } })
      }
      return Response.json({ success: true, data: {} })
    }))

    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await expect(service.getOrPrepareDeviceToken('main', { createIfNeeded: true })).rejects.toMatchObject({ code: 'token_unavailable' })
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    expect(calls.some(call => call.method === 'DELETE')).toBe(false)
  })

  test('a verified same-owner bind restores a changed mask and survives a local restart', async () => {
    const rows = [{ id: 11, name: 'work', key: 'sk-original1234' }]
    const calls = stubWithTokens(rows, url => {
      if (url.endsWith('/api/token/search')) {
        return Response.json({ success: true, data: [{ id: 11, name: 'work', key_tail: '5678' }] })
      }
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    rows[0]!.key = 'sk-****5678'
    await service.refreshAccount()
    const key = 'sk-pastedFixture12345678'
    await expect(service.bindAccountTokenKey('main', '11', key, '8')).rejects.toMatchObject({ code: 'grant_changed' })
    await expect(service.bindAccountTokenKey('main', '11', 'sk-invalidFixture1234', '7'))
      .rejects.toMatchObject({ code: 'token_key_mismatch' })
    expect(await readAccountFile()).toContain('sk-original1234')
    const confirmed = await service.bindAccountTokenKey('main', '11', key, '7')
    expect(confirmed).toMatchObject({ hasKey: true, keyPreview: 'sk-****5678' })
    expect(confirmed).not.toHaveProperty('keyState')
    await service.refreshAccount()
    const reopened = new EchoFlowApiService()
    expect(await reopened.selectAccountToken('main', '11', '7')).toMatchObject({ key })
    expect(calls.filter(call => call.url.endsWith('/api/token/search'))).toHaveLength(2)
    expect(calls.some(call => call.init?.method === 'POST')).toBe(false)
  })

  test.each(['bind', 'reset'])('pending provider sync fences %s until a successful local replay after restart', async action => {
    const rows = [{ id: 11, name: deviceTokenName(), key: 'sk-****5678', status: 1 }]
    const key = 'sk-pastedFixture12345678'
    const calls = stubWithTokens(rows, url => {
      if (url.endsWith('/11/reset_key')) return Response.json({ success: true, data: key })
      if (url.endsWith('/api/token/search')) return Response.json({ success: true, data: [{ id: 11, key_tail: '5678' }] })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    if (action === 'bind') {
      await service.bindAccountTokenKey('main', '11', key, '7', true)
    } else {
      await service.resetAccountTokenKey('main', '11', '7', true)
    }
    const saved = JSON.parse(await readAccountFile()).accounts.main.tokens[0]
    expect(saved).toMatchObject({ key, pendingProviderSync: true })
    const reopened = new EchoFlowApiService()
    const [token] = (await reopened.refreshAccount()).tokens!
    expect(token).toMatchObject({ pendingProviderSync: true, hasKey: true, keyPreview: 'sk-****5678' })
    expect(hasUsableAccountKey(token!)).toBe(false)
    expect(isMaskedApplicationToken(token!)).toBe(false)
    expect(deviceTokenChoice([token!])).toEqual({ canCreate: false })
    await expect(reopened.selectAccountToken('main', '11', '7')).rejects.toMatchObject({ code: 'token_invalid' })
    await expect(reopened.getOrPrepareDeviceToken('main', { userId: '7', createIfNeeded: true }))
      .rejects.toMatchObject({ code: 'token_unavailable' })
    const before = calls.length
    const publish = mock(async (value: string) => {
      expect(value).toBe(key)
      expect((await reopened.getAccount())?.tokens?.[0]?.pendingProviderSync).toBe(true)
    })
    await expect(reopened.syncAccountTokenKey('main', '11', '8', publish)).rejects.toMatchObject({ code: 'grant_changed' })
    await expect(reopened.syncAccountTokenKey('main', '11', '7', async () => { throw new Error('provider write failed') }))
      .rejects.toThrow('provider write failed')
    expect((await reopened.getAccount())?.tokens?.[0]?.pendingProviderSync).toBe(true)
    await reopened.syncAccountTokenKey('main', '11', '7', publish)
    await reopened.syncAccountTokenKey('main', '11', '7', publish)
    expect(publish).toHaveBeenCalledTimes(1)
    expect((await reopened.selectAccountToken('main', '11', '7')).key).toBe(key)
    expect(JSON.parse(await readAccountFile()).accounts.main.tokens[0]).not.toHaveProperty('pendingProviderSync')
    expect(calls).toHaveLength(before)
    expect(calls.filter(call => call.init?.method === 'POST')).toHaveLength(action === 'reset' ? 1 : 0)
  })

  test('pending provider sync preserves the only rotated value across a stale full-key list', async () => {
    const row = { id: 11, name: 'work', key: 'sk-prior-key' }
    stubWithTokens([row], url => {
      if (url.endsWith('/11/reset_key')) return Response.json({ success: true, data: 'new-issued-key' })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.resetAccountTokenKey('main', '11', '7', true)
    await expect(service.syncAccountTokenKey('main', '11', '7', async () => { throw new Error('offline') }))
      .rejects.toThrow('offline')
    const reopened = new EchoFlowApiService()
    await reopened.refreshAccount()
    expect(JSON.parse(await readAccountFile()).accounts.main.tokens[0]).toMatchObject({
      key: 'sk-new-issued-key', pendingProviderSync: true,
    })
    row.key = 'sk-****-key'
    await reopened.refreshAccount()
    const publish = mock(async (_key: string) => {})
    await reopened.syncAccountTokenKey('main', '11', '7', publish)
    expect(publish).toHaveBeenCalledWith('sk-new-issued-key')
  })

  test('pending provider sync waits for a disabled token to be enabled and keeps conflicting masks blocked', async () => {
    const row = { id: 11, name: 'work', key: 'sk-****5678', status: 2 }
    stubWithTokens([row], url => {
      if (url.endsWith('/api/token/search')) return Response.json({ success: true, data: [row] })
    })
    const key = 'sk-pastedFixture12345678'
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const saved = await service.bindAccountTokenKey('main', '11', key, '7', true)
    expect(saved).toMatchObject({ hasKey: true, pendingProviderSync: true, status: '2' })
    expect(hasUsableAccountKey(saved)).toBe(false)
    const publish = mock(async (_key: string) => {})
    await service.syncAccountTokenKey('main', '11', '7', publish)
    row.status = 1
    row.key = 'sk-****9999'
    await service.refreshAccount()
    await service.syncAccountTokenKey('main', '11', '7', publish)
    expect(publish).not.toHaveBeenCalled()
    expect((await service.getAccount())?.tokens?.[0]).toMatchObject({ keyState: 'key_mismatch', pendingProviderSync: true })
    row.key = 'sk-****5678'
    await service.refreshAccount()
    await service.syncAccountTokenKey('main', '11', '7', publish)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith(key)
  })

  test.each(['login', 'key', 'disabled'])('pending provider sync rechecks the %s after an unlocked publish', async change => {
    const row = { id: 11, name: 'work', status: 1 }
    stubWithTokens([row], url => {
      if (url.endsWith('/api/token/search')) return Response.json({ success: true, data: [row] })
    })
    const first = 'sk-pastedFixture12345678'
    const second = 'sk-pastedFixture87654321'
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.bindAccountTokenKey('main', '11', first, '7', true)
    const sync = service.syncAccountTokenKey('main', '11', '7', async key => {
      expect(key).toBe(first)
      if (change === 'login') await service.setCredential('main', { ...credential, managementToken: 'fixture-new' })
      if (change === 'key') await service.bindAccountTokenKey('main', '11', second, '7', true)
      if (change === 'disabled') {
        row.status = 2
        await service.refreshAccount()
      }
    })
    if (change === 'disabled') await sync
    else await expect(sync).rejects.toMatchObject({ code: 'grant_changed', status: 409 })
    const stored = JSON.parse(await readAccountFile()).accounts.main.tokens[0]
    expect(stored).toMatchObject({ pendingProviderSync: true, key: change === 'key' ? second : first })
  })

  test('overlapping resets for one account and token cannot issue a second rotation while listing', async () => {
    const rows = [{ id: 11, name: 'work' }, { id: 12, name: 'separate' }]
    let resets = 0
    stubWithTokens(rows, url => {
      if (url.endsWith('/11/reset_key')) return Response.json({ success: true, data: 'issued-' + ++resets })
      if (url.endsWith('/12/reset_key')) return Response.json({ success: true, data: 'independent' })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const listed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const previous = globalThis.fetch
    let delay = true
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (delay && String(url).includes('/api/token/?')) {
        delay = false
        listed.resolve()
        await release.promise
      }
      return previous(url, init)
    })
    const first = service.resetAccountTokenKey('main', '11', '7', true)
    await listed.promise
    try {
      expect(JSON.parse(await readAccountFile()).accounts.main.tokens[0]).toMatchObject({
        key: 'sk-issued-1', pendingProviderSync: true,
      })
      for (const contender of [service, new EchoFlowApiService()]) {
        await expect(contender.resetAccountTokenKey('main', '11'))
          .rejects.toMatchObject({ code: 'token_reset_in_progress', status: 409 })
      }
      expect((await service.resetAccountTokenKey('main', '12', '7')).key).toBe('sk-independent')
      expect(resets).toBe(1)
    } finally {
      release.resolve()
      await first
    }
    expect((await first).key).toBe('sk-issued-1')
    await service.syncAccountTokenKey('main', '11', '7', async () => {})
    expect((await service.selectAccountToken('main', '11', '7')).key).toBe('sk-issued-1')
    expect((await service.resetAccountTokenKey('main', '11', '7')).key).toBe('sk-issued-2')
  })

  test('a delayed reset cannot publish its response after a newer verified binding', async () => {
    const rows = [{ id: 11, name: 'work' }]
    stubWithTokens(rows, url => {
      if (url.endsWith('/11/reset_key')) return Response.json({ success: true, data: 'first-rotation' })
      if (url.endsWith('/api/token/search')) return Response.json({ success: true, data: [{ id: 11, key_tail: '5678' }] })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const listed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const previous = globalThis.fetch
    globalThis.fetch = offlineFetch(async (url, init) => {
      if (String(url).includes('/api/token/?')) {
        listed.resolve()
        await release.promise
      }
      return previous(url, init)
    })
    const first = service.resetAccountTokenKey('main', '11', '7')
    await listed.promise
    const key = 'sk-pastedFixture12345678'
    try {
      await service.bindAccountTokenKey('main', '11', key, '7')
    } finally {
      release.resolve()
    }
    await expect(first).rejects.toMatchObject({ code: 'grant_changed', status: 409 })
    expect((await service.selectAccountToken('main', '11', '7')).key).toBe(key)
  })

  test('a bind invalidated during a temporary file write cannot replace the original key', async () => {
    stubWithTokens([{ id: 11, name: 'desk', key: 'sk-original' }], url => {
      if (url.includes('/api/token/search')) return Response.json({ success: true, data: [{ id: 11 }] })
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const before = await readAccountFile()
    const writeFile = fs.writeFile
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (String(args[0]).includes('echoflow-account.json.tmp.')) service.clearCredential('main')
    })
    try {
      await expect(service.bindAccountTokenKey('main', '11', 'sk-pastedFixture12345678'))
        .rejects.toMatchObject({ code: 'token_invalid' })
      expect(await readAccountFile()).toBe(before)
    } finally {
      write.mockRestore()
    }
  })

  test('bindAccountTokenKey validates format, sends X-Token-Search header without key in URL, and rejects mismatches', async () => {
    let searchItems: unknown[] = [{ id: 11, name: 'masked', key: '', key_tail: 'abcd' }]
    let searchStatus = 200
    const pasted = 'sk-AbCdEf1234567890_xyz-tailabcd'
    const cleanPasted = pasted.replace(/^sk-/, '')
    const calls: { url: string; headers: Headers }[] = []
    stubWithTokens([{ id: 11, name: 'masked', status: '1' }], (url) => {
      if (url.includes('/api/token/search')) {
        if (searchStatus !== 200) return Response.json({ message: 'down' }, { status: searchStatus })
        return Response.json({ success: true, data: searchItems })
      }
      return undefined
    })
    globalThis.fetch = offlineFetch(mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers })
      if (url.includes('/api/token/search')) {
        if (searchStatus !== 200) return Response.json({ message: 'down' }, { status: searchStatus })
        return Response.json({ success: true, data: searchItems })
      }
      if (url.endsWith('/api/user/self')) return Response.json({ success: true, data: { id: 7 } })
      return Response.json({ success: true, data: { items: [{ id: 11, name: 'masked', status: '1', key: '' }], total: 1 } })
    }))
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    await service.refreshAccount('main')

    await expect(service.bindAccountTokenKey('main', '11', 'too-short')).rejects.toMatchObject({ code: 'invalid_key_format' })
    searchItems = [{ id: 11, name: 'masked', key_tail: 'different' }]
    await expect(service.bindAccountTokenKey('main', '11', pasted)).rejects.toMatchObject({ code: 'token_key_mismatch' })
    searchItems = [{ id: 11, name: 'masked', key_tail: 'tailabcd' }]
    const previous = service.accountSignal('main')
    const bound = await service.bindAccountTokenKey('main', '11', pasted)
    expect(previous.aborted).toBe(true)
    expect(bound.keyPreview).toBeTruthy()
    const searchCall = calls.find(c => c.url.includes('/api/token/search'))!
    expect(searchCall.headers.get('x-token-search')).toBe(pasted)
    expect(searchCall.url).not.toContain(cleanPasted)
    expect(searchCall.url).not.toContain(pasted)

    searchItems = [{ id: 22, name: 'other', key_tail: 'tailabcd' }]
    await expect(service.bindAccountTokenKey('main', '11', pasted)).rejects.toMatchObject({ code: 'token_key_mismatch' })
    searchItems = [{ id: 11, name: 'a' }, { id: 11, name: 'b' }]
    await expect(service.bindAccountTokenKey('main', '11', pasted)).rejects.toMatchObject({ code: 'token_key_mismatch' })
    searchStatus = 503
    await expect(service.bindAccountTokenKey('main', '11', pasted)).rejects.toMatchObject({ code: 'service_unavailable' })
  })

  test('updateAccountTokens uses PUT /api/token/batch with whitelist and never PUT /api/token/', async () => {
    const puts: { url: string; body: Record<string, unknown> }[] = []
    stubWithTokens([{ id: 11, name: 'renamed', status: '1' }], (url, init) => {
      if (init?.method === 'PUT') puts.push({ url, body: JSON.parse(String(init.body)) })
      return undefined
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const tokens = await service.updateAccountTokens('main', {
      ids: ['11', '12'],
      updateFields: ['name', 'routing_priority', 'group_ids'],
      fields: { name: 'renamed', routingPriority: 'speed', groupIds: [2, 3] },
    })
    expect(puts).toHaveLength(1)
    expect(puts[0]!.url).toBe('https://api.echoflowai.cc/api/token/batch')
    expect(puts[0]!.body).toEqual({ ids: [11, 12], update_fields: ['name', 'routing_priority', 'group_ids'], name: 'renamed', routing_priority: 'speed', group_ids: [2, 3] })
    expect(tokens).toBeArray()
    await expect(service.updateAccountTokens('main', { ids: ['11'], updateFields: ['remain_quota'], fields: {} })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(service.updateAccountTokens('main', { ids: ['11'], updateFields: ['name'], fields: { name: 'x'.repeat(31) } })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(service.updateAccountTokens('main', { ids: ['11'], updateFields: ['routing_priority'], fields: { routingPriority: 'bogus' } })).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('lists groups and caches token usage with group_by=token', async () => {
    let usageCalls = 0
    stubWithTokens([], (url) => {
      if (url.endsWith('/api/user/self/groups')) {
        return Response.json({ success: true, group_ids: { default: 1, vip: 2 }, ratios: { default: 1, vip: 1.5 }, descriptions: { default: '标准' }, availability: { default: { status: 1 } }, data: { default: '默认分组', vip: '会员分组' } })
      }
      if (url.includes('/api/data/self')) {
        usageCalls++
        return Response.json({ success: true, data: [{ token_name: 'desk', quota: 100 }, { token_name: 'desk', quota: 50 }, { token_name: 'other', quota: 20 }] })
      }
      return undefined
    })
    const service = new EchoFlowApiService()
    await service.setCredential('main', credential)
    const groups = await service.listAccountGroups('main')
    expect(groups.groups.map(g => g.name).sort()).toEqual(['default', 'vip'])
    expect(groups.groups.find(g => g.name === 'default')).toMatchObject({ id: 1, ratio: 1 })
    const u1 = await service.getAccountTokenUsage('main')
    const u2 = await service.getAccountTokenUsage('main')
    expect(u1.usage.desk).toBe(150)
    expect(u2.usage).toEqual(u1.usage)
    expect(usageCalls).toBe(1)
  })
})
