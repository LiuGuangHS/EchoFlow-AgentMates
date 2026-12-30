// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SYNC_CATALOG_HEADER } from '../../../src/server/services/remoteHostProtocol'
import { RemoteHostManager } from './remoteHostManager'
import { RemoteHostProfiles } from './remoteHostProfiles'
import { RemoteHostFault, type HostFetch } from './remoteHostConnection'
import * as remoteLogin from './remoteHostLogin'
import { createServerPlan } from './sidecarManager'
import { setStorageWritesFrozen } from './storageMaintenance'
import type { RemoteConnection } from '../../src/lib/desktopHost/remoteHosts'

// Both Bun and Vitest must settle health-check promises between clock ticks.
async function advanceTime(milliseconds: number) {
  if (typeof vi.advanceTimersByTimeAsync === 'function') {
    await vi.advanceTimersByTimeAsync(milliseconds)
    return
  }
  for (let remaining = milliseconds; remaining > 0; remaining -= 100) {
    vi.advanceTimersByTime(Math.min(remaining, 100))
    await new Promise<void>(resolve => queueMicrotask(resolve))
  }
}


const roots: string[] = []
const managers: RemoteHostManager[] = []
const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-profiles-'))
  roots.push(dir)
  return dir
}
const cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value.split('').reverse().join('')),
  decryptString: (value: Buffer) => value.toString().split('').reverse().join(''),
}
const native = (letter: string) => 'native_' + letter.repeat(43)
const hello = (hostId: string) => ({
  protocol: 1, hostId, version: '0.9.0', deviceId: 'desktop-' + hostId, expiresAt: Date.now() + 86400000,
  platform: 'linux', directory: '/fixture/' + hostId,
  capabilities: { settings: true, login: false, im: true, extensions: false, git: true, browser: true, projects: true, localRuntimeControl: false },
  diagnostics: { headless: true, systemBrowser: true, chineseFonts: 'available' },
})
const record = (name: string) => ({
  name, baseUrl: 'https://' + name + '.test', hostId: name, expiresAt: Date.now() + 86400000, deviceId: 'desktop-' + name,
})

afterEach(() => {
  managers.splice(0).forEach(manager => manager.reset())
  roots.splice(0).forEach(dir => rmSync(dir, { force: true, recursive: true }))
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fixture(transport: HostFetch = async url => Response.json(hello(new URL(url).hostname[0]!)),
  store = new RemoteHostProfiles(directory(), cipher)) {
  const views: Array<{ origin: string; close: ReturnType<typeof vi.fn>; expired: () => void; offline: () => void }> = []
  const changed: RemoteConnection[] = []
  const local = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:8321', token: 'local-credential' }))
  const manager = new RemoteHostManager({
    store: () => store, transport, local, open: vi.fn(),
    changed: value => changed.push(value),
    view: (origin, _token, expired, offline) => {
      const close = vi.fn()
      views.push({ origin, close, expired, offline })
      return { close, resize: vi.fn() }
    },
  })
  managers.push(manager)
  const target = () => ({ id: manager.activeId, generation: manager.status().generation })
  const select = (id: string) => manager.request({ ...target(), id, action: 'switch' })
  const show = () => manager.request({ ...target(), action: 'bounds', bounds: { x: 0, y: 48, width: 600, height: 500 } })
  return { manager, views, changed, store, local, target, show, select }
}

describe('host profiles and accepted selection', () => {
  it('binds both pasted formats to the original provider, rejects replays and closes each listener', async () => {
    const completed: unknown[] = []
    const cancelled: unknown[] = []
    const fixtureHost = fixture(async (url, options) => {
      const body = options.body && JSON.parse(String(options.body))
      if (url.endsWith('/login/start')) {
        const grok = body.provider === 'grok'
        const state = 'fixture-state-for-' + body.provider
        const auth = new URL(grok ? 'https://auth.x.ai/oauth2/authorize' : 'https://claude.com/cai/oauth/authorize')
        auth.searchParams.set('state', state)
        auth.searchParams.set('redirect_uri', 'http://' + (grok ? '127.0.0.1' : 'localhost') + ':' + body.port + '/callback')
        return Response.json({ state, authorizeUrl: auth.href })
      }
      if (url.endsWith('/login/complete')) completed.push(body)
      else if (url.endsWith('/login/cancel')) cancelled.push(body)
      else {
        const response = hello('a')
        response.capabilities.login = true
        return Response.json(response)
      }
      return Response.json({ ok: true })
    })
    await fixtureHost.select(fixtureHost.store.pair(record('a'), native('a')))
    const { manager } = fixtureHost
    const grok = { ...fixtureHost.target(), provider: 'grok', attempt: 'first' } as const
    const claude = { ...fixtureHost.target(), provider: 'claude', attempt: 'second' } as const
    const first = await manager.request({ ...grok, action: 'manualLogin' })
    const second = await manager.request({ ...claude, action: 'manualLogin' })
    expect(second.loginLink).toBeDefined()
    expect(JSON.stringify(manager.status())).not.toContain('fixture-state')
    const redirect = new URL(first.loginLink!.authorizeUrl).searchParams.get('redirect_uri')!
    const callback = redirect + '?code=one%2Btwo&state=fixture-state-for-grok'
    const waiting = manager.request({ ...grok, action: 'waitLogin' })
    const other = manager.request({ ...claude, action: 'waitLogin' })
    for (const bad of [callback.replace('/callback', '/wrong'), callback.replace('127.0.0.1', 'example.test'),
      callback + '&code=two', callback + '&error=oops', 'one#fixture-state-for-claude', 'one']) {
      expect((await manager.request({ ...grok, action: 'submitLogin', callback: bad })).error).toBe('failed')
    }
    expect(completed).toEqual([])
    expect((await manager.request({ ...grok, action: 'submitLogin', callback })).error).toBeUndefined()
    expect((await waiting).error).toBeUndefined()
    expect((await manager.request({ ...grok, action: 'submitLogin', callback })).error).toBe('failed')
    await expect(fetch(redirect)).rejects.toThrow()
    await manager.request({ ...claude, action: 'submitLogin', callback: 'three#fixture-state-for-claude' })
    expect((await other).error).toBeUndefined()
    expect(completed).toEqual([{ code: 'one+two', state: 'fixture-state-for-grok' }, { code: 'three', state: 'fixture-state-for-claude' }])
    const next = await manager.request({ ...grok, action: 'manualLogin' })
    const waitingAgain = manager.request({ ...grok, action: 'waitLogin' })
    await manager.request({ ...fixtureHost.target(), action: 'cancelLogin', provider: 'grok' })
    expect((await waitingAgain).cancelled).toBe(true)
    expect(cancelled).toEqual([{ state: 'fixture-state-for-grok' }])
    await expect(fetch('http://127.0.0.1:' + next.loginLink!.port)).rejects.toThrow()
  })

  it('reports the packaged desktop version to peers when the server is launched without a version override', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    const options = { appRoot: '/fixture', desktopRoot: '/fixture/desktop', port: 3456 }
    expect(createServerPlan({ ...options, env: {} }).env.APP_VERSION).toBe(manifest.version)
    expect(createServerPlan({ ...options, env: { APP_VERSION: '1.2.3' } }).env.APP_VERSION).toBe('1.2.3')
  })

  it('migrates an old profile only after an atomic replacement, carrying unknown fields and protecting credentials', () => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    const old = JSON.stringify({
      extra: { value: 9 }, activeProfileId: 'a',
      profiles: [{ id: 'a', name: 'A', baseUrl: 'https://a.test/', token: native('a'), extra: ['kept'] }],
    })
    writeFileSync(file, old)
    let fail = true
    const store = new RemoteHostProfiles(dir, cipher, (from, to) => {
      if (fail) throw new Error('fixture: disk busy')
      renameSync(from, to)
    })
    expect(store.activeId).toBe('a')
    expect(() => store.select('local')).toThrow('disk busy')
    expect(store.activeId).toBe('a')
    expect(readFileSync(file, 'utf8')).toBe(old)
    expect(readdirSync(dir)).toEqual(['server-profiles.json'])
    fail = false
    store.select('local')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      extra: { value: 9 }, version: 1, activeProfileId: 'local',
      profiles: [{ extra: ['kept'], encryptedToken: expect.stringMatching(/^v1:safe:/) }],
    })
    expect(readFileSync(file, 'utf8')).not.toContain(native('a'))
    expect(new RemoteHostProfiles(dir, cipher).token('a')).toBe(native('a'))
  })

  it.each(['{', '{"version":5,"profiles":[]}', '{"profiles":[null]}', '{"activeProfileId":"missing","profiles":[]}'])('leaves unreadable/future settings intact (%s)', bad => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    writeFileSync(file, bad)
    expect(() => new RemoteHostProfiles(dir, cipher)).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(bad)
  })

  it.each(['hostId', 'deviceId', 'encryptedToken', 'expiresAt'])('rejects a malformed %s before writing a migrated selection', key => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    const raw = JSON.stringify({ profiles: [{ id: 'a', ...record('a'), [key]: {} }] })
    writeFileSync(file, raw)
    expect(() => new RemoteHostProfiles(dir, cipher)).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(raw)
  })

  it('retains an in-memory grant only for this launch when there is no secure backend', () => {
    const dir = directory()
    const store = new RemoteHostProfiles(dir, { ...cipher, isEncryptionAvailable: () => false })
    const id = store.pair(record('a'), native('a'))
    expect(store.token(id)).toBe(native('a'))
    expect(store.list()[0]?.sessionOnly).toBe(true)
    expect(new RemoteHostProfiles(dir, cipher).token(id)).toBeUndefined()
    expect(readFileSync(join(dir, 'server-profiles.json'), 'utf8')).not.toContain(native('a'))
    expect(() => store.pair(record('b'), 'local-credential')).toThrow()
  })

  it('does not publish changes during a desktop storage move', () => {
    const dir = directory()
    const store = new RemoteHostProfiles(dir, cipher)
    const id = store.pair(record('a'), native('a'))
    setStorageWritesFrozen(true)
    try {
      expect(() => store.select(id)).toThrow()
      expect(store.activeId).toBe('local')
      expect(new RemoteHostProfiles(dir, cipher).activeId).toBe('local')
    } finally { setStorageWritesFrozen(false) }
  })

  it('refuses a competing write without replacing the newer selection', () => {
    const dir = directory()
    const a = new RemoteHostProfiles(dir, cipher)
    const b = new RemoteHostProfiles(dir, cipher)
    a.pair(record('a'), native('a'))
    expect(() => b.pair(record('b'), native('b'))).toThrow()
    expect(b.list()).toEqual([])
    expect(new RemoteHostProfiles(dir, cipher).list().map(it => it.name)).toEqual(['a'])
  })

  it('keeps a legacy credential recoverable and allows local selection without secure storage', () => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    writeFileSync(file, JSON.stringify({
      activeProfileId: 'a', profiles: [{ ...record('a'), id: 'a', token: native('a') }],
    }))
    const store = new RemoteHostProfiles(dir, { ...cipher, isEncryptionAvailable: () => false })
    store.select('local')
    expect(store.activeId).toBe('local')
    const reopened = new RemoteHostProfiles(dir, cipher)
    expect(reopened.token('a')).toBe(native('a'))
    reopened.update('a', { name: 'Recovered' })
    expect(readFileSync(file, 'utf8')).not.toContain(native('a'))
  })

  it('keeps an unknown old credential recoverable but never uses it to authenticate a desktop', () => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    const legacy = { ...record('a'), id: 'old', token: 'unsupported-fixture', foreign: true }
    writeFileSync(file, JSON.stringify({ activeProfileId: 'old', profiles: [legacy] }))
    const store = new RemoteHostProfiles(dir, cipher)
    expect(store.token('old')).toBeUndefined()
    store.select('local')
    expect(new RemoteHostProfiles(dir, cipher).activeId).toBe('local')
    expect(JSON.parse(readFileSync(file, 'utf8')).profiles[0]).toMatchObject(legacy)
    expect(JSON.stringify(store.list())).not.toContain('unsupported-fixture')
  })

  it('does not replace the active endpoint when another approved origin reports the same identity', () => {
    const store = new RemoteHostProfiles(directory(), cipher)
    const first = store.pair(record('a'), native('a'))
    store.select(first)
    const next = store.pair({ ...record('b'), hostId: 'a' }, native('b'))
    expect(next).not.toBe(first)
    expect(store.get(store.activeId)?.baseUrl).toBe('https://a.test')
    expect(store.token(first)).toBe(native('a'))
  })
})

describe('paired workspace lifecycle', () => {
  function pairingHost(heartbeat?: () => Response) {
    const calls: Array<[string, string | null]> = []
    let approve!: (response: Response) => void
    const host = fixture(async (url, options) => {
      calls.push([url, new Headers(options.headers).get('Authorization')])
      if (heartbeat && calls.length > 1 && url === 'https://a.test/api/remote-host') return heartbeat()
      if (url.endsWith('/pair')) return Response.json({ id: 'desktop-b', claimSecret: 'claim-fixture' })
      if (url.endsWith('/claim')) return new Promise(resolve => { approve = resolve })
      return Response.json(hello(new URL(url).hostname[0]!))
    })
    const attempt = 'pair-b'
    const pair = async (origin = 'https://b.test') => {
      await host.select(host.store.pair(record('a'), native('a')))
      await host.show()
      const link = origin + '/remote#pair=' + 's'.repeat(43)
      return host.manager.request({ action: 'pair', link, name: 'New', attempt })
    }
    const claim = () => host.manager.request({ action: 'claim', attempt })
    const accept = () => approve(Response.json({
      status: 'approved', tokenType: 'Bearer', token: native('b'), deviceId: 'desktop-b', expiresAt: hello('b').expiresAt,
    }))
    return { ...host, calls, pair, claim, accept, attempt }
  }

  it.each([
    [403, 'originRejected', 'before'], [403, 'originRejected', 'after'],
    [503, 'offline', 'before'], [503, 'offline', 'after'],
  ] as const)('keeps a different pairing through heartbeat %i (%s, claim %s)', async (status, error, timing) => {
    vi.useFakeTimers()
    const host = pairingHost(() => Response.json({ error: status === 403 ? 'Origin rejected' : 'Remote access unavailable' }, { status }))
    expect((await host.pair()).pairing).toBe('pending')
    const previous = host.target()
    await advanceTime(19_000)
    const early = timing === 'before' ? host.claim() : undefined
    await advanceTime(1_500)
    expect(host.manager.status()).toMatchObject({ activeId: previous.id, error })
    expect(host.views[0]!.close).toHaveBeenCalledOnce()
    const pending = early ?? host.claim()
    expect(host.calls.filter(([url]) => url.endsWith('/claim'))).toHaveLength(1)
    host.accept()
    expect((await pending).pairing).toBe('approved')
    expect(host.manager.activeId).toBe(previous.id)
    expect(host.store.token(previous.id)).toBe(native('a'))
    expect(host.calls.filter(([url]) => url.startsWith('https://b.test/')).map(([, auth]) => auth))
      .toEqual([null, null, 'Bearer ' + native('b')])
    await advanceTime(20_500)
    expect(host.calls.filter(([url]) => url.startsWith('https://a.test/'))).toHaveLength(2)
  })

  it.each([
    [401, '{}', 'expired'], [403, '{"error":"Host capability unavailable"}', 'failed'],
    [403, 'not json', 'failed'], [403, '{"error":"Origin rejected"}' + ' '.repeat(5000), 'failed'],
  ] as const)('rejects late approval on heartbeat %i (#%#)', async (status, body, error) => {
    vi.useFakeTimers()
    const host = pairingHost(() => new Response(body, { status }))
    await host.pair()
    await advanceTime(19_000)
    const pending = host.claim()
    await advanceTime(1_500)
    expect(host.manager.status().error).toBe(error)
    host.accept()
    expect((await pending).pairing).toBeUndefined()
    expect(host.store.list()).toHaveLength(1)
  })

  it('retires same-address pairing on a rejected origin', async () => {
    vi.useFakeTimers()
    const host = pairingHost(() => Response.json({ error: 'Origin rejected' }, { status: 403 }))
    await host.pair('https://a.test')
    await advanceTime(20_500)
    expect((await host.claim()).error).toBe('failed')
    expect(host.calls.some(([url]) => url.endsWith('/claim'))).toBe(false)
  })

  it('cannot save a superseded approval after an origin change', async () => {
    vi.useFakeTimers()
    const host = pairingHost(() => Response.json({ error: 'Origin rejected' }, { status: 403 }))
    await host.pair()
    await advanceTime(19_000)
    const pending = host.claim()
    await advanceTime(1_500)
    const link = 'https://c.test/remote#pair=' + 's'.repeat(43)
    expect((await host.manager.request({ action: 'pair', link, name: 'Replacement', attempt: 'pair-c' })).pairing).toBe('pending')
    host.accept()
    expect((await pending).pairing).toBeUndefined()
    expect(host.store.list()).toHaveLength(1)
  })

  it('keeps a new origin pending through a passive disconnect and waits for a manual switch', async () => {
    const host = pairingHost()
    expect((await host.pair()).pairing).toBe('pending')
    const oldTarget = host.target()
    host.views[0]!.offline()
    expect(host.views[0]!.close).toHaveBeenCalledOnce()
    expect(host.manager.status()).toMatchObject({ activeId: oldTarget.id, error: 'offline' })
    expect((await host.manager.request({ ...oldTarget, action: 'workspace' })).error).toBe('failed')
    const pending = host.claim()
    expect((await host.claim()).error).toBe('failed')
    expect(host.calls.filter(([url]) => url.endsWith('/claim'))).toHaveLength(1)
    host.accept()
    expect((await pending).pairing).toBe('approved')
    expect(host.manager.activeId).toBe(oldTarget.id)
    const next = host.store.list().find(profile => profile.baseUrl === 'https://b.test')!
    expect((await host.select(next.id)).connection.hello?.hostId).toBe('b')
    expect(host.calls.filter(([url]) => new URL(url).origin === next.baseUrl).map(([, auth]) => auth))
      .toEqual([null, null, 'Bearer ' + native('b'), 'Bearer ' + native('b')])
  })

  it.each(['cancel', 'switch', 'revoke', 'expire'])('discards a late approval after %s', async reason => {
    vi.useFakeTimers()
    const host = pairingHost()
    await host.pair()
    const pending = host.claim()
    if (reason === 'cancel') await host.manager.request({ action: 'cancelPair', attempt: host.attempt })
    if (reason === 'switch') await host.select('local')
    if (reason === 'revoke') host.views[0]!.expired()
    if (reason === 'expire') await advanceTime(300_001)
    host.accept()
    expect((await pending).pairing).toBeUndefined()
    expect(host.store.list().map(profile => profile.name)).toEqual(['a'])
    expect(host.calls.filter(([url]) => url === 'https://b.test/api/remote-host')).toHaveLength(0)
    expect((await host.claim()).error).toBe('failed')
  })

  it('retires a rejected claim instead of letting a later click accept it', async () => {
    const host = fixture(async url => url.endsWith('/pair')
      ? Response.json({ id: 'desktop-b', claimSecret: 'claim-fixture' })
      : Response.json({ status: 'rejected' }))
    const link = 'https://b.test/remote#pair=' + 's'.repeat(43)
    await host.manager.request({ action: 'pair', link, name: 'New', attempt: 'b' })
    const claim = () => host.manager.request({ action: 'claim', attempt: 'b' })
    expect((await claim()).error).toBe('expired')
    expect((await claim()).error).toBe('failed')
    expect(host.store.list()).toEqual([])
  })

  it('renames without reconnecting and rebinds only the explicitly paired origin', async () => {
    const calls: [string, string | null][] = []
    let key = 'b'
    const host = fixture(async (url, options) => {
      const origin = new URL(url).origin
      const authorization = new Headers(options.headers).get('Authorization')
      calls.push([origin, authorization])
      if (url.endsWith('/pair')) return Response.json({ id: 'desktop-' + key, claimSecret: 'fixture-claim' })
      if (url.endsWith('/claim')) return Response.json({
        status: 'approved', tokenType: 'Bearer', token: native(key), deviceId: 'desktop-' + key, expiresAt: hello(key).expiresAt,
      })
      return Response.json({ ...hello(authorization === 'Bearer ' + native('a') ? 'a' : key), hostId: 'a' })
    })
    const original = host.store.pair(record('a'), native('a'))
    await host.select(original)
    await host.show()
    const before = host.target()
    await host.manager.request({ action: 'rename', ...before, name: 'Home' })
    expect(host.store.get(original)?.name).toBe('Home')
    expect(calls).toHaveLength(1)
    const pair = async (origin: string) => {
      const attempt = 'request-' + key
      const link = origin + '/remote#pair=' + 's'.repeat(43)
      await host.manager.request({ action: 'pair', link, name: 'Home', attempt })
      expect((await host.manager.request({ action: 'claim', attempt })).pairing).toBe('approved')
    }
    await pair('https://a.test')
    expect(host.views[0]!.close).toHaveBeenCalledOnce()
    expect(host.target().generation).toBeGreaterThan(before.generation)
    expect(host.manager.status().hello?.deviceId).toBe('desktop-b')
    await host.show()
    key = 'c'
    await pair('https://c.test')
    expect(host.manager.activeId).toBe(original)
    expect(host.views[1]!.close).not.toHaveBeenCalled()
    const replacement = host.store.list().find(profile => profile.baseUrl === 'https://c.test')!
    await host.select(replacement.id)
    host.views[1]!.expired()
    expect(host.views[1]!.close).toHaveBeenCalledOnce()
    expect(host.manager.status().hello?.deviceId).toBe('desktop-c')
    expect(calls.filter(([origin]) => origin === 'https://c.test').map(([, auth]) => auth))
      .toEqual([null, null, 'Bearer ' + native('c'), 'Bearer ' + native('c')])
  })

  it('orders handshake snapshots and immediately tears down a view on a revoked API response', async () => {
    const f = fixture(async url => url.endsWith('/workspace') ? new Response(null, { status: 401 }) : Response.json(hello('a')))
    const id = f.store.pair(record('a'), native('a'))
    await f.select(id)
    expect(f.changed[1]!.revision).toBeGreaterThan(f.changed[0]!.revision)
    await f.show()
    const response = await f.manager.request({ action: 'workspace', ...f.target() })
    expect(response.connection.error).toBe('expired')
    expect(response.connection.hello).toBeUndefined()
    expect(f.views[0]!.close).toHaveBeenCalledOnce()
    expect(f.manager.activeId).toBe(id)
  })
  it('persists only a claimed and authenticated pairing, keeping all pairing material in the main process', async () => {
    const link = 'https://a.test/remote#pair=' + 's'.repeat(43)
    let claims = 0
    const { manager, store, changed } = fixture(async (url, options) => {
      const headers = new Headers(options.headers)
      expect(headers.get('Origin')).toBe('https://a.test')
      expect(options.redirect).toBe('error')
      expect(url).not.toContain('#')
      if (url.endsWith('/pair')) {
        expect(headers.has('Authorization')).toBe(false)
        expect(JSON.parse(String(options.body))).toMatchObject({ name: 'EchoFlow AgentMates · A', clientType: 'native', secret: 's'.repeat(43) })
        return Response.json({ id: 'desktop-a', claimSecret: 'private-claim' })
      }
      if (url.endsWith('/claim')) {
        if (!claims++) return Response.json({ status: 'pending' })
        return Response.json({ status: 'approved', tokenType: 'Bearer', token: native('a'), deviceId: 'desktop-a', expiresAt: hello('a').expiresAt })
      }
      expect(headers.get('Authorization')).toBe('Bearer ' + native('a'))
      return Response.json({ ...hello('a'), token: 'secret-response' })
    })
    await manager.request({ action: 'pair', link, name: 'A', attempt: 'request1' })
    expect((await manager.request({ action: 'claim', attempt: 'request1' })).pairing).toBe('pending')
    expect(store.list()).toHaveLength(0)
    const claimed = await manager.request({ action: 'claim', attempt: 'request1' })
    expect(claimed.pairing).toBe('approved')
    expect(store.list()).toHaveLength(1)
    expect(store.activeId).toBe('local')
    expect(JSON.stringify({ claimed, changed })).not.toMatch(/native_|private-claim|secret-response|#pair/)
  })

  it('negotiates IM selection and posts only platform IDs to the dedicated endpoint', async () => {
    const posts: unknown[] = []
    const host = hello('a')
    const fixtureHost = fixture(async (address, options) => {
      if (address.endsWith('/im/select')) {
        posts.push(JSON.parse(String(options.body)))
        return Response.json({ running: [], states: { slack: 'connecting' } })
      }
      if (address.endsWith('/im')) return Response.json({ running: [], states: {}, configured: ['wechat', 'slack'], token: 'private' })
      return Response.json({ ...host, capabilities: { ...host.capabilities, imControl: true, imSelection: true } })
    })
    await fixtureHost.select(fixtureHost.store.pair(record('a'), native('a')))
    const target = fixtureHost.target()
    const status = await fixtureHost.manager.request({ ...target, action: 'im' })
    expect(status.configured).toEqual(['wechat', 'slack'])
    expect(status).not.toHaveProperty('token')
    const result = await fixtureHost.manager.request({ ...target, action: 'selectIm', platforms: ['slack'] })
    expect(result.states).toEqual({ slack: 'connecting' })
    expect((await fixtureHost.manager.request({ ...target, action: 'reconnectIm', platform: 'slack' })).error).toBe('failed')
    expect(posts).toEqual([{ platforms: ['slack'] }])
  })

  it('negotiates standalone reconnect, blocks overlapping writes and returns only reported states', async () => {
    const host = hello('a')
    let respond!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { respond = resolve })
    const writes: unknown[] = []
    const client = fixture(async (address, options) => {
      if (address.endsWith('/remote-host')) {
        return Response.json({ ...host, capabilities: { ...host.capabilities, imControl: true, imReconnect: true } })
      }
      if (address.endsWith('/im')) return Response.json({ configured: ['wechat', 'slack'], running: [], states: {} })
      writes.push([address, options.method, JSON.parse(String(options.body))])
      return pending
    })
    await client.select(client.store.pair(record('a'), native('a')))
    const target = client.target()
    const request = { ...target, action: 'reconnectIm', platform: 'wechat' } as const
    expect((await client.manager.request({ ...target, action: 'im' })).configured).toEqual(['wechat', 'slack'])
    expect((await client.manager.request({ ...request, platform: 'bad' } as never)).error).toBe('failed')
    const reconnect = client.manager.request(request)
    expect((await client.manager.request(request)).error).toBe('failed')
    expect((await client.manager.request({ ...target, action: 'stopIm' })).error).toBe('failed')
    respond(Response.json({ running: ['slack'], states: { wechat: 'connecting', slack: 'online' }, token: 'private' }))
    const result = await reconnect
    expect(result).toMatchObject({ running: ['slack'], states: { wechat: 'connecting', slack: 'online' } })
    expect(result).not.toHaveProperty('token')
    expect(writes).toEqual([['https://a.test/api/remote-host/im/reconnect', 'POST', { platform: 'wechat' }]])
  })

  it.each(['timeout', 'failed', 'truncated', 'invalid'])('reconciles an unconfirmed reconnect once without replay (%s)', async reason => {
    const host = hello('a')
    const calls: string[] = []
    const client = fixture(async (address, options) => {
      if (address.endsWith('/remote-host')) {
        return Response.json({ ...host, capabilities: { ...host.capabilities, imControl: true, imReconnect: true } })
      }
      calls.push(options.method + ' ' + address)
      if (address.endsWith('/im/reconnect')) {
        if (reason === 'timeout') throw new DOMException('timed out', 'TimeoutError')
        if (reason === 'failed') return new Response(null, { status: 400 })
        if (reason === 'truncated') return new Response('{"running":')
        return Response.json({ running: ['wechat'], states: { wechat: 'unknown' } })
      }
      return Response.json({ configured: ['wechat'], running: [], states: { wechat: 'offline' }, busy: true })
    })
    await client.select(client.store.pair(record('a'), native('a')))
    const result = await client.manager.request({ ...client.target(), action: 'reconnectIm', platform: 'wechat' })
    expect(result).toMatchObject({
      imUnconfirmed: 'wechat', imBusy: true, configured: ['wechat'], running: [], states: { wechat: 'offline' },
    })
    expect(calls).toEqual(['POST https://a.test/api/remote-host/im/reconnect', 'GET https://a.test/api/remote-host/im'])
  })

  it('surfaces an unavailable readback and never repeats a timed out reconnect', async () => {
    const host = hello('a')
    const calls: string[] = []
    const client = fixture(async (address, options) => {
      if (address.endsWith('/remote-host')) {
        return Response.json({ ...host, capabilities: { ...host.capabilities, imControl: true, imReconnect: true } })
      }
      calls.push(options.method + ' ' + address)
      if (address.endsWith('/im/reconnect')) {
        const signal = options.signal!
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return new Response(null, { status: 503 })
    })
    await client.select(client.store.pair(record('a'), native('a')))
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const reconnect = client.manager.request({ ...client.target(), action: 'reconnectIm', platform: 'wechat' })
    deadline.abort(new DOMException('timeout', 'TimeoutError'))
    const result = await reconnect
    expect(result.error).toBe('offline')
    expect(result.states).toBeUndefined()
    expect(calls).toEqual(['POST https://a.test/api/remote-host/im/reconnect', 'GET https://a.test/api/remote-host/im'])
  })

  it('withdraws IM controls on denial without querying or replaying the refused write', async () => {
    vi.useFakeTimers()
    const host = hello('a')
    const capabilities = { ...host.capabilities, imControl: true, imReconnect: true }
    let finishCheck: ((response: Response) => void) | undefined
    let connected = false
    const calls: string[] = []
    const client = fixture(async address => {
      if (address.endsWith('/remote-host')) {
        if (connected) return new Promise<Response>(resolve => { finishCheck = resolve })
        connected = true
        return Response.json({ ...host, capabilities: { ...capabilities, login: true } })
      }
      calls.push(address)
      return new Response(null, { status: 403 })
    })
    await client.select(client.store.pair(record('a'), native('a')))
    await advanceTime(20_000)
    const request = { ...client.target(), action: 'reconnectIm', platform: 'wechat' } as const
    const result = await client.manager.request(request)
    expect(result.connection.hello?.capabilities.im).toBe(false)
    finishCheck!(Response.json({ ...host, capabilities }))
    await advanceTime(1000)
    expect(client.manager.status().hello?.capabilities).toMatchObject({ im: false, login: false })
    expect((await client.manager.request(request)).error).toBe('failed')
    expect(calls).toEqual(['https://a.test/api/remote-host/im/reconnect'])
  })

  it('drops a late reconnect across capability withdrawal and restoration on the same host', async () => {
    vi.useFakeTimers()
    const host = hello('a')
    let supported = true
    let respond!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { respond = resolve })
    const calls: string[] = []
    let signal: AbortSignal | undefined
    const client = fixture(async (address, options) => {
      if (address.endsWith('/remote-host')) {
        return Response.json({ ...host, capabilities: { ...host.capabilities, imControl: true, imReconnect: supported } })
      }
      calls.push(address)
      signal = options.signal!
      return pending
    })
    await client.select(client.store.pair(record('a'), native('a')))
    const request = { ...client.target(), action: 'reconnectIm', platform: 'wechat' } as const
    const reconnect = client.manager.request(request)
    supported = false
    await advanceTime(20_000)
    expect(signal?.aborted).toBe(true)
    expect((await client.manager.request(request)).error).toBe('failed')
    supported = true
    await advanceTime(20_000)
    respond(Response.json({ running: ['wechat'], states: { wechat: 'online' } }))
    const result = await reconnect
    expect(result.cancelled).toBe(true)
    expect(result.states).toBeUndefined()
    expect(calls).toEqual(['https://a.test/api/remote-host/im/reconnect'])
  })

  it('isolates the same session name across two hosts, ignores late receipts, and closes the old view before exposing the next one', async () => {
    let reply!: (result: Response) => void
    const calls: string[] = []
    const f = fixture(async (address, options) => {
      const host = new URL(address).hostname[0]!
      expect(new Headers(options.headers).get('Authorization')).toBe('Bearer ' + native(host))
      calls.push(address)
      if (address.endsWith('/im/restart')) return new Promise(resolve => { reply = resolve })
      return Response.json(hello(host))
    })
    const a = f.store.pair(record('a'), native('a'))
    const b = f.store.pair(record('b'), native('b'))
    await f.select(a)
    await f.show()
    const before = f.target()
    const old = f.manager.request({ action: 'restartIm', ...before })
    await f.select(b)
    expect(f.views[0]?.close).toHaveBeenCalledOnce()
    await f.show()
    f.views[0]!.expired()
    reply(Response.json({ running: ['feishu'], sessionId: 'same' }))
    expect((await old).running).toBeUndefined()
    expect((await f.manager.request({ action: 'bounds', ...before, bounds: null })).error).toBe('failed')
    expect(f.manager.status().hello?.hostId).toBe('b')
    expect(f.views.map(view => view.origin)).toEqual(['https://a.test', 'https://b.test'])
    expect(calls.filter(url => url.endsWith('/im/restart'))).toEqual(['https://a.test/api/remote-host/im/restart'])
    f.views[1]!.expired()
    expect(f.manager.status()).toMatchObject({ activeId: b, error: 'expired' })
    expect(f.views[1]!.close).toHaveBeenCalledOnce()
    expect(f.local).not.toHaveBeenCalled()
  })

  it('returns to local immediately during an unresponsive handshake and drops the delayed connection', async () => {
    let reply!: (result: Response) => void
    const f = fixture(() => new Promise(resolve => { reply = resolve }))
    const id = f.store.pair(record('a'), native('a'))
    const pending = f.select(id)
    await f.select('local')
    expect(f.manager.activeId).toBe('local')
    reply(Response.json(hello('a')))
    await pending
    expect(f.manager.status().hello).toBeUndefined()
    expect(f.local).not.toHaveBeenCalled()
    expect(f.views).toHaveLength(0)
  })

  it('fails closed when the origin changes identity or advertises local runtime authority', async () => {
    for (const bad of [hello('b'), { ...hello('a'), capabilities: { localRuntimeControl: true } }, { ...hello('a'), protocol: 3 }]) {
      const f = fixture(async () => Response.json(bad))
      const id = f.store.pair(record('a'), native('a'))
      expect((await f.select(id)).connection).toMatchObject({ activeId: id, error: 'incompatible' })
      expect(f.views).toHaveLength(0)
    }
  })

  it('does not start the local runtime for a disconnected target and expires an open view at its deadline', async () => {
    vi.useFakeTimers()
    const f = fixture(async () => Response.json({ ...hello('a'), expiresAt: Date.now() + 500 }))
    const id = f.store.pair(record('a'), native('a'))
    await f.select(id)
    await f.show()
    await advanceTime(500)
    expect(f.views[0]!.close).toHaveBeenCalledOnce()
    expect(f.manager.status()).toMatchObject({ activeId: id, error: 'expired' })
    expect(f.local).not.toHaveBeenCalled()
  })

  it('honors the grant deadline even while the health check is waiting on a network response', async () => {
    vi.useFakeTimers()
    let probes = 0
    const f = fixture(async (_, init) => {
      if (++probes === 1) return Response.json({ ...hello('a'), expiresAt: Date.now() + 21_000 })
      return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('expired'))))
    })
    const id = f.store.pair(record('a'), native('a'))
    await f.select(id)
    await f.show()
    await advanceTime(21_000)
    expect(probes).toBe(2)
    expect(f.manager.status()).toMatchObject({ activeId: id, error: 'expired' })
    expect(f.views[0]?.close).toHaveBeenCalledOnce()
  })

  it('keeps MCP receipts private, retries only failed items and drops access on revocation', async () => {
    vi.useFakeTimers()
    let allowed = true
    const sent: string[] = []
    const receipt = '1f47a6a2-485a-47c2-956e-03c9088cf1b3'
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = allowed
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: ['first', 'second'].map(name => ({
        kind: 'mcp', name, data: { command: 'mcp-fixture', env: { LOG_LEVEL: 'warn' } },
      })) })
      const { name, data } = JSON.parse(String(init.body))
      sent.push(name + '-' + data.action)
      if (url.endsWith('/preview')) return Response.json({
        status: 'ready', receipt, checks: { connection: 'ok', extra: 'private' }, changes: ['env', 'private'],
      })
      expect(data).toEqual({ action: data.action, receipt, scope: 'user' })
      if (sent.length === 4) throw new RemoteHostFault('offline')
      return Response.json({ status: data.action === 'rollback' ? 'restored' : 'added' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const list = await host.manager.request({ ...host.target(), action: 'preview' })
    expect(sent).toEqual([])
    expect(JSON.stringify(list)).not.toContain('warn')
    const run = (index: number, operation: 'apply' | 'preflight' | 'rollback') => host.manager.request({
      ...host.target(), action: 'syncMcp', candidate: list.mcpChoices![index]!.id, operation,
    })
    expect((await run(0, 'apply')).error).toBe('failed')
    for (const index of [0, 1]) {
      const result = await run(index, 'preflight')
      expect(result.mcpChoice).toMatchObject({ status: 'ready', checks: { connection: 'ok' }, changes: ['env'] })
      expect(JSON.stringify(result)).not.toContain(receipt)
      expect(JSON.stringify(result)).not.toContain('private')
      expect((await run(index, 'apply')).mcpChoice?.status).toBe(index ? 'failed' : 'added')
    }
    expect((await run(1, 'apply')).mcpChoice?.status).toBe('added')
    expect((await run(1, 'rollback')).mcpChoice?.status).toBe('restored')
    allowed = false
    await advanceTime(20000)
    expect((await run(0, 'rollback')).error).toBe('failed')
    expect(sent).toEqual(['first-preflight', 'first-apply', 'second-preflight', 'second-apply', 'second-apply', 'second-rollback'])
  })

  it('exports only a confirmed skill on loopback, resumes, replaces and rolls back by candidate', async () => {
    const current = 'a'.repeat(64)
    const previous = 'b'.repeat(64)
    const sent: number[] = []
    let exports = 0
    let next = 0
    const host = fixture(async (url, init) => {
      const body = init.body && JSON.parse(String(init.body))
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = true
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: [
        { kind: 'skill', name: 'example', data: { action: 'select' } },
      ] })
      if (url.endsWith('/skill-export')) {
        exports++
        expect(url).toBe('http://127.0.0.1:8321/api/remote-host/sync/skill-export')
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer local-credential')
        expect(body).toEqual({ name: 'example', confirmed: true })
        return Response.json({ items: [0, 1].map(index => ({
          kind: 'skill', name: 'example',
          data: { action: 'upload', version: current, confirmed: true, index, count: 2, content: 'private' },
        })) })
      }
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer ' + native('a'))
      if (body.data.action === 'rollback') {
        expect(body.data).toEqual({ action: 'rollback', confirmed: true, version: previous, replace: current })
        return Response.json(url.endsWith('/preview') ? { status: 'ready' } : { status: 'added', version: previous })
      }
      if (!body.data.replace) return Response.json({ status: 'conflict', version: previous })
      expect(body.data.replace).toBe(previous)
      if (url.endsWith('/preview')) return Response.json({ status: 'ready', next })
      sent.push(body.data.index)
      if (!next) {
        next = 1
        throw new RemoteHostFault('offline')
      }
      return Response.json({ status: 'added', version: current, previous })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = await host.manager.request({ ...host.target(), action: 'preview' })
    expect(preview.choices).toEqual([])
    const candidate = preview.skills![0]!.id
    const command = { ...host.target(), action: 'syncSkill', candidate } as const
    expect((await host.manager.request({ ...command, operation: 'replace' })).error).toBe('failed')
    expect((await host.manager.request({ ...host.target(), action: 'apply', selection: [candidate] })).error).toBe('failed')
    expect(exports).toBe(0)
    const conflict = await host.manager.request({ ...command, operation: 'upload' })
    expect(conflict.skill).toMatchObject({ status: 'conflict', remoteVersion: previous.slice(0, 12) })
    expect(JSON.stringify(conflict)).not.toContain('private')
    expect(sent).toEqual([])
    expect((await host.manager.request({ ...command, operation: 'replace' })).skill?.status).toBe('failed')
    expect((await host.manager.request({ ...command, operation: 'upload' })).skill).toMatchObject({ status: 'added', rollback: true })
    expect(sent).toEqual([0, 1])
    expect((await host.manager.request({ ...command, operation: 'rollback' })).skill?.status).toBe('restored')
    expect((await host.manager.request({ ...command, operation: 'rollback' })).error).toBe('failed')
  })

  it('cancels a pending skill upload, drops remote chunks and refuses a changed retry source', async () => {
    let version = 'a'.repeat(64)
    let started!: () => void
    const pending = new Promise<void>(resolve => { started = resolve })
    const cleanup: unknown[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = true
        return Response.json(response)
      }
      const item = { kind: 'skill', name: 'fixture' }
      if (url.endsWith('/sync/export')) return Response.json({ items: [{ ...item, data: { action: 'select' } }] })
      if (url.endsWith('/skill-export')) return Response.json({ items: [{
        ...item, data: { action: 'upload', version, confirmed: true, index: 0, count: 1 },
      }] })
      if (url.endsWith('/preview')) return Response.json({ status: 'ready', next: 0 })
      const body = JSON.parse(String(init.body))
      if (body.data.action === 'cancel') {
        cleanup.push(body)
        return Response.json({ status: 'added' })
      }
      started()
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = await host.manager.request({ ...host.target(), action: 'preview' })
    const command = { ...host.target(), action: 'syncSkill', candidate: preview.skills![0]!.id } as const
    const upload = host.manager.request({ ...command, operation: 'upload' })
    await pending
    expect((await host.manager.request({ ...command, operation: 'upload' })).error).toBe('failed')
    await host.manager.request({ ...command, operation: 'cancel' })
    expect((await upload).skill?.status).toBe('failed')
    expect(cleanup).toEqual([{ kind: 'skill', name: 'fixture', data: { action: 'cancel', version } }])
    version = 'b'.repeat(64)
    expect((await host.manager.request({ ...command, operation: 'upload' })).skill?.status).toBe('changed')
  })

  it('reopens a legacy host with only version-bound outcomes, never a reusable selection or exported credentials', async () => {
    const dir = directory()
    const file = join(dir, 'server-profiles.json')
    writeFileSync(file, JSON.stringify({
      extra: { keep: true }, activeProfileId: 'a',
      profiles: [{ ...record('a'), id: 'a', token: native('a'), future: ['unknown'] }],
    }))
    const names = ['completed-config', 'unconfirmed-config', 'unstarted-config']
    const written: string[] = []
    const reads: string[] = []
    let reversed = false
    const transport: HostFetch = async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items: names.map(name => ({
        kind: 'provider', name, data: reversed ? { name, apiKey: 'fixture-secret' } : { apiKey: 'fixture-secret', name },
      })) })
      if (url.endsWith('/api/providers')) {
        reads.push(url)
        return Response.json({ providers: [{ name: names[0] }] })
      }
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      const { name } = JSON.parse(String(init.body))
      written.push(name)
      if (name === names[1]) throw new Error('lost')
      return Response.json({ status: 'added' })
    }
    const run = async () => {
      const host = fixture(transport, new RemoteHostProfiles(dir, cipher))
      await host.manager.request({ action: 'status' })
      return host
    }
    const first = await run()
    const preview = await first.manager.request({ ...first.target(), action: 'preview' })
    const selection = preview.choices!.map(choice => choice.id)
    const original = { ...first.target(), action: 'apply' as const, selection }
    await first.manager.request(original)
    first.manager.reset()
    reversed = true
    const reopened = await run()
    expect(reopened.target()).toEqual({ id: original.id, generation: original.generation })
    expect((await reopened.manager.request(original)).error).toBe('failed')
    expect(written).toEqual(names.slice(0, 2))
    const refreshed = await reopened.manager.request({ ...reopened.target(), action: 'preview' })
    expect(reads).toEqual(['https://a.test/api/providers'])
    expect(refreshed.choices?.map(choice => choice.status)).toEqual(['added', 'unknown', 'ready'])
    expect((await reopened.manager.request(original)).error).toBe('failed')
    expect(written).toEqual(names.slice(0, 2))
    const saved = readFileSync(file, 'utf8')
    expect(JSON.parse(saved)).toMatchObject({ extra: { keep: true }, profiles: [{ future: ['unknown'] }] })
    for (const secret of [...names, ...selection, 'fixture-secret', native('a')]) expect(saved).not.toContain(secret)
    expect(JSON.stringify(refreshed.connection)).not.toContain('syncResults')
    expect(readdirSync(dir)).toEqual(['server-profiles.json'])
  })

  it.each(['before', 'after'])('stops on a storage failure %s submitting and reconciles after restart', async stage => {
    const dir = directory()
    let blocked = false
    const store = new RemoteHostProfiles(dir, cipher, (from, to) => {
      if (blocked) throw new Error('disk unavailable')
      renameSync(from, to)
    })
    const writes: string[] = []
    const transport: HostFetch = async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items: ['first', 'later'].map(name => ({
        kind: 'provider', name, data: { name },
      })) })
      if (url.endsWith('/api/providers')) return Response.json({ providers: [] })
      if (url.endsWith('/sync/preview')) {
        blocked = stage === 'before'
        return Response.json({ status: 'ready' })
      }
      writes.push(JSON.parse(String(init.body)).name)
      blocked = stage === 'after'
      return Response.json({ status: 'added' })
    }
    const host = fixture(transport, store)
    await host.select(store.pair(record('a'), native('a')))
    const preview = await host.manager.request({ ...host.target(), action: 'preview' })
    const selection = preview.choices!.map(choice => choice.id)
    const batch = await host.manager.request({ ...host.target(), action: 'apply', selection })
    expect(batch.error).toBe('storage')
    expect(batch.choices?.map(choice => choice.status)).toEqual([stage === 'before' ? 'failed' : 'added', 'skipped'])
    host.manager.reset()
    const reopened = fixture(transport, new RemoteHostProfiles(dir, cipher))
    await reopened.manager.request({ action: 'status' })
    const refreshed = await reopened.manager.request({ ...reopened.target(), action: 'preview' })
    expect(refreshed.choices?.map(choice => choice.status)).toEqual([stage === 'before' ? 'ready' : 'unknown', 'ready'])
    expect(writes).toEqual(stage === 'before' ? [] : ['first'])
    expect(readdirSync(dir)).toEqual(['server-profiles.json'])
  })

  it('cancels a superseded catalog page without reusing its selections or forwarding local credentials', async () => {
    const revision = 'b'.repeat(64)
    const next = revision + ':1'
    let finish!: (response: Response) => void
    let start!: (signal: AbortSignal) => void
    const waiting = new Promise<Response>(resolve => { finish = resolve })
    const started = new Promise<AbortSignal>(resolve => { start = resolve })
    const uploaded: string[] = []
    let version = 'first'
    const host = fixture(async (url, init) => {
      const headers = new Headers(init.headers)
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) {
        const cursor = headers.get(SYNC_CATALOG_HEADER)
        if (cursor === next) {
          start(init.signal!)
          return waiting
        }
        return Response.json({
          catalog: 1, revision, total: version === 'first' ? 2 : 1,
          items: [{ kind: 'provider', name: version, data: { name: version } }],
          next: version === 'first' ? next : undefined,
        })
      }
      if (headers.get(SYNC_CATALOG_HEADER) || headers.get('Authorization') !== 'Bearer ' + native('a')) {
        throw new Error('Unexpected remote headers')
      }
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      uploaded.push(JSON.parse(String(init.body)).name)
      return Response.json({ status: 'added' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = () => host.manager.request({ ...host.target(), action: 'preview' })
    const early = preview()
    const signal = await Promise.race([started, early.then(() => undefined)])
    version = 'reselected'
    const latest = await preview()
    expect(signal?.aborted).toBe(true)
    finish(Response.json({ catalog: 1, revision, total: 2, items: [{ kind: 'provider', name: 'late', data: {} }] }))
    expect((await early).choices).toBeUndefined()
    expect(latest.choices?.map(item => item.name)).toEqual(['reselected'])
    const result = await host.manager.request({ ...host.target(), action: 'apply', selection: [latest.choices![0]!.id] })
    expect(result.choices?.[0]?.status).toBe('added')
    expect(uploaded).toEqual(['reselected'])
  })

  describe('desktop sync catalog', () => {
    const revision = 'a'.repeat(64)
    const source = { kind: 'skill', name: 'hidden', data: '# private fixture before upgrade' }
    const digest = createHash('sha256').update(source.data).digest('hex')
    const compact = { ...source, data: { action: 'file', digest } }
    // The previous desktop keyed this fixture by the entire document on host a.
    const v1Receipt = 'fb09aa1a3535c9d57335477b4b583abe4c0517c5248080069ff9c40d18138b12'
    function peer() {
      const response = hello('a')
      response.capabilities.extensions = true
      return Response.json(response)
    }

    it.each([
      ['added', 'matched', 'added'],
      ['added', 'conflict', 'conflict'],
      ['added', 'missing', 'added'],
      ['added', 'failed', 'unknown'],
      ['unknown', 'missing', 'unknown'],
      ['new', 'timeout', 'unknown'],
    ] as const)('honors a %s receipt through pagination, restart and downgrade with %s', async (saved, status, expected) => {
      const dir = directory()
      const cursors: Array<string | null> = []
      const reads: unknown[] = []
      const previews: unknown[] = []
      const writes: unknown[] = []
      const wrongHeaders: string[] = []
      let legacy = false
      let verification: string = status
      const transport: HostFetch = async (url, init) => {
        const headers = new Headers(init.headers)
        const cursor = headers.get(SYNC_CATALOG_HEADER)
        const local = new URL(url).origin === 'http://127.0.0.1:8321'
        const token = local ? 'local-credential' : native('a')
        if (headers.get('Authorization') !== 'Bearer ' + token || (cursor && !url.endsWith('/sync/export'))) {
          wrongHeaders.push(url)
        }
        if (url.endsWith('/remote-host')) return peer()
        if (url.endsWith('/sync/export')) {
          if (!local) wrongHeaders.push(url)
          cursors.push(cursor)
          if (legacy) return Response.json({ items: [source] })
          const other = { ...compact, name: 'unselected', data: { action: 'file', digest: 'b'.repeat(64) } }
          const first = cursor !== revision + ':1'
          return Response.json({
            catalog: 1, revision, total: 2, items: [first ? other : compact], next: first ? revision + ':1' : undefined,
          })
        }
        const item = JSON.parse(String(init.body))
        if (url.endsWith('/sync/skill-export')) {
          if (!local) wrongHeaders.push(url)
          reads.push(item)
          return Response.json({ item: { ...source, extra: 'local-only' } })
        }
        if (local) wrongHeaders.push(url)
        if (url.endsWith('/sync/preview')) {
          previews.push(item)
          return Response.json({ status: item.data.action === 'verify' ? verification : 'ready' })
        }
        if (!url.endsWith('/sync/apply')) throw new Error('Unexpected request')
        writes.push(item)
        verification = 'matched'
        if (status === 'timeout') throw new DOMException('Timed out', 'TimeoutError')
        return Response.json({ status: 'added' })
      }
      const open = () => fixture(transport, new RemoteHostProfiles(dir, cipher))
      const preview = async (host: ReturnType<typeof open>) => {
        const reply = await host.manager.request({ ...host.target(), action: 'preview' })
        expect(reply.choices?.map(item => item.name)).toEqual(legacy ? ['hidden'] : ['unselected', 'hidden'])
        expect(JSON.stringify(reply)).not.toContain(source.data)
        return reply.choices!.at(-1)!
      }
      const first = open()
      await first.select(first.store.pair(record('a'), native('a')))
      if (saved !== 'new') first.store.update(first.manager.activeId, { syncResults: { [v1Receipt]: saved } })
      expect((await preview(first)).status).toBe('ready')
      first.manager.reset()
      const host = open()
      await host.manager.request({ action: 'status' })
      const choice = await preview(host)
      expect(choice.status).toBe('ready')
      expect(cursors).toEqual(['1', revision + ':1', '1', revision + ':1'])
      expect({ reads, previews, writes }).toEqual({ reads: [], previews: [], writes: [] })
      const applied = await host.manager.request({ ...host.target(), action: 'apply', selection: [choice.id] })
      const verify = { ...source, data: { action: 'verify', digest } }
      const send = saved === 'new' || (saved === 'added' && status === 'missing')
      expect(previews).toEqual([...(saved === 'new' ? [] : [verify]), ...(send ? [source] : [])])
      expect(applied.choices?.[0]?.status).toBe(expected)
      if (saved === 'new') {
        host.manager.reset()
        const restarted = open()
        await restarted.manager.request({ action: 'status' })
        legacy = true
        const locked = await preview(restarted)
        expect(locked.status).toBe('unknown')
        expect((await restarted.manager.request({ ...restarted.target(), action: 'apply', selection: [locked.id] })).error).toBe('failed')
      } else {
        expect((await preview(host)).status).toBe(expected)
        legacy = true
        expect((await preview(host)).status).toBe(expected)
        verification = 'matched'
        expect((await preview(host)).status).toBe(saved)
      }
      expect(reads).toEqual([{ name: source.name, confirmed: true, digest }])
      expect(writes).toEqual(send ? [source] : [])
      expect(wrongHeaders).toEqual([])
      expect(readFileSync(join(dir, 'server-profiles.json'), 'utf8')).not.toContain(source.data)
    })

    it.each(['revision', 'short', 'repeat', 'legacy', 'malformed', 'inflated', 'extended'])('discards the entire selection on a %s continuation', async reason => {
      let pages = 0
      const host = fixture(async url => {
        if (url.endsWith('/remote-host')) return peer()
        const total = reason === 'short' || reason === 'repeat' ? 3 : 2
        const page = { catalog: 1, revision, total, items: [{ ...compact, name: 'file-' + pages }] }
        if (++pages === 1) return Response.json({ ...page, next: revision + ':1' })
        if (pages > 2) throw new Error('Repeated cursor')
        if (reason === 'legacy') return Response.json({ items: page.items })
        if (reason === 'malformed') return Response.json({ ...page, next: 'other' })
        if (reason === 'inflated') return Response.json({ ...page, total: 3, next: revision + ':2' })
        if (reason === 'extended') return Response.json({ ...page, next: revision + ':2' })
        if (reason === 'revision') return Response.json({ ...page, revision: 'c'.repeat(64) })
        return Response.json({ ...page, next: reason === 'repeat' ? revision + ':1' : undefined })
      })
      await host.select(host.store.pair(record('a'), native('a')))
      const result = await host.manager.request({ ...host.target(), action: 'preview' })
      expect(result.error).toBe('failed')
      expect(result.choices).toBeUndefined()
      expect(pages).toBe(2)
    })

    it.each(['changed', 'digest', 'wrong name', 'switch', 'cancel', 'reconnect'])('checks the confirmed file and active host before sending it on %s', async mode => {
      let start!: (signal: AbortSignal) => void
      let finish!: (response: Response) => void
      const started = new Promise<AbortSignal>(resolve => { start = resolve })
      const file = new Promise<Response>(resolve => { finish = resolve })
      const sent: string[] = []
      const host = fixture(async (url, init) => {
        if (url.endsWith('/remote-host')) return peer()
        if (url.endsWith('/sync/export')) return Response.json({ catalog: 1, revision, total: 1, items: [compact] })
        if (url.endsWith('/sync/skill-export')) {
          start(init.signal!)
          return file
        }
        sent.push(url)
        return Response.json({ status: url.endsWith('/sync/preview') ? 'ready' : 'added' })
      })
      const id = host.store.pair(record('a'), native('a'))
      await host.select(id)
      const list = await host.manager.request({ ...host.target(), action: 'preview' })
      const candidate = list.choices![0]!.id
      const apply = host.manager.request({ ...host.target(), action: 'apply', selection: [candidate] })
      const signal = await Promise.race([started, apply.then(() => undefined)])
      if (mode === 'switch') await host.select('local')
      if (mode === 'cancel') await host.manager.request({ ...host.target(), action: 'cancelSync', candidate })
      if (mode === 'reconnect') await host.manager.request({ ...host.target(), action: 'reconnect' })
      finish(Response.json(mode === 'changed' ? { changed: true } : {
        item: {
          ...source,
          name: mode === 'wrong name' ? 'other' : source.name,
          data: mode === 'digest' ? 'different' : source.data,
        },
      }))
      const result = await apply
      expect(sent).toEqual([])
      if (mode === 'switch' || mode === 'cancel' || mode === 'reconnect') expect(signal?.aborted).toBe(true)
      else expect(result.choices?.[0]?.status).toBe('changed')
      expect(host.store.get(id)?.syncResults).toBeUndefined()
    })

    it('releases a stalled local page on reconnect', async () => {
      let start!: () => void
      const reading = new Promise<void>(resolve => { start = resolve })
      const cancel = vi.fn()
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const host = fixture(async url => {
        if (url.endsWith('/remote-host')) return peer()
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { stream = controller },
          pull() { start() },
          cancel,
        }, { highWaterMark: 0 }))
      })
      await host.select(host.store.pair(record('a'), native('a')))
      const pending = host.manager.request({ ...host.target(), action: 'preview' })
      await Promise.race([reading, pending])
      await host.manager.request({ ...host.target(), action: 'reconnect' })
      if (!cancel.mock.calls.length) stream.close()
      expect((await pending).choices).toBeUndefined()
      expect(cancel).toHaveBeenCalledTimes(1)
    })
  })

  it('desktop sync negotiates version binding independently of MCP rollback under both required grants', async () => {
    const response = hello('a')
    const host = fixture(async () => Response.json(response))
    const id = host.store.pair(record('a'), native('a'))
    for (const [settings, extensions, binding, rollback] of [
      [true, true, true, false], [true, true, false, true], [false, true, true, true],
      [true, false, true, true], [true, true, 'true', true],
    ] as const) {
      Object.assign(response.capabilities, { settings, extensions, skillVersionBinding: binding, mcpAddRollback: rollback })
      const caps = (await host.select(id)).connection.hello!.capabilities
      expect(caps.skillVersionBinding).toBe(settings && extensions && binding === true ? true : undefined)
      expect(caps.mcpAddRollback).toBe(settings && extensions && rollback ? true : undefined)
    }
  })

  it('desktop sync limits an older target to explicitly chosen unversioned sources', async () => {
    const source = (name: string, source: string, version?: string) => ({
      kind: 'skill', name, data: {
        id: source + ':' + name, source, slug: name, version, installedAt: 'fixture', fileCount: 1,
        owner: source === 'clawhub' ? 'alice' : undefined,
      },
    })
    const items = [source('pin', 'clawhub', '2'), source('guide', 'skillhub', '1'), source('legacy', 'clawhub'), source('older', 'skillhub')]
    const sent: unknown[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const peer = hello('a')
        Object.assign(peer.capabilities, { extensions: true, mcpAddRollback: true })
        return Response.json(peer)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items })
      const item = JSON.parse(String(init.body))
      sent.push(item)
      if (url.endsWith('/sync/apply')) return Response.json({ status: 'added' })
      return Response.json({ status: item.data.action === 'verify' ? 'missing' : 'ready' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const { choices } = await host.manager.request({ ...host.target(), action: 'preview' })
    expect(choices).toMatchObject([
      { status: 'unsupported', manualInstall: { source: 'clawhub', skill: 'alice/pin', version: '2' } },
      { status: 'unsupported', manualInstall: { source: 'skillhub', skill: 'guide', version: '1' } },
      { status: 'ready' }, { status: 'ready' },
    ])
    const apply = (selection: string[]) => host.manager.request({ ...host.target(), action: 'apply', selection })
    for (const item of choices!.slice(0, 2)) expect((await apply([item.id])).error).toBe('failed')
    expect(sent).toEqual([])
    const result = await apply(choices!.slice(2).map(choice => choice.id))
    expect(result.choices?.map(choice => choice.status)).toEqual(['added', 'added'])
    expect(sent).toEqual([
      { kind: 'skill', name: 'legacy', data: { action: 'verify', marketId: 'clawhub:legacy', owner: 'alice' } },
      items[2], items[2], items[3], items[3],
    ])
  })

  it('desktop sync retires the versioned selection across withdrawal and restoration on the same host', async () => {
    vi.useFakeTimers()
    const peer = hello('a')
    const caps = Object.assign(peer.capabilities, { extensions: true, skillVersionBinding: true, mcpAddRollback: true })
    const writes: string[] = []
    const host = fixture(async url => {
      if (url.endsWith('/remote-host')) return Response.json(peer)
      if (url.endsWith('/sync/export')) return Response.json({ items: [{
        kind: 'skill', name: 'versioned', data: { id: 'skillhub:versioned', source: 'skillhub', version: '1' },
      }] })
      writes.push(url)
      return Response.json({ status: url.endsWith('/sync/apply') ? 'added' : 'ready' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = async () => (await host.manager.request({ ...host.target(), action: 'preview' })).choices![0]!
    const first = await preview()
    expect(first.status).toBe('ready')
    caps.skillVersionBinding = false
    await advanceTime(20_000)
    expect(host.manager.status().hello?.capabilities.mcpAddRollback).toBe(true)
    caps.skillVersionBinding = true
    await advanceTime(20_000)
    const stale = await host.manager.request({ ...host.target(), action: 'apply', selection: [first.id] })
    expect(stale.error).toBe('failed')
    expect(writes).toEqual([])
    expect((await preview()).status).toBe('ready')
  })

  it('requires an owner-aware host before copying ClawHub skills and rechecks the same author after restart', async () => {
    const dir = directory()
    const data = { id: 'clawhub:demo', source: 'clawhub', slug: 'demo', version: '2', owner: 'alice', installedAt: 'x', fileCount: 1 }
    const item = { kind: 'skill', name: 'demo', data }
    const legacy = { kind: 'skill', name: 'old', data: { ...data, id: 'clawhub:old', slug: 'old', owner: undefined } }
    const writes: unknown[] = []
    const checks: unknown[] = []
    let status = 'unsupported'
    const transport: HostFetch = async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        Object.assign(response.capabilities, { extensions: true, skillVersionBinding: true })
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: [item, legacy] })
      const request = JSON.parse(String(init.body))
      if (url.endsWith('/sync/preview')) {
        if (request.data.action !== 'verify') return Response.json({ status: 'ready' })
        checks.push(request.data)
        return Response.json({ status })
      }
      writes.push(request)
      return Response.json({ status: 'added' })
    }
    const initial = fixture(transport, new RemoteHostProfiles(dir, cipher))
    await initial.select(initial.store.pair(record('a'), native('a')))
    const copy = async () => {
      const first = await initial.manager.request({ ...initial.target(), action: 'preview' })
      expect(first.choices?.[1]?.status).toBe('unsupported')
      const result = await initial.manager.request({ ...initial.target(), action: 'apply', selection: [first.choices![0]!.id] })
      return result.choices?.[0]?.status
    }
    expect(await copy()).toBe('unsupported')
    expect(writes).toEqual([])
    status = 'missing'
    expect(await copy()).toBe('added')
    expect(writes).toEqual([item])
    initial.manager.reset()
    status = 'conflict'
    const host = fixture(transport, new RemoteHostProfiles(dir, cipher))
    await host.manager.request({ action: 'status' })
    const preview = await host.manager.request({ ...host.target(), action: 'preview' })
    expect(preview.choices?.[0]?.status).toBe('conflict')
    const check = { action: 'verify', marketId: data.id, owner: 'alice', version: '2' }
    expect(checks).toEqual([check, check, check])
    expect(writes).toEqual([item])
  })

  it('rechecks installed skills by content after restart without consulting chat suggestions or resending files', async () => {
    const dir = directory()
    const items = [
      { kind: 'skill', name: 'hidden', data: '---\nuser-invocable: false\n---\nprivate fixture' },
      { kind: 'skill', name: 'market', data: { id: 'skillhub:market', version: '2', installedAt: 'private fixture' } },
      { kind: 'skill', name: 'lost', data: '# Missing receipt' },
      { kind: 'skill', name: 'unselected', data: '# Not selected' },
    ]
    const writes: string[] = []
    const checks: unknown[] = []
    const mentions = vi.fn()
    let allowed = true
    let status = 'matched'
    const transport: HostFetch = async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        Object.assign(response.capabilities, { extensions: allowed, skillVersionBinding: allowed })
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items })
      if (url.endsWith('/api/skills/mentions')) {
        mentions()
        return Response.json({ skills: [] })
      }
      const item = JSON.parse(String(init.body))
      if (url.endsWith('/sync/preview')) {
        if (item.data.action !== 'verify') return Response.json({ status: 'ready' })
        checks.push(item)
        if (status === 'timeout') throw new DOMException('Timed out', 'TimeoutError')
        return Response.json({ status })
      }
      writes.push(item.name)
      if (item.name === 'lost') throw new Error('lost reply')
      return Response.json({ status: 'added' })
    }
    const initial = fixture(transport, new RemoteHostProfiles(dir, cipher))
    await initial.select(initial.store.pair(record('a'), native('a')))
    const first = await initial.manager.request({ ...initial.target(), action: 'preview' })
    const selection = first.choices!.slice(0, 3).map(choice => choice.id)
    const batch = await initial.manager.request({ ...initial.target(), action: 'apply', selection })
    expect(batch.choices?.map(choice => choice.status)).toEqual(['added', 'added', 'unknown'])
    initial.manager.reset()
    const host = fixture(transport, new RemoteHostProfiles(dir, cipher))
    await host.manager.request({ action: 'status' })
    const preview = async () => (await host.manager.request({ ...host.target(), action: 'preview' })).choices!
    const states = async () => (await preview()).map(choice => choice.status)
    expect(await states()).toEqual(['added', 'added', 'unknown', 'ready'])
    expect(mentions).not.toHaveBeenCalled()
    expect(checks).toEqual([
      { kind: 'skill', name: 'hidden', data: { action: 'verify', digest: expect.stringMatching(/^[a-f0-9]{64}$/) } },
      { kind: 'skill', name: 'market', data: { action: 'verify', marketId: 'skillhub:market', version: '2' } },
      { kind: 'skill', name: 'lost', data: { action: 'verify', digest: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    ])
    allowed = false
    await host.manager.request({ ...host.target(), action: 'reconnect' })
    expect(await states()).toEqual(items.map(() => 'unsupported'))
    expect(checks).toHaveLength(3)
    allowed = true
    await host.manager.request({ ...host.target(), action: 'reconnect' })
    for (status of ['unsupported', 'ready', 'timeout']) {
      expect(await states()).toEqual(['unknown', 'unknown', 'unknown', 'ready'])
    }
    status = 'conflict'
    const conflict = await preview()
    expect(conflict.map(choice => choice.status)).toEqual(['conflict', 'conflict', 'unknown', 'ready'])
    expect(conflict[2]?.sameName).toBe(true)
    expect((await host.manager.request({ ...host.target(), action: 'apply', selection: [conflict[0]!.id] })).error).toBe('failed')
    status = 'matched'
    expect(await states()).toEqual(['added', 'added', 'unknown', 'ready'])
    status = 'missing'
    const deleted = await preview()
    expect(deleted.map(choice => choice.status)).toEqual(['ready', 'ready', 'unknown', 'ready'])
    expect((await host.manager.request({ ...host.target(), action: 'apply', selection: [deleted[2]!.id] })).error).toBe('failed')
    expect(writes).toEqual(['hidden', 'market', 'lost'])
    await host.manager.request({ ...host.target(), action: 'apply', selection: [deleted[0]!.id] })
    expect(writes).toEqual(['hidden', 'market', 'lost', 'hidden'])
  })

  it('ignores a late missing-skill response after a newer preview verifies the installation', async () => {
    let finish!: (response: Response) => void
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let signal!: AbortSignal
    let checks = 0
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = true
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: [{ kind: 'skill', name: 'hidden', data: '# Fixture' }] })
      if (url.endsWith('/sync/apply')) return Response.json({ status: 'added' })
      if (JSON.parse(String(init.body)).data.action !== 'verify') return Response.json({ status: 'ready' })
      if (++checks > 1) return Response.json({ status: 'matched' })
      signal = init.signal!
      start()
      return new Promise(resolve => { finish = resolve })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = () => host.manager.request({ ...host.target(), action: 'preview' })
    const selection = [(await preview()).choices![0]!.id]
    await host.manager.request({ ...host.target(), action: 'apply', selection })
    const first = preview()
    await Promise.race([started, first])
    expect(checks).toBe(1)
    expect((await preview()).choices![0]?.status).toBe('added')
    expect(signal.aborted).toBe(true)
    finish(Response.json({ status: 'missing' }))
    expect((await first).cancelled).toBe(true)
    expect((await preview()).choices![0]?.status).toBe('added')
    expect(checks).toBe(3)
  })

  it('allows a new manual sync after a remote edit or deletion, keeps missing receipts locked and retires obsolete successes', async () => {
    const items = [
      { kind: 'settings', name: 'preferences', data: { language: 'zh' } },
      { kind: 'provider', name: 'service', data: { apiKey: 'fixture-key' } },
      { kind: 'skill', name: 'tool', data: '# Tool' },
      { kind: 'provider', name: 'lost', data: { apiKey: 'fixture-lost' } },
    ]
    const writes: string[] = []
    let changed = false
    let unavailable = false
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = true
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items })
      if (url.endsWith('/api/settings/user')) {
        if (unavailable) throw new Error('offline')
        return Response.json({ language: changed ? 'en' : 'zh' })
      }
      if (url.endsWith('/api/providers')) return Response.json({ providers: changed ? [] : [{ name: 'service' }] })
      if (url.endsWith('/sync/preview')) {
        const { data } = JSON.parse(String(init.body))
        return Response.json({ status: data.action !== 'verify' ? 'ready' : changed ? 'missing' : 'matched' })
      }
      const { name } = JSON.parse(String(init.body))
      writes.push(name)
      if (name === 'lost') throw new Error('lost')
      return Response.json({ status: 'added' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = async () => (await host.manager.request({ ...host.target(), action: 'preview' })).choices!
    const apply = (selection: string[]) => host.manager.request({ ...host.target(), action: 'apply', selection })
    await apply((await preview()).map(choice => choice.id))
    expect((await preview()).map(choice => choice.status)).toEqual(['added', 'added', 'added', 'unknown'])
    changed = true
    const fresh = await preview()
    expect(fresh.map(choice => choice.status)).toEqual(['ready', 'ready', 'ready', 'unknown'])
    expect(writes).toEqual(['preferences', 'service', 'tool', 'lost'])
    expect((await apply([fresh[3]!.id])).error).toBe('failed')
    await apply(fresh.slice(0, 3).map(choice => choice.id))
    expect(writes).toEqual(['preferences', 'service', 'tool', 'lost', 'preferences', 'service', 'tool'])
    unavailable = true
    expect((await preview()).map(choice => choice.status)).toEqual(['added', 'ready', 'ready', 'unknown'])
    items.splice(0, 3)
    await preview()
    expect(Object.values(host.store.get(host.manager.activeId)!.syncResults!)).toEqual(['unknown'])
  })

  it.each(['exact', 'padded'])('keeps partial receipts across reconnects with %s provider names and retries only reselected items', async variant => {
    const items = ['first', 'second', 'third'].map(name => ({ kind: 'provider', name, data: { apiKey: 'fixture-secret' } }))
    const written: string[] = []
    const reads: string[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello(new URL(url).hostname[0]!))
      if (url.endsWith('/sync/export')) return Response.json({ items })
      if (url.endsWith('/api/providers')) {
        reads.push(url)
        expect(init.method).toBe('GET')
        return Response.json({ providers: written.map(name => ({
          name: variant === 'padded' ? '  ' + name + ' ' : name, hasApiKey: true,
        })) })
      }
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      const { name } = JSON.parse(String(init.body))
      written.push(name)
      if (name === 'second') throw new Error('lost reply')
      return Response.json({ status: 'added' })
    })
    const original = host.store.pair(record('a'), native('a'))
    await host.select(original)
    const select = () => host.manager.request({ ...host.target(), action: 'preview' })
    const apply = (selection: string[]) => host.manager.request({ ...host.target(), action: 'apply', selection })
    const first = (await select()).choices!
    const batch = await apply(first.map(choice => choice.id))
    expect(batch.error).toBe('offline')
    expect(batch.choices?.map(choice => choice.status)).toEqual(['added', 'unknown', 'skipped'])
    expect((await apply([first[2]!.id])).error).toBe('failed')
    await host.manager.request({ ...host.target(), action: 'reconnect' })
    const again = await select()
    expect(again.choices?.map(choice => choice.status)).toEqual(['added', 'unknown', 'ready'])
    expect(again.choices![1]).toMatchObject({ sameName: true })
    expect(reads).toEqual(['https://a.test/api/providers'])
    expect(JSON.stringify([batch, again])).not.toContain('fixture-secret')
    for (const blocked of again.choices!.slice(0, 2)) expect((await apply([blocked.id])).error).toBe('failed')
    expect((await apply([again.choices![2]!.id])).choices?.[0]?.status).toBe('added')
    expect(written).toEqual(['first', 'second', 'third'])
    await host.select(host.store.pair(record('b'), native('b')))
    expect((await select()).choices?.map(choice => choice.status)).toEqual(['ready', 'ready', 'ready'])
    await host.select(original)
    items[1]!.data.apiKey = 'changed-fixture'
    expect((await select()).choices?.map(choice => choice.status)).toEqual(['added', 'ready', 'added'])
    expect(reads).toEqual(['https://a.test/api/providers', 'https://a.test/api/providers'])
  })

  it('checks all submitted settings on the target without interpreting a ready preview as a receipt', async () => {
    const data = { language: 'zh', autoQuestion: { enabled: true, timeoutMinutes: 5 } }
    let matches = false
    const writes = vi.fn()
    const host = fixture(async url => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items: [{ kind: 'settings', name: 'preferences', data }] })
      if (url.endsWith('/api/settings/user')) return Response.json({ ...data, language: matches ? 'zh' : 'en', extra: true })
      if (url.endsWith('/sync/apply')) writes()
      return Response.json({ status: 'ready' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = () => host.manager.request({ ...host.target(), action: 'preview' })
    const selection = [(await preview()).choices![0]!.id]
    const batch = await host.manager.request({ ...host.target(), action: 'apply', selection })
    expect(batch.choices?.[0]?.status).toBe('unknown')
    expect((await preview()).choices?.[0]?.status).toBe('unknown')
    matches = true
    expect((await preview()).choices?.[0]?.status).toBe('matched')
    expect(writes).toHaveBeenCalledOnce()
  })

  it.each(['gateway', 'cleanup', 'proxy', 'stale', 'wrong-status', 'storage'])('requires a current pre-dispatch receipt to retry a limited sync: %s', async reason => {
    const dir = directory()
    let blocked = false
    const store = new RemoteHostProfiles(dir, cipher, (from, to) => {
      if (blocked) throw new Error('disk unavailable')
      renameSync(from, to)
    })
    const items = ['first', 'limited', 'later'].map(name => ({ kind: 'provider', name, data: { name } }))
    const attempts: Array<string | null> = []
    const submitted: string[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items })
      if (url.endsWith('/api/providers')) return Response.json({ providers: [{ name: 'first' }] })
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      const attempt = new Headers(init.headers).get('X-EchoFlow-Sync-Attempt')
      attempts.push(attempt)
      submitted.push(JSON.parse(String(init.body)).name)
      if (attempts.length !== 2) return Response.json({ status: 'added' })
      blocked = reason === 'storage'
      const receipt = reason === 'stale' ? attempts[0] : attempt
      const body = reason === 'cleanup'
        ? new ReadableStream<Uint8Array>({ cancel() { throw new Error('Response body already closed') } })
        : JSON.stringify({ error: 'Too many requests' })
      return new Response(body, {
        status: reason === 'wrong-status' ? 503 : 429,
        headers: reason === 'proxy' || !receipt ? {} : { 'X-EchoFlow-Sync-Not-Executed': receipt },
      })
    }, store)
    await host.select(store.pair(record('a'), native('a')))
    const preview = async () => (await host.manager.request({ ...host.target(), action: 'preview' })).choices!
    const apply = (selection: string[]) => host.manager.request({ ...host.target(), action: 'apply', selection })
    const selection = (await preview()).map(choice => choice.id)
    const batch = await apply(selection)
    blocked = false
    const retry = reason === 'gateway' || reason === 'cleanup'
    expect(batch.choices?.map(choice => choice.status)).toEqual(['added', retry ? 'failed' : 'unknown', 'skipped'])
    expect(batch.error).toBe(reason === 'storage' ? 'storage' : reason === 'wrong-status' ? 'offline' : 'failed')
    expect((await apply([selection[1]!])).error).toBe('failed')
    expect(submitted).toEqual(['first', 'limited'])
    expect(attempts[0]).toBeTruthy()
    expect(attempts[1]).not.toBe(attempts[0])
    const reopened = new RemoteHostProfiles(dir, cipher)
    expect(Object.values(reopened.get(host.manager.activeId)!.syncResults!)).toEqual(retry ? ['added'] : ['added', 'unknown'])
    const next = await preview()
    expect(next.map(choice => choice.status)).toEqual(['added', retry ? 'ready' : 'unknown', 'ready'])
    const result = await apply([next[1]!.id])
    if (retry) expect(result.choices?.[0]?.status).toBe('added')
    else expect(result.error).toBe('failed')
    expect(submitted).toEqual(retry ? ['first', 'limited', 'limited'] : ['first', 'limited'])
  })

  it('distinguishes explicit rejection and a failed preflight from an unacknowledged write', async () => {
    const items = ['rejected', 'preflight', 'later'].map(name => ({ kind: 'provider', name, data: { name } }))
    const writes: string[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items })
      const { name } = JSON.parse(String(init.body))
      if (name === 'preflight') throw new Error('offline')
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      writes.push(name)
      return Response.json({ status: 'failed' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const list = await host.manager.request({ ...host.target(), action: 'preview' })
    const selection = list.choices!.map(choice => choice.id)
    const batch = await host.manager.request({ ...host.target(), action: 'apply', selection })
    expect(batch.choices?.map(choice => choice.status)).toEqual(['failed', 'failed', 'skipped'])
    expect(writes).toEqual(['rejected'])
    expect((await host.manager.request({ ...host.target(), action: 'preview' })).choices?.every(choice => choice.status === 'ready')).toBe(true)
  })

  it.each(['added', 'limited'])('cancels only the active batch and ignores a late write response: %s', async reply => {
    const items = ['first', 'second'].map(name => ({ kind: 'provider', name, data: { name } }))
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let finish!: (response: Response) => void
    const writes = vi.fn()
    let attempt: string | null = null
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) return Response.json({ items })
      if (url.endsWith('/api/providers')) return Response.json({ providers: [] })
      if (url.endsWith('/sync/preview')) return Response.json({ status: 'ready' })
      if (writes.mock.calls.length) return Response.json({ status: 'added' })
      writes()
      attempt = new Headers(init.headers).get('X-EchoFlow-Sync-Attempt')
      start()
      return new Promise(resolve => { finish = resolve })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = () => host.manager.request({ ...host.target(), action: 'preview' })
    const selection = (await preview()).choices!.map(choice => choice.id)
    const pending = host.manager.request({ ...host.target(), action: 'apply', selection })
    await started
    const cancel = (candidate: string) => host.manager.request({ ...host.target(), action: 'cancelSync', candidate })
    expect((await cancel('obsolete')).error).toBe('failed')
    await cancel(selection[0]!)
    expect(attempt).toBeTruthy()
    finish(reply === 'added' ? Response.json({ status: 'added' }) : new Response(null, {
      status: 429, headers: { 'X-EchoFlow-Sync-Not-Executed': attempt! },
    }))
    const result = await pending
    expect(result.cancelled).toBe(true)
    expect(result.choices?.map(choice => choice.status)).toEqual(['unknown', 'skipped'])
    expect(writes).toHaveBeenCalledOnce()
    expect((await preview()).choices?.map(choice => choice.status)).toEqual(['unknown', 'ready'])
  })

  it.each(['switch', 'revoke', 'expiry'])('isolates a late write after %s and only reconciles it on the original target', async reason => {
    vi.useFakeTimers()
    let allowed = true
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let finish!: (response: Response) => void
    const writes: string[] = []
    const host = fixture(async (url, init) => {
      if (url.endsWith('/remote-host')) {
        const response = hello(new URL(url).hostname[0]!)
        response.capabilities.extensions = allowed
        if (reason === 'expiry') response.expiresAt = Date.now() + 1000
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: ['early', 'late', 'next'].map(name => ({
        kind: 'skill', name, data: '# ' + name,
      })) })
      if (url.endsWith('/sync/preview')) {
        const { data, name } = JSON.parse(String(init.body))
        return Response.json({ status: data.action !== 'verify' ? 'ready' : name === 'early' ? 'matched' : 'missing' })
      }
      const { name } = JSON.parse(String(init.body))
      writes.push(name)
      if (name !== 'late') return Response.json({ status: 'added' })
      start()
      return new Promise(resolve => { finish = resolve })
    })
    const original = host.store.pair(record('a'), native('a'))
    await host.select(original)
    const preview = async () => (await host.manager.request({ ...host.target(), action: 'preview' })).choices!
    const selection = (await preview()).map(choice => choice.id)
    const pending = host.manager.request({ ...host.target(), action: 'apply', selection })
    await started
    if (reason === 'switch') {
      await host.select(host.store.pair(record('b'), native('b')))
      expect((await preview()).map(choice => choice.status)).toEqual(['ready', 'ready', 'ready'])
      await host.select(original)
    } else if (reason === 'revoke') {
      allowed = false
      await advanceTime(20_000)
      allowed = true
      await advanceTime(20_000)
    } else {
      await advanceTime(1000)
      expect(host.manager.status().error).toBe('expired')
    }
    finish(Response.json({ status: 'added' }))
    const stale = await pending
    expect(stale.cancelled).toBe(true)
    expect(stale.choices).toBeUndefined()
    expect(writes).toEqual(['early', 'late'])
    if (reason === 'expiry') return
    expect((await preview()).map(choice => choice.status)).toEqual(['added', 'unknown', 'ready'])
    expect((await host.manager.request({ ...host.target(), action: 'apply', selection })).error).toBe('failed')
  })

  it('keeps the newest export when an earlier preview finishes late', async () => {
    let finish!: (response: Response) => void
    let exports = 0
    const host = fixture(async url => {
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      if (url.endsWith('/sync/export')) {
        if (++exports === 1) return new Promise(resolve => { finish = resolve })
        return Response.json({ items: [{ kind: 'provider', name: 'new', data: {} }] })
      }
      return Response.json({ status: url.endsWith('/sync/preview') ? 'ready' : 'added' })
    })
    await host.select(host.store.pair(record('a'), native('a')))
    const preview = () => host.manager.request({ ...host.target(), action: 'preview' })
    const pending = preview()
    await Promise.resolve()
    const recent = await preview()
    finish(Response.json({ items: [{ kind: 'provider', name: 'old', data: {} }] }))
    expect((await pending).choices).toBeUndefined()
    const applied = await host.manager.request({ ...host.target(), action: 'apply', selection: [recent.choices![0]!.id] })
    expect(applied.choices?.[0]).toMatchObject({ name: 'new', status: 'added' })
  })

  it('exports only selected settings with a single-use preview, regardless of an unknown apply response', async () => {
    const sent: string[] = []
    const f = fixture(async (url, init) => {
      if (url.endsWith('/sync/export')) {
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer local-credential')
        return Response.json({ items: [
          { kind: 'provider', name: 'Test', data: { apiKey: 'local-fixture-key' } },
          { kind: 'settings', name: 'preferences', data: { language: 'zh' } },
        ] })
      }
      if (url.endsWith('/remote-host')) return Response.json(hello('a'))
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer ' + native('a'))
      sent.push(String(init.body))
      if (url.endsWith('/apply')) throw new RemoteHostFault('offline')
      return Response.json({ status: 'ready' })
    })
    const id = f.store.pair(record('a'), native('a'))
    await f.select(id)
    const result = await f.manager.request({ action: 'preview', ...f.target() })
    expect(sent).toHaveLength(0)
    expect(JSON.stringify(result)).not.toContain('local-fixture-key')
    const apply = { action: 'apply' as const, selection: [result.choices![1]!.id], ...f.target() }
    expect((await f.manager.request(apply)).error).toBe('offline')
    expect((await f.manager.request(apply)).error).toBe('failed')
    expect(sent).toHaveLength(2)
    expect(sent.join('')).not.toContain('local-fixture-key')
  })

  it('retires a selection on revocation, including a preview still in flight when the grant returns', async () => {
    vi.useFakeTimers()
    let allowed = true
    const sent: string[] = []
    let approve!: (reply: Response) => void
    const f = fixture(async url => {
      if (url.endsWith('/remote-host')) {
        const response = hello('a')
        response.capabilities.extensions = allowed
        return Response.json(response)
      }
      if (url.endsWith('/sync/export')) return Response.json({ items: [
        { kind: 'skill', name: 'fixture', data: '# Fixture' },
      ] })
      sent.push(url)
      if (url.endsWith('/sync/preview')) return new Promise(resolve => { approve = resolve })
      return Response.json({ status: 'added' })
    })
    await f.select(f.store.pair(record('a'), native('a')))
    const apply = async () => {
      const result = await f.manager.request({ ...f.target(), action: 'preview' })
      return { ...f.target(), action: 'apply' as const, selection: [result.choices![0]!.id] }
    }
    const pending = f.manager.request(await apply())
    const unused = await apply()
    allowed = false
    await advanceTime(20_000)
    expect(f.manager.status().hello?.capabilities.extensions).toBe(false)
    allowed = true
    await advanceTime(20_000)
    expect(f.manager.status().hello?.capabilities.extensions).toBe(true)
    approve(Response.json({ status: 'ready' }))
    const cancelled = await pending
    expect(cancelled.choices).toBeUndefined()
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.error).toBeUndefined()
    expect((await f.manager.request(unused)).error).toBe('failed')
    expect(sent).toEqual(['https://a.test/api/remote-host/sync/preview'])
  })

  it('cancels the pending login relay and IM request when their grants are withdrawn without switching hosts', async () => {
    vi.useFakeTimers()
    let allowed = true
    let loginSignal: AbortSignal | undefined
    let imSignal: AbortSignal | undefined
    const waitForAbort = (signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('grant withdrawn')), { once: true })
    })
    vi.spyOn(remoteLogin, 'relayRemoteLogin').mockImplementation(async (_, signal) => {
      loginSignal = signal
      await waitForAbort(signal)
    })
    const f = fixture(async (url, options) => {
      if (url.endsWith('/im')) {
        imSignal = options.signal!
        return waitForAbort(imSignal)
      }
      const response = hello('a')
      response.capabilities.login = allowed
      response.capabilities.im = allowed
      return Response.json(response)
    })
    await f.select(f.store.pair(record('a'), native('a')))
    const login = f.manager.request({ ...f.target(), action: 'login', provider: 'claude' })
    const im = f.manager.request({ ...f.target(), action: 'im' })
    allowed = false
    await advanceTime(20_000)
    expect(loginSignal?.aborted).toBe(true)
    expect(imSignal?.aborted).toBe(true)
    expect((await login).cancelled).toBe(true)
    const stopped = await im
    expect(stopped.running).toBeUndefined()
    expect(stopped.cancelled).toBe(true)
    expect(stopped.error).toBeUndefined()
    expect(f.manager.status().hello?.hostId).toBe('a')
  })
})
