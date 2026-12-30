import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { StandaloneIm } from '../services/standaloneIm.js'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

function syncFixture() {
  const host = fixture()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = host.dir
  cleanups.push(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  return { ...host, headers: { Authorization: 'Bearer fixture-local' } }
}

test('sync upgrade advertises version binding only for an active extension grant', async () => {
  const { call, grant } = syncFixture()
  const capabilities = async () => (await (await call()).json()).capabilities
  expect(await capabilities()).not.toHaveProperty('skillVersionBinding')
  expect((await grant(true, 'extensions')).ok).toBe(true)
  expect(await capabilities()).toMatchObject({ settings: true, extensions: true, skillVersionBinding: true })
  expect((await grant(false, 'extensions')).ok).toBe(true)
  expect(await capabilities()).not.toHaveProperty('skillVersionBinding')
})

test('sync upgrade keeps legacy GET and binds local digest pages to one inventory', async () => {
  const { dir, call, headers } = syncFixture()
  const root = join(dir, 'skills')
  const file = join(root, 'z-last', 'SKILL.md')
  const text = '# Private single file'
  mkdirSync(join(root, 'z-last'), { recursive: true })
  writeFileSync(file, text)
  const route = '/sync/export'
  const page = (cursor: string) => call(route, { headers: { ...headers, 'X-EchoFlow-Sync-Catalog': cursor } }, {})
  const legacy = await (await call(route, { headers }, {})).json()
  expect(legacy).not.toHaveProperty('catalog')
  expect(legacy.items).toContainEqual({ kind: 'skill', name: 'z-last', data: text })
  const oldSelection = await call('/sync/skill-export', {
    method: 'POST', headers, body: JSON.stringify({ name: 'z-last', confirmed: true }),
  }, {})
  expect(await oldSelection.json()).toMatchObject({ items: [{ name: 'z-last', data: { action: 'upload', count: 1 } }] })
  const catalogHeader = { 'X-EchoFlow-Sync-Catalog': '1' }
  expect((await call(route, { headers: catalogHeader }, {})).status).toBe(403)
  expect((await call(route, { headers: { ...headers, ...catalogHeader } })).status).toBe(403)
  for (let i = 0; i < 32; i++) mkdirSync(join(root, 'entry-' + i))
  const first = await (await page('1')).json()
  expect(first).toMatchObject({ catalog: 1, total: legacy.items.length + 32 })
  expect(first.items).toHaveLength(32)
  expect(first.revision).toMatch(/^[a-f0-9]{64}$/)
  expect(first.next).toBe(first.revision + ':32')
  const last = await (await page(first.next)).json()
  expect(last.revision).toBe(first.revision)
  expect(last.next).toBeUndefined()
  expect(first.items.length + last.items.length).toBe(first.total)
  expect(last.items).toContainEqual({
    kind: 'skill', name: 'z-last', data: { action: 'file', digest: createHash('sha256').update(text).digest('hex') },
  })
  expect(JSON.stringify([first, last])).not.toContain(text)
  for (const cursor of ['0', first.revision + ':01', first.revision + ':' + first.total]) {
    expect((await page(cursor)).status).toBe(400)
  }
  mkdirSync(join(root, 'new'))
  expect((await page(first.next)).status).toBe(400)
  const expanded = await (await page('1')).json()
  await fs.rmdir(join(root, 'new'))
  expect((await page(expanded.next)).status).toBe(400)
})

test('sync upgrade exports only the confirmed single file and discards changed or linked content', async () => {
  const { dir, call, headers } = syncFixture()
  const folder = join(dir, 'skills', 'single')
  const file = join(folder, 'SKILL.md')
  const text = '---\nuser-invocable: false\n---\n# Private'
  const digest = createHash('sha256').update(text).digest('hex')
  mkdirSync(folder, { recursive: true })
  writeFileSync(file, text)
  const route = '/sync/skill-export'
  const selection = { name: 'single', confirmed: true, digest }
  const init = { method: 'POST', headers, body: JSON.stringify(selection) }
  const read = async () => (await call(route, init, {})).json()
  expect((await call(route, init)).status).toBe(403)
  expect((await call(route, { ...init, headers: {} }, {})).status).toBe(403)
  for (const invalid of [{ confirmed: false }, { digest: 'bad' }, { name: '../single' }]) {
    expect((await call(route, { ...init, body: JSON.stringify({ ...selection, ...invalid }) }, {})).status).toBe(400)
  }
  expect(await read()).toEqual({ item: { kind: 'skill', name: 'single', data: text } })
  writeFileSync(file, 'later edit')
  expect(await read()).toEqual({ changed: true })
  writeFileSync(file, text)
  writeFileSync(join(folder, '.extra'), 'private')
  expect(await read()).toEqual({ changed: true })
  await fs.unlink(join(folder, '.extra'))
  const original = join(dir, 'original')
  await fs.rename(file, original)
  await fs.link(original, file)
  expect(await read()).toEqual({ changed: true })
  await fs.unlink(file)
  await fs.symlink(original, file)
  expect(await read()).toEqual({ changed: true })
  expect(readFileSync(original, 'utf8')).toBe(text)
  await fs.unlink(file)
  writeFileSync(file, Buffer.from([0xff]))
  expect(await read()).toEqual({ changed: true })
  const catalog = await call('/sync/export', { headers: { ...headers, 'X-EchoFlow-Sync-Catalog': '1' } }, {})
  expect((await catalog.json()).items).toContainEqual({ kind: 'skill', name: 'single', data: null })
})

test('local skill selection discards a document replaced during its read or cancelled before returning', async () => {
  const { dir, call, headers } = syncFixture()
  const skill = join(dir, 'skills', 'fixture')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), 'fixture')
  const digest = createHash('sha256').update('fixture').digest('hex')
  const body = JSON.stringify({ name: 'fixture', confirmed: true, digest })
  const path = '/sync/skill-export'
  const controller = new AbortController()
  const select = () => call(path, { method: 'POST', headers, body, signal: controller.signal }, {})
  const original = fs.open
  const file = join(skill, 'SKILL.md')
  let reads = 0
  const opened = spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args)
    if (args[0] === file) {
      if (++reads === 1) {
        await fs.rename(file, join(skill, '..', 'earlier'))
        writeFileSync(file, 'edited after selection')
      } else controller.abort()
    }
    return handle
  })
  try {
    expect(await (await select()).json()).toEqual({ changed: true })
    expect((await select()).ok).toBe(false)
    expect(reads).toBe(2)
    expect(readFileSync(file, 'utf8')).toBe('edited after selection')
  } finally {
    opened.mockRestore()
  }
})

test('sync upgrade counts one catalog entry for an escaped document and keeps its confirmed bundle available', async () => {
  const { dir, call, headers } = syncFixture()
  const folder = join(dir, 'skills', 'escaped')
  const file = join(folder, 'SKILL.md')
  const text = '# Large\n' + '\u0001'.repeat(360 * 1024)
  mkdirSync(folder, { recursive: true })
  writeFileSync(file, text)
  const response = await call('/sync/export', { headers: { ...headers, 'X-EchoFlow-Sync-Catalog': '1' } }, {})
  const page = await response.json()
  expect(page.total).toBe(page.items.length)
  expect(page.items).toContainEqual({ kind: 'skill', name: 'escaped', data: { action: 'select' } })
  expect(JSON.stringify(page)).not.toContain('# Large')
  const selected = await call('/sync/skill-export', {
    method: 'POST', headers, body: JSON.stringify({ name: 'escaped', confirmed: true }),
  }, {})
  expect(await selected.json()).toMatchObject({ items: [{ name: 'escaped', data: { action: 'upload' } }] })
})

test('skill export requires local credentials and explicit confirmation for the exact directory', async () => {
  const { dir, call, headers } = syncFixture()
  const skill = join(dir, 'skills', 'fixture')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), 'fixture')
  writeFileSync(join(skill, 'extra'), 'fixture asset')
  const path = '/sync/skill-export'
  const selected = { name: 'fixture', confirmed: true }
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

test('a paired desktop selects one file from a catalog above 16 MiB and rechecks the exact content before sending', async () => {
  const { dir, call, grant, identity, context } = fixture()
  const old = process.env.CLAUDE_CONFIG_DIR
  const source = join(dir, 'source')
  const destination = join(dir, 'destination')
  process.env.CLAUDE_CONFIG_DIR = destination
  cleanups.push(() => {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = old
  })
  const names = Array.from({ length: 35 }, (_, index) => 'manual-' + String(index).padStart(2, '0'))
  const text = (name: string) => ('# private-content-' + name + '\n').padEnd(512 * 1024, '"')
  const document = (root: string, name: string) => join(root, 'skills', name, 'SKILL.md')
  for (const name of names) {
    mkdirSync(join(source, 'skills', name), { recursive: true })
    writeFileSync(document(source, name), text(name))
  }
  const pages: number[] = []
  let exposed = false
  const reads: string[] = []
  const uploads: string[] = []
  const store = new RemoteHostProfiles(dir, {
    isEncryptionAvailable: () => false, encryptString: () => { throw new Error() }, decryptString: () => { throw new Error() },
  })
  const local = 'http://127.0.0.1:8321'
  const manager = new RemoteHostManager({
    store: () => store, view: () => { throw new Error() }, open: async () => {}, changed: () => {},
    local: async () => ({ baseUrl: local, token: 'fixture-local' }),
    transport: async (address, init) => {
      const path = new URL(address).pathname.slice('/api/remote-host'.length)
      if (new URL(address).origin !== local) {
        if (path === '/sync/apply') uploads.push(JSON.parse(String(init.body)).name)
        return call(path, init)
      }
      process.env.CLAUDE_CONFIG_DIR = source
      try {
        const response = await call(path, init, {})
        if (path === '/sync/export') {
          const body = await response.clone().text()
          pages.push(Buffer.byteLength(body))
          exposed ||= body.includes('private-content')
        } else {
          expect(path).toBe('/sync/skill-export')
          reads.push(JSON.parse(String(init.body)).name)
        }
        return response
      } finally {
        process.env.CLAUDE_CONFIG_DIR = destination
      }
    },
  })
  cleanups.push(() => manager.reset())
  const id = store.pair({
    name: 'Target', baseUrl: 'https://fixture.test', hostId: identity(),
    deviceId: context.remoteDeviceId, expiresAt: context.remoteDeviceExpiresAt,
  }, 'native_' + 'x'.repeat(43))
  const target = () => ({ id, generation: manager.status().generation })
  await manager.request({ ...target(), action: 'switch' })
  expect((await grant(true, 'extensions')).ok).toBe(true)
  await manager.request({ ...target(), action: 'reconnect' })
  const preview = async () => {
    const result = await manager.request({ ...target(), action: 'preview' })
    expect(result.error).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('private-content')
    return result.choices!.filter(choice => choice.kind === 'skill')
  }
  const apply = (selection: string[]) => manager.request({ ...target(), action: 'apply', selection })
  const list = await preview()
  expect(exposed).toBe(false)
  expect(list.map(item => item.name)).toEqual(names)
  expect(pages.length).toBeGreaterThan(1)
  expect(Math.max(...pages)).toBeLessThan(64 * 1024)
  expect(reads).toEqual([])
  const selected = list.at(-1)!
  const stale = list[1]!
  writeFileSync(document(source, stale.name), text('replaced'))
  const result = await apply([stale.id, selected.id])
  expect(result.choices?.map(choice => choice.status)).toEqual(['changed', 'added'])
  expect(reads).toEqual([stale.name, selected.name])
  expect(uploads).toEqual([selected.name])
  expect(await fs.readdir(join(destination, 'skills'))).toEqual([selected.name])
  expect(readFileSync(document(destination, selected.name), 'utf8') === text(selected.name)).toBe(true)
  expect((await apply([selected.id])).error).toBe('failed')
  await manager.request({ ...target(), action: 'reconnect' })
  expect((await preview()).at(-1)?.status).toBe('added')
  expect(reads).toEqual([stale.name, selected.name])
  expect(uploads).toEqual([selected.name])
}, 20_000)

test.each(['document', 'bundle'] as const)('sync upgrade checks the original host after staging a %s', async kind => {
  const { dir, call, identity, grant } = syncFixture()
  const folder = join(dir, 'skills', 'selected')
  let data: unknown = '# Selected'
  if (kind === 'bundle') {
    const { exportSkillBundle } = await import('../services/remoteHostSkillSync.js')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), '# Selected')
    writeFileSync(join(folder, 'extra'), 'asset')
    data = (await exportSkillBundle('selected', true, new AbortController().signal))[0]!.data
    await fs.rename(folder, join(dir, 'source'))
  }
  expect((await call()).ok).toBe(true)
  expect((await grant(true, 'extensions')).ok).toBe(true)
  const init = {
    method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() },
    body: JSON.stringify({ kind: 'skill', name: 'selected', data }),
  }
  expect(await (await call('/sync/preview', init)).json()).toMatchObject({ status: 'ready' })
  const write = fs.writeFile
  let switched = false
  const staging = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args)
    const file = String(args[0])
    if (!switched && (dirname(file) === folder || file.endsWith(join('new', 'SKILL.md')))) {
      switched = true
      writeFileSync(join(dir, 'remote-host-id'), randomUUID())
    }
  })
  try {
    const response = await call('/sync/apply', init)
    expect(switched).toBe(true)
    expect(await response.json()).toEqual({ status: 'failed' })
  } finally {
    staging.mockRestore()
  }
  await expect(fs.lstat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await call('/sync/apply', init)).status).toBe(409)
})

test.each(['device', 'host', 'request'] as const)('sync upgrade cancels staged preferences on %s change', async change => {
  const { dir, call, device, identity } = syncFixture()
  const settingsPath = join(dir, 'settings.json')
  const original = JSON.stringify({ language: 'zh', future: { keep: true } })
  writeFileSync(settingsPath, original)
  const request = new AbortController()
  const init = {
    method: 'POST', headers: { [REMOTE_HOST_HEADER]: identity() }, signal: request.signal,
    body: JSON.stringify({ kind: 'settings', name: 'preferences', data: { language: 'en' } }),
  }
  expect((await call()).ok).toBe(true)
  expect(await (await call('/sync/preview', init)).json()).toEqual({ status: 'ready' })
  let staged = false
  const write = fs.writeFile
  const pending = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args)
    if (!String(args[0]).startsWith(settingsPath + '.tmp.')) return
    staged = true
    if (change === 'host') writeFileSync(join(dir, 'remote-host-id'), randomUUID())
    else if (change === 'device') device.abort()
    else request.abort()
  })
  try {
    const response = await call('/sync/apply', init)
    expect(staged).toBe(true)
    expect(await response.json()).toEqual({ status: 'failed' })
  } finally {
    pending.mockRestore()
  }
  expect(readFileSync(settingsPath, 'utf8')).toBe(original)
  expect((await fs.readdir(dir)).some(file => file.startsWith('settings.json.tmp.'))).toBe(false)
  if (change === 'request') {
    expect(await (await call('/sync/apply', { ...init, signal: undefined })).json()).toEqual({ status: 'added' })
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ language: 'en', future: { keep: true } })
  }
})

function providerImport(hostId: string) {
  const data = {
    presetId: 'custom', name: 'Imported', apiKey: 'fixture-key', baseUrl: 'https://fixture.invalid',
    models: { main: 'fixture', sonnet: '', opus: '', haiku: '' },
  }
  const init = {
    method: 'POST', headers: { [REMOTE_HOST_HEADER]: hostId },
    body: JSON.stringify({ kind: 'provider', name: data.name, data }),
  }
  return { data, init }
}

test.each(['Imported', '  Imported  '])('sync upgrade preserves a same-name local provider %j committed between preview and the queued import', async localName => {
  const { call, identity } = syncFixture()
  const { ProviderService } = await import('../services/providerService.js')
  const { data, init } = providerImport(identity())
  expect((await call()).ok).toBe(true)
  expect(await (await call('/sync/preview', init)).json()).toEqual({ status: 'ready' })
  const local = new ProviderService()
  const insert = ProviderService.prototype.importProviders
  const concurrent = spyOn(ProviderService.prototype, 'importProviders').mockImplementationOnce(async (...args) => {
    await insert.call(local, [{ ...data, name: localName, apiKey: 'local-fixture' }])
    return insert.call(local, ...args)
  })
  try {
    expect(await (await call('/sync/apply', init)).json()).toEqual({ status: 'conflict' })
  } finally {
    concurrent.mockRestore()
  }
  const stored = await local.listProviders()
  expect(stored.providers.map(provider => [provider.name, provider.apiKey])).toEqual([[localName, 'local-fixture']])
  expect(stored.activeId).toBeNull()
})

test('sync upgrade lets only one concurrent provider apply win without changing the active model', async () => {
  const { call, identity } = syncFixture()
  const { ProviderService } = await import('../services/providerService.js')
  const { data, init } = providerImport(identity())
  const service = new ProviderService()
  const active = await service.addProvider({ ...data, name: 'Active', models: { ...data.models, main: 'original' } })
  await service.activateProvider(active.id)
  expect((await call()).ok).toBe(true)
  const apply = async () => (await (await call('/sync/apply', init)).json()).status
  expect((await Promise.all([apply(), apply()])).sort()).toEqual(['added', 'conflict'])
  expect(await apply()).toBe('conflict')
  const reopened = await new ProviderService().listProviders()
  expect(reopened.providers.map(item => item.name)).toEqual(['Active', 'Imported'])
  expect(reopened.activeId).toBe(active.id)
  expect(reopened.providers[0]?.models.main).toBe('original')
  // The local import command still permits intentionally duplicated names.
  expect(await service.importProviders([data, data])).toHaveLength(2)
})

test.each(['device', 'host'] as const)('sync upgrade cancels a staged provider import on %s change', async change => {
  const { dir, call, device, identity } = syncFixture()
  const { ProviderService } = await import('../services/providerService.js')
  const service = new ProviderService()
  const { data, init } = providerImport(identity())
  const active = await service.addProvider({ ...data, name: 'Active' })
  await service.activateProvider(active.id)
  expect((await call()).ok).toBe(true)
  expect(await (await call('/sync/preview', init)).json()).toEqual({ status: 'ready' })
  let staged = false
  let stagedPath = ''
  const write = fs.writeFile
  const pending = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args)
    if (!String(args[0]).includes('providers.json.tmp.')) return
    staged = true
    stagedPath = String(args[0])
    if (change === 'device') device.abort()
    else writeFileSync(join(dir, 'remote-host-id'), randomUUID())
  })
  try {
    const response = await call('/sync/apply', init)
    expect(staged).toBe(true)
    expect(await response.json()).toEqual({ status: 'failed' })
  } finally {
    pending.mockRestore()
  }
  const saved = await new ProviderService().listProviders()
  expect(await fs.readdir(dirname(stagedPath))).not.toContainEqual(expect.stringContaining('providers.json.tmp.'))
  expect(saved.providers.map(provider => provider.name)).toEqual(['Active'])
  expect(saved.activeId).toBe(active.id)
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
