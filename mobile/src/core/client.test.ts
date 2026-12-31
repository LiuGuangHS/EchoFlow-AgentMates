import { describe, expect, test } from 'bun:test'
import {
  REMOTE_HOST_HEADER, REMOTE_HOST_PROTOCOL, REMOTE_PROTOCOL_HEADER,
} from '../../../src/server/services/remoteHostProtocol'
import { ApiClient, bytesToBase64, type FetchAdapter, type FetchResponse } from './client'
import type { Host } from './types'

const lan: Host = {
  id: 'a',
  name: 'A',
  url: 'http://192.168.1.12:3456',
  auth: 'lan',
}
const remote: Host = {
  id: 'b',
  name: 'B',
  url: 'https://fixture.invalid',
  auth: 'remote',
}
const response = (
  body: unknown,
  status = 200,
  extra: Partial<FetchResponse> = {}
): FetchResponse => ({
  ok: status >= 200 && status < 300,
  status,
  url: '',
  redirected: false,
  text: async () => JSON.stringify(body),
  ...extra,
})

describe('native remote host status', () => {
  const token = 'native_' + 'x'.repeat(43)
  const sessionPath = '/api/public-access/session'
  const helloPath = '/api/remote-host'
  const imPath = '/api/remote-host/im'
  const signal = new AbortController().signal

  function fixture() {
    const expiresAt = Date.now() + 60_000
    const capabilities = { im: true, extensions: true, login: true, localRuntimeControl: false }
    const hello = {
      protocol: REMOTE_HOST_PROTOCOL, hostId: 'host-1', deviceId: 'device-1', expiresAt,
      capabilities, directory: '/private', diagnostics: { headless: true },
    }
    const replies: Record<string, FetchResponse> = {
      [sessionPath]: response({ authenticated: true, expiresAt }),
      [helloPath]: response(hello),
      [imPath]: response({ running: ['feishu', 'telegram'], configured: ['wechat'], secret: 'private' }),
    }
    const calls: { path: string; init: Parameters<FetchAdapter>[1] }[] = []
    const fetch: FetchAdapter = async (url, init) => {
      expect(new URL(url).origin).toBe(remote.url)
      const path = url.slice(remote.url.length)
      calls.push({ path, init })
      return replies[path]!
    }
    const client = new ApiClient(remote, token, { fetch })
    return { client, fetch, calls, replies, hello, capabilities, expiresAt }
  }

  test('checks the pairing first, pins the server identity and projects only granted status', async () => {
    const { client, calls, capabilities, expiresAt } = fixture()
    expect(await client.remoteHostStatus(signal)).toEqual({
      im: true, extensions: true, running: ['feishu', 'telegram'], expiresAt,
    })
    capabilities.im = false
    expect(await client.remoteHostStatus(signal)).toEqual({ im: false, extensions: true, running: [], expiresAt })
    expect(calls.map(call => call.path)).toEqual([sessionPath, helloPath, imPath, sessionPath, helloPath])
    for (const [index, { path, init }] of calls.entries()) {
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(init.redirect).toBe('error')
      expect(init.credentials).toBe('omit')
      expect(init.headers).toEqual({
        Accept: 'application/json', Authorization: 'Bearer ' + token, Origin: remote.url,
        ...(path !== sessionPath && { [REMOTE_PROTOCOL_HEADER]: String(REMOTE_HOST_PROTOCOL) }),
        ...([2, 4].includes(index) && { [REMOTE_HOST_HEADER]: 'host-1' }),
      })
    }
    expect(JSON.stringify(client)).not.toMatch(/host-1|device-1|private|native_/)
  })

  test('remote diagnostics reuse the pinned handshake and emit only the released version and bounded states', async () => {
    const { client, calls, replies, hello, expiresAt } = fixture()
    const diagnostics = { headless: true, systemBrowser: false, chineseFonts: 'missing' } as const
    replies[helloPath] = response({
      ...hello, version: '1.12.0', platform: 'private', account: 'user@fixture.invalid',
      diagnostics: { ...diagnostics, log: 'secret transcript', directory: '/private' },
    })
    expect(await client.connectionDiagnostics(signal)).toEqual({ version: '1.12.0', expiresAt, ...diagnostics })
    expect(calls.splice(0).map(call => call.path)).toEqual([sessionPath, helloPath])
    replies[helloPath] = response({
      ...hello, version: '1.12.0\nprivate', diagnostics: { headless: 'yes', systemBrowser: 1, chineseFonts: 'private' },
    })
    expect(await client.connectionDiagnostics(signal)).toEqual({ expiresAt })
    expect(calls[1].init.headers[REMOTE_HOST_HEADER]).toBe(hello.hostId)
    replies[helloPath] = response({ ...hello, deviceId: 'replaced' })
    await expect(client.connectionDiagnostics(signal)).rejects.toMatchObject({ status: 409 })
    calls.length = 0
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ status: 409 })
    expect(calls).toHaveLength(0)
  })

  test('rejects non-native authentication and invalid or expired sessions before registration', async () => {
    const { fetch, calls, replies, client } = fixture()
    for (const other of [
      new ApiClient(lan, token, { fetch }),
      new ApiClient({ ...remote, page: true }, token, { fetch }),
      new ApiClient(remote, token, { fetch, credentials: 'same-origin' }),
      new ApiClient(remote, '', { fetch }),
      new ApiClient(remote, 'native_invalid', { fetch }),
    ]) await expect(other.remoteHostStatus(signal)).rejects.toMatchObject({ code: 'INVALID_AUTH' })
    expect(calls).toHaveLength(0)
    for (const session of [
      { authenticated: false }, { authenticated: 'true' }, { authenticated: true },
      { authenticated: true, expiresAt: Date.now() - 1 }, { authenticated: true, expiresAt: 'invalid' },
    ]) {
      replies[sessionPath] = response(session)
      await expect(client.remoteHostStatus(signal)).rejects.toThrow()
      expect(calls.splice(0).map(call => call.path)).toEqual([sessionPath])
    }
  })

  test('blocks invalid handshakes and cross-origin replies before the channel read', async () => {
    const { client, calls, replies, hello, capabilities } = fixture()
    for (const patch of [
      { hostId: 'local' }, { hostId: 'bad\nheader' }, { deviceId: '' }, { deviceId: ['x'] },
      { expiresAt: Date.now() - 1 }, { expiresAt: hello.expiresAt + 1 }, { protocol: 2 },
      { capabilities: { ...capabilities, localRuntimeControl: true } },
      { capabilities: { im: true, extensions: true } },
      { capabilities: { ...capabilities, im: 1 } }, { capabilities: { ...capabilities, extensions: 'true' } },
    ]) {
      replies[helloPath] = response({ ...hello, ...patch })
      await expect(client.remoteHostStatus(signal)).rejects.toThrow()
      expect(calls.splice(0).map(call => call.path)).toEqual([sessionPath, helloPath])
    }
    replies[helloPath] = response(hello, 200, { url: 'https://other.invalid' + helloPath })
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ code: 'REDIRECT_BLOCKED' })
    expect(calls.map(call => call.path)).toEqual([sessionPath, helloPath])
  })

  test('a canceled handshake cannot pin an identity or send the channel request, even if the adapter completes', async () => {
    const { replies, calls, hello, client } = fixture()
    const controller = new AbortController()
    replies[helloPath] = response({}, 200, {
      text: async () => {
        controller.abort()
        return JSON.stringify({ ...hello, hostId: 'abandoned' })
      },
    })
    await expect(client.remoteHostStatus(controller.signal)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls.splice(0).map(call => call.path)).toEqual([sessionPath, helloPath])
    replies[helloPath] = response(hello)
    expect((await client.remoteHostStatus(signal)).im).toBe(true)
    expect(calls[1].init.headers[REMOTE_HOST_HEADER]).toBeUndefined()
  })

  test('uses the non-replaying native transport for registration and the bound status read', async () => {
    const { fetch } = fixture()
    const tunnel: string[] = []
    const direct: string[] = []
    const client = new ApiClient(remote, token, {
      fetch: (url, init) => {
        tunnel.push(new URL(url).pathname)
        return fetch(url, init)
      },
      streamFetch: (url, init) => {
        direct.push(new URL(url).pathname)
        return fetch(url, init)
      },
    })
    await client.remoteHostStatus(signal)
    expect(tunnel).toEqual([sessionPath])
    expect(direct).toEqual([helloPath, imPath])
  })

  test('recognizes empty channels and per-grant denial, rejects malformed and inconsistent lists', async () => {
    const { client, replies, expiresAt, hello } = fixture()
    replies[imPath] = response({ running: [], states: { wechat: 'connecting' }, configured: ['wechat'] })
    expect(await client.remoteHostStatus(signal)).toEqual({ im: true, extensions: true, running: [], expiresAt })
    for (const invalid of [
      {}, { running: ['feishu', 'feishu'] }, { running: ['private'] }, { running: [null] },
      { running: ['wechat'], states: { wechat: 'offline' } }, { running: [], states: { wechat: 'online' } },
      { running: [], states: { wechat: 'bogus' } }, { running: [], states: { unknown: 'offline' } },
    ]) {
      replies[imPath] = response(invalid)
      await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    }
    replies[helloPath] = response({ ...hello, capabilities: { ...hello.capabilities, imReconnect: true } })
    replies[imPath] = response({ running: ['wechat'] })
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    replies[imPath] = response({ running: ['wechat'], states: { wechat: 'online', slack: 'reconnecting' } })
    expect((await client.remoteHostStatus(signal)).running).toEqual(['wechat'])
    replies[imPath] = response({ error: 'private' }, 403)
    expect(await client.remoteHostStatus(signal)).toEqual({ im: false, extensions: true, running: [], expiresAt })
    replies[imPath] = response({}, 401)
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ status: 401 })
  })

  test.each(['hostId', 'deviceId', '409'])('stops after a changed identity (%s) without blind registration', async key => {
    const { client, calls, hello, replies } = fixture()
    await client.remoteHostStatus(signal)
    calls.length = 0
    if (key === '409') replies[imPath] = response({}, 409)
    else replies[helloPath] = response({ ...hello, [key]: 'replacement' })
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ status: 409 })
    expect(calls.map(call => call.path)).toEqual(key === '409' ? [sessionPath, helloPath, imPath] : [sessionPath, helloPath])
    calls.length = 0
    await expect(client.remoteHostStatus(signal)).rejects.toMatchObject({ status: 409 })
    expect(calls).toHaveLength(0)
  })
})

describe('host-scoped API transport', () => {
  test('local sessions check the authenticated instance on every verification', async () => {
    const host: Host = { ...lan, id: 'local-abc', url: 'http://127.0.0.1:43210' }
    let status: unknown = { status: 'ok', instanceId: 'abc' }
    const fetch: FetchAdapter = async (url, init) => {
      expect(url).toBe(host.url + '/api/status')
      expect(init.method).toBe('GET')
      expect(init.headers.Authorization).toBe('Bearer fixture')
      return response(status)
    }
    const client = new ApiClient(host, 'fixture', { fetch, localInstanceId: 'abc' })
    expect(await client.verify()).toEqual({ ok: true })
    for (status of [{ status: 'ok' }, { status: 'ok', instanceId: 'other' }, { status: 'error', instanceId: 'abc' }]) {
      await expect(client.verify()).rejects.toMatchObject({
        code: 'LOCAL_INSTANCE_MISMATCH', message: '本机服务已更换，请重新连接本机。',
      })
    }
  })

  test('local credentials require a native loopback target and a known identity', () => {
    const local = { ...lan, id: 'local-abc', url: 'http://127.0.0.1:43210' }
    for (const host of [lan, remote, { ...local, page: true as const }, { ...local, url: 'http://127.0.0.1.example.org:8080' }]) {
      expect(() => new ApiClient(host, 'fixture', { localInstanceId: 'abc' })).toThrow()
    }
    expect(() => new ApiClient(local, '', { localInstanceId: 'abc' })).toThrow()
    expect(() => new ApiClient(local, 'fixture', { localInstanceId: '' })).toThrow()
  })

  test('storage preview requires the native phone binding and projects only verified directory sizes', async () => {
    const host: Host = { ...lan, id: '@phone', url: 'http://127.0.0.1:43210' }
    const health = { status: 'ok', instanceId: 'launch' }
    let result: unknown = health
    const calls: string[] = []
    const fetch: FetchAdapter = async (url, init) => {
      calls.push(url)
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(init.headers.Authorization).toBe('Bearer fixture')
      expect(init.credentials).toBe('omit')
      return response(result)
    }
    const options = { fetch, localInstanceId: 'launch' }
    const client = new ApiClient(host, 'fixture', options)
    for (const other of [
      new ApiClient(host, 'fixture', { fetch }),
      new ApiClient({ ...host, id: 'paired' }, 'fixture', options),
      new ApiClient(remote, 'paired', { fetch }),
    ]) {
      await expect(other.localStoragePreview('launch')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
    }
    await expect(client.localStoragePreview('stale')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
    expect(calls).toHaveLength(0)
    expect(await client.localStoragePreview('launch')).toBeUndefined()
    expect(calls).toEqual([host.url + '/api/status?storagePreview=launch'])

    const storagePreview = { project: 0, config: 256 }
    result = { ...health, storagePreview: { ...storagePreview, path: '/hidden' }, token: 'hidden' }
    expect(await client.localStoragePreview('launch')).toEqual(storagePreview)
    result = { ...health, storagePreview, instanceId: 'other' }
    await expect(client.localStoragePreview('launch')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
    for (const value of [null, {}, { project: 0 }, ...[-1, 1.5, 2 ** 53, '0', 'partial', {}].map(config => ({ project: 0, config }))]) {
      result = { ...health, storagePreview: value }
      await expect(client.localStoragePreview('launch')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    }
  })

  test('phone and LAN diagnostics keep launch identity, pairing and status separate', async () => {
    const signal = new AbortController().signal
    const calls: string[] = []
    let verify = response({ ok: true })
    let health = { status: 'ok', version: '1.2.3', directory: '/private', rssBytes: 123, instanceId: 'first' }
    const fetch: FetchAdapter = async (url, init) => {
      calls.push(init.method + ' ' + new URL(url).pathname)
      expect(init.body).toBeUndefined()
      expect(init.credentials).toBe('omit')
      expect(init.headers.Authorization).toBe('Bearer fixture')
      return url.endsWith('/verify') ? verify : response(health)
    }
    const local = { ...lan, id: '@phone', url: 'http://127.0.0.1:4567' }
    const phone = new ApiClient(local, 'fixture', { fetch, localInstanceId: 'first' })
    await expect(phone.connectionDiagnostics(signal, 'other')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
    for (const other of [
      new ApiClient(local, 'fixture', { fetch }),
      new ApiClient({ ...lan, page: true }, 'fixture', { fetch }),
      new ApiClient(lan, 'fixture', { fetch, credentials: 'same-origin' }),
      new ApiClient(remote, 'fixture', { fetch }),
    ]) await expect(other.connectionDiagnostics(signal)).rejects.toThrow()
    expect(calls).toHaveLength(0)
    expect(await phone.connectionDiagnostics(signal, 'first')).toEqual({ version: '1.2.3' })
    expect(calls.splice(0)).toEqual(['GET /api/status'])
    health = { ...health, instanceId: 'other' }
    await expect(phone.connectionDiagnostics(signal, 'first')).rejects.toMatchObject({ code: 'LOCAL_INSTANCE_MISMATCH' })
    calls.length = 0
    const paired = new ApiClient(lan, 'fixture', { fetch })
    expect(await paired.connectionDiagnostics(signal)).toEqual({ version: '1.2.3' })
    expect(calls.splice(0)).toEqual(['POST /api/h5-access/verify', 'GET /api/status'])
    health = { ...health, version: '999.0.0-local' }
    expect(await paired.connectionDiagnostics(signal)).toEqual({})
    health = { ...health, status: 'error' }
    await expect(paired.connectionDiagnostics(signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    calls.length = 0
    for (verify of [response({ ok: 'yes' }), response({ error: 'private' }, 403)]) {
      await expect(paired.connectionDiagnostics(signal)).rejects.toThrow()
      expect(calls.splice(0)).toEqual(['POST /api/h5-access/verify'])
    }
  })

  test('the H5 page sends same-origin cookies and no Authorization when it has no token', async () => {
    const calls: { url: string; init: Parameters<FetchAdapter>[1] }[] = []
    const fetch: FetchAdapter = async (url, init) => {
      calls.push({ url, init })
      return response(url.endsWith('/api/public-access/session') ? { authenticated: true } : {})
    }
    // Remote browser on the gateway: the HttpOnly device cookie authenticates.
    const cookie = new ApiClient(remote, '', { fetch, credentials: 'same-origin' })
    await cookie.verify()
    expect(calls[0]!.url).toBe(`${remote.url}/api/public-access/session`)
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(calls[0]!.init.headers.Authorization).toBeUndefined()
    // A page opened on the computer itself has no token to verify; any authenticated read proves it.
    const loopback = new ApiClient({ ...lan, url: 'http://127.0.0.1:3456' }, '', { fetch })
    await loopback.verify()
    expect(calls[1]!.url).toBe('http://127.0.0.1:3456/api/status')
    expect(calls[1]!.init.method).toBe('GET')
    // A LAN token still goes to the token check, and native clients never send cookies.
    await new ApiClient(lan, 'lan-token', { fetch }).verify()
    expect(calls[2]!.url).toBe(`${lan.url}/api/h5-access/verify`)
    expect(calls[2]!.init.credentials).toBe('omit')
  })

  test('concurrent clients keep their own destination and credential', async () => {
    const calls: { url: string; init: Parameters<FetchAdapter>[1] }[] = []
    const fetch: FetchAdapter = async (url, init) => {
      calls.push({ url, init })
      return response({ sessions: [], total: 0 })
    }
    const mutableHost = { ...lan }
    const a = new ApiClient(mutableHost, 'a-token', { fetch })
    const b = new ApiClient(remote, 'b-token', { fetch })
    mutableHost.url = 'http://192.168.1.99:3456'
    await Promise.all([a.listSessions(), b.listSessions()])
    expect(calls.map((c) => c.url)).toEqual([
      `${lan.url}/api/sessions`,
      `${remote.url}/api/sessions`,
    ])
    expect(calls[0].init.headers.Authorization).toBe('Bearer a-token')
    expect(calls[1].init.headers).toMatchObject({
      Authorization: 'Bearer b-token',
      Origin: remote.url,
    })
    expect(Object.isFrozen(a)).toBe(true)
    expect(Object.isFrozen(a.host)).toBe(true)
    expect(JSON.stringify(a)).not.toContain('a-token')
  })

  test('requests configure transport to block redirect before it happens', async () => {
    const fetch: FetchAdapter = async (_url, init) => {
      expect(init.redirect).toBe('error')
      expect(init.credentials).toBe('omit')
      return response({}, 302)
    }
    await expect(
      new ApiClient(lan, 'fake', { fetch }).get('/api/sessions')
    ).rejects.toMatchObject({ code: 'REDIRECT_BLOCKED' })
  })

  test('refuses redirected responses from a broken injected adapter', async () => {
    for (const extra of [
      { redirected: true },
      { url: 'https://other.invalid/api/sessions' },
    ]) {
      let bodyRead = false
      const fetch: FetchAdapter = async () =>
        response({}, 200, {
          ...extra,
          text: async () => {
            bodyRead = true
            return '{}'
          },
        })
      await expect(
        new ApiClient(remote, 'fake', { fetch }).get('/api/sessions')
      ).rejects.toMatchObject({ code: 'REDIRECT_BLOCKED' })
      expect(bodyRead).toBe(false)
    }
  })

  test('rejects cross-host paths before invoking transport', async () => {
    let calls = 0
    const client = new ApiClient(lan, 'fake', {
      fetch: async () => {
        calls++
        return response({})
      },
    })
    for (const path of [
      'https://other.invalid/api',
      '//other.invalid/api',
      '/\\other.invalid',
      '/api#fragment',
    ])
      await expect(client.get(path)).rejects.toMatchObject({
        code: 'INVALID_PATH',
      })
    expect(calls).toBe(0)
  })

  test('preserves actionable server status/code and rejects non-JSON responses', async () => {
    const stale = new ApiClient(lan, 'fake', {
      fetch: async () =>
        response(
          { message: 'history changed', code: 'HISTORY_PAGE_STALE' },
          409
        ),
    })
    await expect(stale.history('session', 'opaque')).rejects.toMatchObject({
      status: 409,
      code: 'HISTORY_PAGE_STALE',
      message: 'history changed',
    })
    // 服务端把机器码放在 error 里；没有 code 字段时也要保留，调用方才能识别。
    const rewritten = new ApiClient(lan, 'fake', {
      fetch: async () =>
        response(
          { error: 'HISTORY_CHANGED', message: 'Session history changed' },
          409
        ),
    })
    await expect(rewritten.history('session', 'opaque')).rejects.toMatchObject({
      status: 409,
      code: 'HISTORY_CHANGED',
      message: 'Session history changed',
    })
    const html = new ApiClient(lan, 'fake', {
      fetch: async () =>
        response({}, 200, { text: async () => '<html>proxy</html>' }),
    })
    await expect(html.listSessions()).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    })
  })

  test('timeout aborts the actual transport and reports a safe error', async () => {
    let aborted = false
    const fetch: FetchAdapter = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new Error('fake provider details'))
          },
          { once: true }
        )
      })
    await expect(
      new ApiClient(lan, 'fake-secret', { fetch, timeoutMs: 5 }).listSessions()
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(aborted).toBe(true)
  })

  test('caller cancellation is distinct from timeout', async () => {
    const controller = new AbortController()
    let calls = 0
    const client = new ApiClient(lan, 'fake', {
      fetch: async () => {
        calls++
        return response({})
      },
    })
    controller.abort()
    await expect(
      client.get('/api/sessions', { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls).toBe(0)
  })

  test('LAN verification uses POST and forwards cancellation to its transport', async () => {
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    const fetch: FetchAdapter = async (url, init) => {
      expect(url).toBe(`${lan.url}/api/h5-access/verify`)
      expect(init.method).toBe('POST')
      expect(init.headers.Authorization).toBe('Bearer fixture-token')
      expect(init.body).toBeUndefined()
      signal = init.signal
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true }
        )
      )
    }
    const verification = new ApiClient(lan, 'fixture-token', { fetch }).verify({
      signal: controller.signal,
    })
    controller.abort()
    await expect(verification).rejects.toMatchObject({ code: 'ABORTED' })
    expect(signal?.aborted).toBe(true)
  })

  test('verification honors a request-specific timeout', async () => {
    const fetch: FetchAdapter = async (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener(
          'abort',
          () => reject(new Error('timeout')),
          { once: true }
        )
      )
    const verification = new ApiClient(lan, 'fixture-token', {
      fetch,
      timeoutMs: 5000,
    }).verify({ timeoutMs: 5 })
    await expect(verification).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  test('remote verification keeps GET and forwards an already-canceled signal', async () => {
    const methods: string[] = []
    const fetch: FetchAdapter = async (_url, init) => {
      methods.push(init.method)
      return response({ authenticated: true })
    }
    const client = new ApiClient(remote, 'fixture-token', { fetch })
    expect(await client.verify()).toEqual({ ok: true })
    const controller = new AbortController()
    controller.abort()
    await expect(
      client.verify({ signal: controller.signal })
    ).rejects.toMatchObject({ code: 'ABORTED' })
    expect(methods).toEqual(['GET'])
  })

  test('uses native pairing payload and validates remote authentication separately', async () => {
    const calls: {
      url: string
      body: unknown
      headers: Record<string, string>
    }[] = []
    const fetch: FetchAdapter = async (url, init) => {
      calls.push({
        url,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        headers: init.headers,
      })
      if (url.endsWith('/pair'))
        return response({ id: 'pair-id', claimSecret: 'claim-secret' })
      if (url.endsWith('/claim'))
        return response({
          status: 'approved',
          token: 'native-token',
          tokenType: 'Bearer',
          deviceId: 'device',
          expiresAt: 12345,
        })
      return response({ authenticated: false })
    }
    const client = new ApiClient(remote, '', { fetch })
    expect(await client.pair('pair-secret', 'Test phone')).toEqual({
      id: 'pair-id',
      claimSecret: 'claim-secret',
    })
    expect(calls[0].body).toEqual({
      secret: 'pair-secret',
      name: 'Test phone',
      clientType: 'native',
    })
    expect(calls[0].headers.Origin).toBe(remote.url)
    expect(calls[0].headers.Authorization).toBeUndefined()
    expect(await client.claimPair('pair-id', 'claim-secret')).toMatchObject({
      status: 'approved',
      token: 'native-token',
      tokenType: 'Bearer',
    })
    expect(calls[1].body).toEqual({
      id: 'pair-id',
      claimSecret: 'claim-secret',
    })
    await expect(client.verify()).rejects.toMatchObject({
      code: 'PAIRING_REQUIRED',
    })
    expect(calls[2].url).toBe(`${remote.url}/api/public-access/session`)
  })

  test('uses the desktop create-session and cursor contracts without adding model fields', async () => {
    const calls: { url: string; body?: string }[] = []
    const client = new ApiClient(lan, 'fake', {
      fetch: async (url, init) => {
        calls.push({ url, body: typeof init.body === 'string' ? init.body : undefined })
        return response({})
      },
    })
    const input = {
      workDir: '/fixture/project',
      permissionMode: 'plan' as const,
      agentProfile: 'lean' as const,
      repository: { branch: 'main', worktree: true },
    }
    await client.createSession(input)
    await client.history('session-id', 'opaque/+==')
    expect(calls[0].url).toBe(`${lan.url}/api/sessions`)
    expect(JSON.parse(calls[0].body!)).toEqual(input)
    expect(calls[1].url).toBe(
      `${lan.url}/api/sessions/session-id/messages?media=ref&cursor=opaque%2F%2B%3D%3D`
    )
  })

  test('creation recovery posts the same launch only to recover-create, including on older hosts', async () => {
    const calls: unknown[] = []
    const connect = (credential: string) => new ApiClient(remote, credential, {
      fetch: async (url, init) => {
        calls.push([init.method, url, init.headers.Authorization, JSON.parse(String(init.body))])
        return calls.length === 1 ? response({}, 201) : response({ error: 'NOT_FOUND' }, 404)
      },
    })
    const launch = {
      requestId: '11111111-1111-4111-8111-111111111111',
      workDir: '/working %2F', permissionMode: 'acceptEdits' as const,
      repository: { branch: 'feature/a', worktree: true },
    }
    await connect('first').createSession(launch)
    const client = connect('current')
    await expect(client.createSession({ ...launch, recoverOnly: true })).rejects.toMatchObject({ status: 404 })
    await expect(client.createSession({ recoverOnly: true })).rejects.toMatchObject({ status: 400 })
    await expect(client.createSession({ requestId: '  ', recoverOnly: true })).rejects.toMatchObject({ status: 400 })
    expect(calls).toEqual([
      ['POST', remote.url + '/api/sessions', 'Bearer first', launch],
      ['POST', remote.url + '/api/sessions/recover-create', 'Bearer current', launch],
    ])
  })

  test('raw binary uploads preserve only the selected bytes and retain host-scoped transport controls', async () => {
    const calls: { url: string; init: Parameters<FetchAdapter>[1] }[] = []
    const client = new ApiClient(remote, 'voice-fixture-token', {
      fetch: async (url, init) => {
        calls.push({ url, init })
        return response({ text: 'hello' })
      },
    })
    const backing = new Uint8Array([99, 82, 73, 70, 70, 88])
    await client.request('/api/voice/transcribe', {
      method: 'POST', rawBody: backing.subarray(1, 5), contentType: 'audio/wav',
    })
    backing.fill(0)
    expect(calls[0].init.body).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(calls[0].init.body as ArrayBuffer))).toEqual([82, 73, 70, 70])
    expect(calls[0]).toMatchObject({
      url: `${remote.url}/api/voice/transcribe`,
      init: {
        method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { Accept: 'application/json', 'Content-Type': 'audio/wav', Authorization: 'Bearer voice-fixture-token', Origin: remote.url },
      },
    })
    await client.post('/api/sessions', { workDir: '/fixture' })
    expect(calls[1].init.body).toBe('{"workDir":"/fixture"}')
    expect(calls[1].init.headers['Content-Type']).toBe('application/json')
  })

  test('does not accept an ambiguous JSON and raw body or an unsafe path for binary uploads', async () => {
    let calls = 0
    const client = new ApiClient(lan, 'fixture', {
      fetch: async () => {
        calls++
        return response({})
      },
    })
    await expect(client.request('/api/voice/transcribe', {
      method: 'POST', body: {}, rawBody: new Uint8Array([1]), contentType: 'audio/wav',
    })).rejects.toMatchObject({ code: 'INVALID_BODY' })
    await expect(client.request('//other.invalid/upload', {
      method: 'POST', rawBody: new Uint8Array([1]), contentType: 'audio/wav',
    })).rejects.toMatchObject({ code: 'INVALID_PATH' })
    expect(calls).toBe(0)
  })

  test('binary uploads refuse redirected response bodies and forward active cancellation', async () => {
    let bodyRead = false
    const redirected = new ApiClient(remote, 'fixture', {
      fetch: async () => response({}, 200, {
        redirected: true,
        text: async () => {
          bodyRead = true
          return '{}'
        },
      }),
    })
    await expect(redirected.request('/api/voice/transcribe', {
      method: 'POST', rawBody: new Uint8Array([1]), contentType: 'audio/wav',
    })).rejects.toMatchObject({ code: 'REDIRECT_BLOCKED' })
    expect(bodyRead).toBe(false)
    const controller = new AbortController()
    let transportSignal: AbortSignal | undefined
    const waiting = new ApiClient(lan, 'fixture', {
      fetch: async (_url, init) => {
        transportSignal = init.signal
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('fixture abort')), { once: true }))
      },
    })
    const request = waiting.request('/api/voice/transcribe', {
      method: 'POST', rawBody: new Uint8Array([1]), contentType: 'audio/wav', signal: controller.signal,
    })
    controller.abort()
    await expect(request).rejects.toMatchObject({ code: 'ABORTED' })
    expect(transportSignal?.aborted).toBe(true)
  })
})

describe('slow links and tool images', () => {
  const slowBody = (delayMs: number, body = '{"ok":true}'): FetchAdapter => async (_url, init) =>
    response({}, 200, {
      text: () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(body), delayMs)
        init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
      }),
    })

  test('a body that keeps arriving after the computer answered is not reported as an offline computer', async () => {
    const client = new ApiClient(lan, 'fake', { fetch: slowBody(40), timeoutMs: 10, bodyTimeoutMs: 200 })
    await expect(client.get('/api/sessions')).resolves.toEqual({ ok: true })
  })

  test('headers and body time out separately with distinct messages', async () => {
    const silent: FetchAdapter = async (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    await expect(new ApiClient(lan, 'fake', { fetch: silent, timeoutMs: 10, bodyTimeoutMs: 200 }).get('/api/sessions'))
      .rejects.toMatchObject({ code: 'TIMEOUT', message: '连接超时，请检查电脑是否在线' })
    await expect(new ApiClient(lan, 'fake', { fetch: slowBody(500), timeoutMs: 10, bodyTimeoutMs: 30 }).get('/api/sessions'))
      .rejects.toMatchObject({ code: 'TIMEOUT', message: '网络太慢，内容没能及时传完，请稍后重试' })
  })

  test('history always asks for tool images by reference', async () => {
    const urls: string[] = []
    const client = new ApiClient(remote, 'fake', { fetch: async (url) => { urls.push(url); return response({ messages: [] }) } })
    await client.history('session-id')
    expect(urls).toEqual([`${remote.url}/api/sessions/session-id/messages?media=ref`])
  })

  test('downloads a referenced image as a data URI with the served type', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 250, 251])
    const calls: { url: string; init: Parameters<FetchAdapter>[1] }[] = []
    const client = new ApiClient(remote, 'fake-token', {
      fetch: async (url, init) => {
        calls.push({ url, init })
        return response({}, 200, {
          headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'image/webp' : null },
          arrayBuffer: async () => bytes.buffer,
        })
      },
    })
    const uri = await client.image('/api/sessions/s-1/tool-images/toolu_1/0', 'thumb')
    expect(uri).toBe(`data:image/webp;base64,${Buffer.from(bytes).toString('base64')}`)
    expect(calls[0].url).toBe(`${remote.url}/api/sessions/s-1/tool-images/toolu_1/0?variant=thumb`)
    expect(calls[0].init.headers).toMatchObject({ Authorization: 'Bearer fake-token', Origin: remote.url, Accept: 'image/*' })
  })

  test('an image body that arrived base64-encoded (direct path) goes into the data URI as is', async () => {
    const encoded = Buffer.from(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 7])).toString('base64')
    const client = new ApiClient(remote, 'fake-token', {
      fetch: async () =>
        response({}, 200, {
          headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
          base64: async () => encoded,
          arrayBuffer: async () => {
            throw new Error('decoded and re-encoded the image')
          },
        }),
    })
    expect(await client.image('/api/sessions/s-1/tool-images/toolu_1/0', 'full')).toBe(`data:image/png;base64,${encoded}`)
  })

  test('refuses non-image paths, active image types and error bodies', async () => {
    const client = (contentType: string, status = 200) => new ApiClient(lan, 'fake', {
      fetch: async () => response({ error: 'Tool image not found' }, status, {
        headers: { get: () => contentType },
        arrayBuffer: async () => new Uint8Array([1]).buffer,
      }),
    })
    await expect(client('image/png').image('/api/sessions/s/messages', 'full')).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(client('image/png').image('/api/sessions/s/tool-images/t/0?variant=x', 'full')).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(client('image/png').image('/api/sessions/s/media-image?path=a.png&variant=x', 'full')).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(client('image/png').image('/api/filesystem/file?path=/tmp/a.png', 'full')).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(client('image/svg+xml').image('/api/sessions/s/tool-images/t/0', 'full')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(client('text/html').image('/api/sessions/s/tool-images/t/0', 'full')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(client('application/json', 404).image('/api/sessions/s/tool-images/t/0', 'full')).rejects.toMatchObject({ status: 404, message: 'Tool image not found' })
  })

  test('downloads session-scoped media-image references with &variant=', async () => {
    const calls: string[] = []
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const client = new ApiClient(remote, 'fake-token', {
      fetch: async (url) => {
        calls.push(url)
        return response({}, 200, {
          headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/webp' : null) },
          arrayBuffer: async () => bytes.buffer,
        })
      },
    })
    const pathParam = encodeURIComponent('/home/dev/.gemini/brain/c1/screenshots/01.png')
    const uri = await client.image(`/api/sessions/s-1/media-image?path=${pathParam}`, 'thumb')
    expect(uri).toBe(`data:image/webp;base64,${Buffer.from(bytes).toString('base64')}`)
    expect(calls).toEqual([`${remote.url}/api/sessions/s-1/media-image?path=${pathParam}&variant=thumb`])
  })

  test('base64 encoding matches the platform encoder at every padding length', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 3 * 4096 - 1, 3 * 4096, 3 * 4096 + 1, 50_000]) {
      const bytes = new Uint8Array(length)
      for (let i = 0; i < length; i++) bytes[i] = (i * 131 + 7) & 255
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'))
    }
  })
})
