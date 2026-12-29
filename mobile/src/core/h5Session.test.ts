import { expect, test } from 'bun:test'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import {
  H5_HOST_ID,
  H5_SERVER_URL_STORAGE_KEY,
  H5_TOKEN_STORAGE_KEY,
  h5CredentialValue,
  resolveH5Session,
  storedH5Token,
} from './h5Session'
import { buildSocketOptions, normalizeHostUrl } from './connection'
import { ApiClient } from './client'
import { SessionTransport } from './sessionTransport'

const lan = { origin: 'http://192.168.1.8:3456', hostname: '192.168.1.8' }
const tunnel = { origin: 'https://quiet-lake.trycloudflare.com', hostname: 'quiet-lake.trycloudflare.com' }
const loopback = { origin: 'http://127.0.0.1:3456', hostname: '127.0.0.1' }

function storage(values: Record<string, string>) {
  return { getItem: (key: string) => values[key] ?? null }
}
function probe(status: number, body: unknown = {}) {
  const calls: { url: string; init: unknown }[] = []
  const fetch = async (url: string, init: unknown) => {
    calls.push({ url, init })
    return { ok: status >= 200 && status < 300, status, json: async () => body }
  }
  return { fetch, calls }
}
const desktopToken = (origin: string, token = 'h5_token_from_desktop') =>
  storage({ [H5_SERVER_URL_STORAGE_KEY]: origin, [H5_TOKEN_STORAGE_KEY]: token })

test('a LAN page uses the token the desktop entry verified for this address, without a request', async () => {
  const { fetch, calls } = probe(500)
  const result = await resolveH5Session({ location: lan, storage: desktopToken(`${lan.origin}/`), fetch })
  if (!('host' in result)) throw new Error('expected a connection')
  expect(result.host).toEqual({ id: H5_HOST_ID, name: '这台电脑', url: lan.origin, auth: 'lan', page: true })
  expect(h5CredentialValue(result.credential)).toBe('h5_token_from_desktop')
  expect(calls).toHaveLength(0)
})

test('a token paired with another server is never sent to this one', () => {
  expect(storedH5Token(lan, desktopToken('http://192.168.1.9:3456'))).toBeNull()
  expect(storedH5Token(lan, desktopToken(lan.origin, 'bad token'))).toBeNull()
  expect(storedH5Token(lan, null)).toBeNull()
  const throwing = { getItem: () => { throw new Error('denied') } }
  expect(storedH5Token(lan, throwing)).toBeNull()
})

test('only a root pairing can open the page HTTP client and web socket', async () => {
  const { fetch, calls } = probe(403)
  const http: { path: string; paired: boolean }[] = []
  const sockets: { path: string; paired: boolean }[] = []
  async function open(values: Record<string, string>) {
    const result = await resolveH5Session({ location: lan, storage: storage(values), fetch })
    if ('entry' in result) return result.entry
    const credential = h5CredentialValue(result.credential)
    const client = new ApiClient(result.host, credential, {
      fetch: async (input, init) => {
        http.push({ path: new URL(input).pathname, paired: init.headers.Authorization === 'Bearer paired' })
        return Response.json({ sessions: [], total: 0, messages: [] })
      },
    })
    await client.listSessions()
    const opened = Promise.withResolvers<void>()
    const transport = new SessionTransport({
      client, credential, platform: 'web', sessionId: 'example',
      socketFactory: ({ url }) => {
        const target = new URL(url)
        sockets.push({ path: target.pathname, paired: target.searchParams.get('token') === 'paired' })
        opened.resolve()
        return { readyState: 0, send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null }
      },
      onState() {}, onConnection() {}, onError: opened.reject,
    })
    try {
      transport.start()
      await opened.promise
    } finally {
      transport.dispose()
    }
  }

  const legacy = { [LEGACY_STORAGE_KEY_MAP.h5ServerUrl]: lan.origin + '/other/', [LEGACY_STORAGE_KEY_MAP.h5Token]: 'paired' }
  const current = { [H5_SERVER_URL_STORAGE_KEY]: lan.origin + '/other', [H5_TOKEN_STORAGE_KEY]: 'paired' }
  const entries = [await open(current), await open(legacy)]
  expect({ probe: calls.length, http, sockets }).toEqual({ probe: 0, http: [], sockets: [] })
  expect(entries).toEqual([lan.origin + '/?reconnect=1', lan.origin + '/?reconnect=1'])

  await open({ ...current, [H5_SERVER_URL_STORAGE_KEY]: lan.origin + '///' })
  expect(http).toEqual([
    { path: '/api/sessions', paired: true },
    { path: '/api/sessions/example/messages', paired: true },
  ])
  expect(sockets).toEqual([{ path: '/ws/example', paired: true }])
  expect(calls).toHaveLength(0)
})

test('rejects a path, port, userinfo, query, fragment or non-HTTP scheme on a stored base', () => {
  for (const base of [
    lan.origin + '/other/', lan.origin + '/%2F', lan.origin + '?base=other', lan.origin + '#other',
    lan.origin + '?///', lan.origin + '#///',
    lan.origin.replace('://', '://user@'), 'blob:' + lan.origin + '/', 'http://192.168.1.8:3457',
  ]) {
    expect(storedH5Token(lan, desktopToken(base))).toBeNull()
  }
})

test('accepts intact legacy root pairs and confirmed rotations without reviving cleared or mixed pairs', () => {
  const legacy = { [LEGACY_STORAGE_KEY_MAP.h5ServerUrl]: lan.origin + '/', [LEGACY_STORAGE_KEY_MAP.h5Token]: 'old' }
  const current = { [H5_SERVER_URL_STORAGE_KEY]: lan.origin, [H5_TOKEN_STORAGE_KEY]: 'new' }
  const token = (values: Record<string, string>) => storedH5Token(lan, storage(values))
  expect(token(legacy)).toBe('old')
  expect(token({ ...legacy, [CURRENT_DESKTOP_PERSISTENCE.versionKey]: '99' })).toBeNull()
  expect(token({ ...legacy, [LEGACY_STORAGE_KEY_MAP.persistenceVersion]: '99' })).toBeNull()
  expect(token({ ...legacy, [CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + H5_TOKEN_STORAGE_KEY]: 'retry' })).toBe('old')
  for (const key of [H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY]) {
    for (const marker of ['1', 'pending', 'unknown']) {
      expect(token({ ...legacy, [CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key]: marker })).toBeNull()
    }
  }
  const other = { ...legacy, [LEGACY_STORAGE_KEY_MAP.h5ServerUrl]: lan.origin + '/other' }
  expect(token({ ...other, [H5_SERVER_URL_STORAGE_KEY]: lan.origin })).toBeNull()
  expect(token({ ...legacy, [H5_TOKEN_STORAGE_KEY]: 'new' })).toBeNull()
  expect(token({ ...other, ...current, [H5_TOKEN_STORAGE_KEY]: 'old' })).toBeNull()
  expect(token({ ...legacy, ...current })).toBeNull()
  expect(token({ ...legacy, ...current, 'agentmates-h5-confirmed-url': lan.origin })).toBe('new')
  expect(token({ ...other, ...current })).toBe('new')
})

test('a remote browser is authenticated by its device cookie on the gateway', async () => {
  const { fetch, calls } = probe(200, { authenticated: true, expiresAt: 1 })
  const result = await resolveH5Session({ location: tunnel, storage: storage({}), fetch })
  if (!('host' in result)) throw new Error('expected a connection')
  expect(result.host.auth).toBe('remote')
  expect(h5CredentialValue(result.credential)).toBe('')
  // Only a same-origin request carries the HttpOnly cookie.
  expect(calls[0]).toEqual({
    url: `${tunnel.origin}/api/public-access/session`,
    init: { credentials: 'same-origin', redirect: 'error', signal: undefined },
  })
  // The socket then goes out with no token: the cookie authenticates it.
  expect(buildSocketOptions(result.host, '', 'session-1', 'web').url).toBe(
    'wss://quiet-lake.trycloudflare.com/ws/session-1?media=ref'
  )
})

test('an unpaired remote browser goes back to remote pairing, a LAN page without a token to the token page', async () => {
  expect(await resolveH5Session({ location: tunnel, storage: storage({}), fetch: probe(200, { authenticated: false }).fetch }))
    .toEqual({ entry: `${tunnel.origin}/remote` })
  // The main server refuses the gateway's session route to browsers.
  expect(await resolveH5Session({ location: lan, storage: storage({}), fetch: probe(403).fetch }))
    .toEqual({ entry: `${lan.origin}/?reconnect=1` })
  expect(await resolveH5Session({
    location: lan,
    storage: storage({}),
    fetch: async () => { throw new TypeError('offline') },
  })).toEqual({ entry: `${lan.origin}/?reconnect=1` })
})

test('a LAN H5 reached over Tailscale or a bare host name still connects over plain http', async () => {
  // Native token connections and the H5 page both preserve explicit HTTP origins.
  for (const location of [
    { origin: 'http://100.101.102.103:3456', hostname: '100.101.102.103' },
    { origin: 'http://workstation.fixture.ts.net', hostname: 'workstation.fixture.ts.net' },
    { origin: 'http://nas:3456', hostname: 'nas' },
  ]) {
    expect(normalizeHostUrl(location.origin, 'lan')).toBe(location.origin)
    const result = await resolveH5Session({ location, storage: desktopToken(location.origin), fetch: probe(403).fetch })
    if (!('host' in result)) throw new Error('expected a connection')
    const client = new ApiClient(result.host, h5CredentialValue(result.credential), { fetch: async () => { throw new Error('unused') } })
    expect(client.host.url).toBe(location.origin)
    expect(buildSocketOptions(result.host, 'h5_token_from_desktop', 'session-1', 'web').url).toBe(
      `ws://${location.origin.slice('http://'.length)}/ws/session-1?media=ref&token=h5_token_from_desktop`
    )
  }
})

test('a page opened on the computer itself is trusted by its loopback address', async () => {
  const result = await resolveH5Session({ location: loopback, storage: storage({}), fetch: probe(403).fetch })
  if (!('host' in result)) throw new Error('expected a connection')
  expect(result.host).toMatchObject({ url: loopback.origin, auth: 'lan' })
  expect(h5CredentialValue(result.credential)).toBe('')
})
