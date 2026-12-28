import { afterEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { StandaloneIm } from '../services/standaloneIm.js'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteHostManager } from '../../../desktop/electron/services/remoteHostManager.js'
import { RemoteHostProfiles } from '../../../desktop/electron/services/remoteHostProfiles.js'
import { createRemoteHostApi, isRemoteHostRoute } from './remoteHost.js'
import { remoteHostDiagnostics, remoteHostIdentity } from '../services/remoteHostDiagnostics.js'
import { REMOTE_HOST_HEADER, REMOTE_PROTOCOL_HEADER } from '../services/remoteHostProtocol.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

function fixture(standaloneIm?: StandaloneIm) {
  const old = readLegacyProductEnv('LOCAL_ACCESS_TOKEN')
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
  const dir = mkdtempSync(join(tmpdir(), 'remote-host-'))
  const device = new AbortController()
  cleanups.push(() => {
    device.abort()
    rmSync(dir, { recursive: true, force: true })
    if (old === undefined) deleteEnvWithLegacy(process.env, 'LOCAL_ACCESS_TOKEN')
    else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = old
  })
  const identity = () => remoteHostIdentity(dir)
  const im = mock(async (_action: string, _signal: AbortSignal) => ({ running: ['wechat'] }))
  const handler = createRemoteHostApi({
    standaloneIm,
    identity, im, diagnostics: () => remoteHostDiagnostics({ platform: 'linux', env: {}, browser: () => undefined, fonts: async () => 'missing' }),
  })
  const context = {
    remoteBrowser: true, remoteDeviceId: 'phone', remoteDeviceExpiresAt: Date.now() + 60000,
    remoteHostAccess: { signal: device.signal },
  }
  const call = (action = '', init: RequestInit = {}, access: Parameters<typeof handler>[2] = context) => {
    const url = new URL('https://fixture.test/api/remote-host' + action)
    return handler(new Request(url, { ...init, headers: {
      [REMOTE_PROTOCOL_HEADER]: '1', Authorization: 'Bearer native_' + 'x'.repeat(43), ...init.headers,
    } }), url, access)
  }
  const grant = (enabled: boolean, capability = 'im') => call('/grants', {
    method: 'PUT', headers: { Authorization: 'Bearer fixture-local' },
    body: JSON.stringify({ deviceId: 'phone', grant: capability, enabled }),
  }, {})
  return { dir, device, call, grant, context, identity, im }
}

test('negotiates stable identity, directory, version, headless prerequisites and refuses obsolete protocol', async () => {
  const { dir, call, identity } = fixture()
  expect((await call('', { headers: { [REMOTE_PROTOCOL_HEADER]: '0' } })).status).toBe(426)
  const result = await call()
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({
    protocol: 1, hostId: identity(), deviceId: 'phone', version: expect.any(String), directory: expect.any(String),
    capabilities: { git: true, projects: true, localRuntimeControl: false, im: false, login: false },
    diagnostics: { headless: true, systemBrowser: false, chineseFonts: 'missing' },
  })
  expect((await call('', { headers: { [REMOTE_HOST_HEADER]: 'other' } })).status).toBe(409)
  const file = join(dir, 'remote-host-id')
  writeFileSync(file, 'unreadable-identity')
  expect((await call()).ok).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe('unreadable-identity')
})

test('a remote identity cannot grant itself access, replay on another device, or retain a revoked IM grant', async () => {
  const { call, context, device, grant, identity, im } = fixture()
  const action = { method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() } }
  expect((await call('', {}, {})).status).toBe(403)
  expect((await call('', {}, { ...context, remoteHostAccess: undefined })).status).toBe(403)
  expect((await call('', {}, { ...context, remoteDeviceExpiresAt: Date.now() - 5 })).status).toBe(403)
  await call()
  expect((await call('/grants', { method: 'GET', headers: { Authorization: 'Bearer fixture-local' } })).status).toBe(403)
  expect((await call('/im/restart', action)).status).toBe(403)
  expect((await grant(true)).ok).toBe(true)
  expect((await call('/im/restart', action, { ...context, remoteDeviceId: 'other' })).status).toBe(403)
  expect((await call('/im/restart', action)).ok).toBe(true)
  await grant(false)
  expect((await call('/im/restart', action)).status).toBe(403)
  await grant(true)
  device.abort()
  expect((await call('/im/restart', action)).status).toBe(403)
  expect(im).toHaveBeenCalledTimes(1)
})

test('only a live standalone IM grant may reconnect one configured platform', async () => {
  const launched: string[] = []
  const stopped: string[] = []
  const draining = Promise.withResolvers<void>()
  const workers = new Map<string, EventEmitter>()
  const host = new StandaloneIm('ws://fixture', () => ['wechat', 'slack'], platform => {
    launched.push(platform)
    const worker = new EventEmitter()
    workers.set(platform, worker)
    return Object.assign(worker, { postMessage: () => {
      stopped.push(platform)
      if (stopped.length === 2) draining.resolve()
      else queueMicrotask(() => worker.emit('exit'))
    } }) as unknown as Worker
  })
  const { call, grant, identity, context } = fixture(host)
  const headers = { [REMOTE_HOST_HEADER]: identity() }
  const reconnect = (input: unknown, access = context) => call('/im/reconnect', {
    headers, method: 'POST', body: JSON.stringify(input),
  }, access)
  const wechat = { platform: 'wechat' }
  try {
    expect(await (await call()).json()).not.toHaveProperty('capabilities.imReconnect')
    expect((await reconnect(wechat)).status).toBe(403)
    await grant(true)
    expect(await (await call()).json()).toMatchObject({ capabilities: { im: true, imReconnect: true } })
    expect((await reconnect(wechat, { ...context, remoteDeviceId: 'other' })).status).toBe(403)
    expect((await call('/im/start', { headers, method: 'POST', body: '{}' })).ok).toBe(true)
    workers.get('slack')!.emit('message', { state: 'online' })
    for (const input of [{}, { platforms: ['wechat'] }, { platform: ['wechat'] }, { platform: 'qq' },
      { platform: '../wechat' }, { ...wechat, token: 'fake' }, { ...wechat, config: {} }]) {
      expect((await reconnect(input)).status).toBe(400)
    }
    expect(stopped).toEqual([])
    expect(await (await reconnect(wechat)).json()).toMatchObject({
      running: ['slack'], states: { slack: 'online', wechat: 'connecting' }, busy: false,
    })
    const pending = reconnect(wechat)
    await draining.promise
    expect(await (await call('/im', { headers })).json()).toMatchObject({ running: ['slack'], busy: true })
    expect((await reconnect(wechat)).ok).toBe(false)
    await grant(false)
    expect(await (await call()).json()).not.toHaveProperty('capabilities.imReconnect')
    await grant(true)
    workers.get('wechat')!.emit('exit')
    expect((await pending).status).toBe(403)
    expect(launched).toEqual(['wechat', 'slack', 'wechat'])
    expect(stopped).toEqual(['wechat', 'wechat'])
    expect(await (await call('/im', { headers })).json()).toMatchObject({ running: ['slack'], busy: false })
  } finally {
    for (const worker of workers.values()) worker.emit('exit')
    await host.close()
  }
})

test('IM selection only restarts explicitly requested configured channels under a live grant', async () => {
  const launched: string[] = []
  const configured = ['wechat', 'slack'] as Array<'wechat' | 'slack'>
  const host = new StandaloneIm('ws://fixture', () => configured, platform => {
    launched.push(platform)
    const worker = new EventEmitter()
    return Object.assign(worker, { postMessage: () => queueMicrotask(() => worker.emit('exit')) }) as unknown as Worker
  })
  const { call, grant, identity } = fixture(host)
  const headers = { [REMOTE_HOST_HEADER]: identity() }
  const post = (input: unknown, path = '/im/select') => call(path, { headers, method: 'POST', body: JSON.stringify(input) })
  const selection = { platforms: ['slack'] }
  try {
    await call()
    expect((await post(selection)).status).toBe(403)
    await grant(true)
    expect(await (await call()).json()).toMatchObject({ capabilities: { imSelection: true } })
    expect(await (await call('/im', { headers })).json()).toEqual({ configured, states: {}, running: [], busy: false })
    expect((await post({}, '/im/start')).ok).toBe(true)
    for (const input of [{}, { platforms: [] }, { platforms: ['slack', 'slack'] }, { platforms: ['slack', 'qq'] },
      { platforms: ['../path'] }, { ...selection, accountId: 'private' }, { ...selection, config: {} }]) {
      expect((await post(input)).status).toBe(400)
    }
    expect((await post(selection, '/im/restart')).status).toBe(400)
    expect(await (await call('/im', { headers })).json()).toMatchObject({ states: { slack: 'connecting', wechat: 'connecting' } })
    expect(await (await post(selection)).json()).toMatchObject({ states: { slack: 'connecting' } })
    expect(launched).toEqual(['wechat', 'slack', 'slack'])
    await grant(false)
    expect((await post(selection)).status).toBe(403)
    const pending = host.request('select', new AbortController().signal, ['slack'])
    configured.pop()
    await expect(pending).rejects.toThrow()
    expect(launched).toHaveLength(3)
  } finally { await host.close() }
})

test('revoking the device grant while draining prevents the selected replacement', async () => {
  const worker = new EventEmitter()
  const stopping = Promise.withResolvers<void>()
  const launch = mock(() => Object.assign(worker, { postMessage: () => stopping.resolve() }) as unknown as Worker)
  const host = new StandaloneIm('ws://fixture', () => ['wechat', 'slack'], launch)
  const { call, grant, identity } = fixture(host)
  const select = (platform: string) => call('/im/select', {
    method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() }, body: JSON.stringify({ platforms: [platform] }),
  })
  try {
    await call()
    await grant(true)
    expect((await select('wechat')).ok).toBe(true)
    const pending = select('slack')
    await stopping.promise
    await grant(false)
    await grant(true)
    worker.emit('exit')
    expect((await pending).status).toBe(403)
    expect(launch).toHaveBeenCalledTimes(1)
  } finally {
    worker.emit('exit')
    await host.close()
  }
})

test('IM selection never falls back to a sidecar restart', async () => {
  const { call, grant, identity, im } = fixture()
  await call()
  await grant(true)
  const action = { method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() }, body: '{"platforms":["wechat"]}' }
  expect(await (await call()).json()).not.toHaveProperty('capabilities.imReconnect')
  expect((await call('/im/reconnect', { ...action, body: '{"platform":"wechat"}' })).status).toBe(403)
  expect((await call('/im/select', action)).status).toBe(403)
  expect((await call('/im/restart', action)).status).toBe(400)
  expect(im).not.toHaveBeenCalled()
})

test('skill export requires local credentials and explicit confirmation for the exact directory', async () => {
  const { dir, call } = fixture()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  cleanups.push(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  const skill = join(dir, 'skills', 'fixture')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), 'fixture')
  writeFileSync(join(skill, 'extra'), 'fixture asset')
  const path = '/sync/skill-export'
  const selected = { name: 'fixture', confirmed: true }
  const headers = { Authorization: 'Bearer fixture-local' }
  const init = { method: 'POST', headers, body: JSON.stringify(selected) }
  expect((await call(path, { ...init, headers: {} })).status).toBe(403)
  expect((await call(path, { ...init, headers: {} }, {})).status).toBe(403)
  expect((await call(path, { headers }, {})).status).toBe(403)
  for (const input of [{ name: 'fixture' }, { ...selected, name: '../fixture' }, { ...selected, extra: true }]) {
    expect((await call(path, { ...init, body: JSON.stringify(input) }, {})).status).toBe(400)
  }
  const response = await call(path, init, {})
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({
    items: [{ name: 'fixture', kind: 'skill', data: { action: 'upload', count: 1, confirmed: true } }],
  })
})

test('gateway exposes only exact remote actions, local export and grants stay local', () => {
  const check = (path: string, method = 'GET') => isRemoteHostRoute(new URL('https://fixture.test/api/remote-host' + path), method)
  expect(check('')).toBe(true)
  expect(check('/sync/apply', 'POST')).toBe(true)
  expect(check('/im/reconnect', 'POST')).toBe(true)
  expect(check('/im/reconnect')).toBe(false)
  expect(check('/im/reconnect?platform=wechat', 'POST')).toBe(false)
  for (const path of ['/grants', '/sync/export', '/login/start?', '/im/extra', '?token=old', '//im', '/im/restart']) {
    expect(check(path)).toBe(false)
  }
})

test('independent server runtimes keep pending sign-ins separate even for identically named devices', async () => {
  const first = fixture()
  const second = fixture()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = first.dir
  cleanups.push(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  const login = (host: typeof first, action: string, input: object) => host.call('/login/' + action, {
    method: 'POST', headers: { [REMOTE_HOST_HEADER]: host.identity() }, body: JSON.stringify(input),
  })
  const begin = async (host: typeof first) => {
    expect((await host.call()).ok).toBe(true)
    expect((await host.grant(true, 'login')).ok).toBe(true)
    const response = await login(host, 'start', { provider: 'claude', port: 12345 })
    expect(response.status).toBe(200)
    return (await response.json() as { state: string }).state
  }
  const a = await begin(first)
  const b = await begin(second)
  expect(a).not.toBe(b)
  expect((await login(second, 'cancel', { state: a })).ok).toBe(false)
  first.device.abort()
  expect((await login(second, 'cancel', { state: b })).ok).toBe(true)
})

test('limits a read-only skill receipt check to the original device and active extension grant', async () => {
  const { dir, context, call, grant, identity } = fixture()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  try {
    await call()
    const item = { kind: 'skill', name: 'missing', data: { action: 'verify', digest: 'a'.repeat(64) } }
    const request = { method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() }, body: JSON.stringify(item) }
    const check = async () => (await call('/sync/preview', request)).json()
    expect(await check()).toEqual({ status: 'unsupported' })
    expect((await grant(true, 'extensions')).ok).toBe(true)
    expect(await check()).toEqual({ status: 'missing' })
    expect(await (await call('/sync/apply', request)).json()).toEqual({ status: 'unsupported' })
    expect((await call('/sync/preview', request, { ...context, remoteDeviceId: 'other' })).status).toBe(403)
    await grant(false, 'extensions')
    expect(await check()).toEqual({ status: 'unsupported' })
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('a paired desktop rechecks visible and hidden skills on disk after reconnect without repeating either write', async () => {
  const { dir, context, call, grant, identity } = fixture()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  cleanups.push(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  const store = new RemoteHostProfiles(dir, {
    isEncryptionAvailable: () => false, encryptString: () => { throw new Error() }, decryptString: () => { throw new Error() },
  })
  const items = ['visible', 'hidden'].map(name => ({
    kind: 'skill', name, data: `---\nuser-invocable: ${name === 'visible'}\n---\n# ${name}`,
  }))
  const writes: string[] = []
  const manager = new RemoteHostManager({
    store: () => store, view: () => { throw new Error() }, open: async () => {}, changed: () => {},
    local: async () => ({ baseUrl: 'http://127.0.0.1:8321', token: 'local-fixture' }),
    transport: async (address, init) => {
      if (address === 'http://127.0.0.1:8321/api/remote-host/sync/export') return Response.json({ items })
      if (address.endsWith('/api/skills/mentions')) return Response.json({ skills: [{ name: 'visible' }] })
      if (address.endsWith('/sync/apply')) writes.push(JSON.parse(String(init.body)).name)
      return call(new URL(address).pathname.slice('/api/remote-host'.length), init)
    },
  })
  cleanups.push(() => manager.reset())
  const id = store.pair({
    name: 'Target', baseUrl: 'https://fixture.test', hostId: identity(),
    deviceId: context.remoteDeviceId, expiresAt: context.remoteDeviceExpiresAt,
  }, 'native_' + 'x'.repeat(43))
  const target = () => ({ id, generation: manager.status().generation })
  const preview = async () => (await manager.request({ ...target(), action: 'preview' })).choices!
  await manager.request({ ...target(), action: 'switch' })
  expect((await grant(true, 'extensions')).ok).toBe(true)
  await manager.request({ ...target(), action: 'reconnect' })
  const selection = (await preview()).map(choice => choice.id)
  await manager.request({ ...target(), action: 'apply', selection })
  for (const item of items) expect(readFileSync(join(dir, 'skills', item.name, 'SKILL.md'), 'utf8')).toBe(item.data)
  await manager.request({ ...target(), action: 'reconnect' })
  expect((await preview()).map(choice => choice.status)).toEqual(['added', 'added'])
  rmSync(join(dir, 'skills', 'visible'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'hidden', 'SKILL.md'), 'changed on the target')
  expect((await preview()).map(choice => choice.status)).toEqual(['ready', 'conflict'])
  expect(writes).toEqual(['visible', 'hidden'])
})

test('a delayed extension request cannot use a later approval of the same device', async () => {
  const { call, grant, identity } = fixture()
  await call()
  expect((await grant(true, 'extensions')).ok).toBe(true)
  let finish!: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ kind: 'skill', name: 'pending-grant', data: '# Sample' })))
        controller.close()
      }
    },
  })
  const pending = call('/sync/preview', { method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() }, body })
  await grant(false, 'extensions')
  await grant(true, 'extensions')
  finish()
  expect(await (await pending).json()).toEqual({ status: 'unsupported' })
})

test('an in-flight capability stops exactly at device expiry without waiting for the gateway sweep', async () => {
  const { context, identity, call, grant, im } = fixture()
  context.remoteDeviceExpiresAt = Date.now() + 150
  expect((await call()).ok).toBe(true)
  expect((await grant(true)).ok).toBe(true)
  let aborted = false
  im.mockImplementationOnce(async (_action: string, signal: AbortSignal) => {
    signal.addEventListener('abort', () => { aborted = true }, { once: true })
    await Bun.sleep(200)
    return { running: [] }
  })
  const response = await call('/im', { headers: { [REMOTE_HOST_HEADER]: identity() } })
  expect(aborted).toBe(true)
  expect(response.status).toBe(403)
})
