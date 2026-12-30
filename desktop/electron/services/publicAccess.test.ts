import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { PublicAccessManager, PUBLIC_ACCESS_CONSENT_VERSION, classifyPublicAccessError, migratePublicAccessSettings, readPublicAccessControlResponse } from './publicAccess'
import { CloudflareTunnelError, type CloudflareTunnelExit, type CloudflareTunnelOptions, type CloudflareTunnelRoute, type CloudflareTunnelRouteWait } from './cloudflareTunnel'
import { ElectronServerRuntime } from './serverRuntime'

const directories: string[] = []
const managers: PublicAccessManager[] = []
const quick = { mode: 'quick' as const, customUrl: '', localPort: 17463 }
const fakeToken = 'eyJhIjoiZmFrZS1maXh0dXJlLXRva2VuIiwicyI6ImZha2UifQ=='
const named = { mode: 'named' as const, customUrl: 'https://phone.example.test', localPort: 17463, tunnelToken: fakeToken }
const tokenOnly = { ...named, customUrl: '' }
const gatewayRoute = { hostname: 'phone.example.test', service: 'http://127.0.0.1:17463' }
const tunnelId = '0d9c6c2e-4f5a-4b7e-9c1d-2e3f4a5b6c7d'
const credential = btoa(JSON.stringify({ a: '0123456789abcdef0123456789abcdef', t: tunnelId, s: btoa('fake-tunnel-secret-for-tests') }))

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.dispose()))
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }))
  vi.useRealTimers()
})

async function advance(milliseconds: number) {
  vi.advanceTimersByTime(milliseconds)
  for (let index = 0; index < 30; index++) await Promise.resolve()
}

function fixture(saved?: unknown) {
  const directory = mkdtempSync(path.join(tmpdir(), 'cloudflare-host-test-'))
  directories.push(directory)
  const file = path.join(directory, 'public-access-private.json')
  if (saved !== undefined) writeFileSync(file, typeof saved === 'string' || Buffer.isBuffer(saved) ? saved : JSON.stringify(saved))
  let reachable = true
  let proxyUrl: string | null = null
  const request = vi.fn(async (route: string, _method?: string, body?: unknown): Promise<unknown> => {
    if (route === '/enable') return { port: (body as { port: number }).port }
    if (route === '/network') return { proxyUrl }
    if (route === '/verify') return { ok: reachable }
    return {}
  })
  const exits = new Set<(exit: CloudflareTunnelExit) => void>()
  const stop = vi.fn(async () => {})
  let routes: CloudflareTunnelRoute[] | null = null
  const routeWaiters = new Set<() => void>()
  // Same contract as the connector: wait while the caller has already seen the current routes.
  const publishedRoutes = vi.fn(async (seen: CloudflareTunnelRoute[] | null, wait: CloudflareTunnelRouteWait = {}) => {
    if (routes === seen && !wait.signal?.aborted) {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const release = () => { clearTimeout(timer); routeWaiters.delete(release); resolve() }
        routeWaiters.add(release)
        wait.signal?.addEventListener('abort', release, { once: true })
        if (wait.timeoutMs !== undefined) timer = setTimeout(release, wait.timeoutMs)
      })
    }
    return routes
  })
  const startTunnel = vi.fn(async (options: CloudflareTunnelOptions) => ({
    url: options.mode === 'named' ? null : 'https://fixture-phone.trycloudflare.com',
    publishedRoutes,
    stop,
    onExit(callback: (exit: CloudflareTunnelExit) => void) { exits.add(callback); return () => { exits.delete(callback) } },
  }))
  const powerMonitor = new EventEmitter()
  const manager = new PublicAccessManager({ directory, backend: { request: request as never }, startTunnel, powerMonitor })
  managers.push(manager)
  return { directory, file, request, manager, startTunnel, stop, publishedRoutes, powerMonitor,
    reachable(value: boolean) { reachable = value }, proxy(value: string | null) { proxyUrl = value },
    routes(value: CloudflareTunnelRoute[] | null) { routes = value; for (const release of [...routeWaiters]) release() },
    exit() { for (const callback of [...exits]) callback({ code: 1, signal: null }) },
  }
}

describe('Cloudflare settings migration', () => {
  it.each([
    { version: 1, authtoken: 'fake-retired-secret', autoStart: true, consentVersion: 2 },
    { version: 3, mode: 'ngrok', authtoken: 'fake-retired-secret', customUrl: '', localPort: 17463, autoStart: true, consentVersion: 2 },
    { version: 3, mode: 'custom', customUrl: 'https://old.example.test', localPort: 18321, autoStart: true, consentVersion: 2 },
    { version: 4, mode: 'tailscale', customUrl: 'https://desktop.fixture.ts.net', localPort: 17463, autoStart: true, consentVersion: 3 },
  ])('migrates the old transport without granting public access and preserves private data: %j', async saved => {
    const original = { ...saved, futureSetting: { enabled: true } }
    const f = fixture(original)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', mode: 'quick', customUrl: '', autoStart: false, consentVersion: 0, migrationRequired: true, tokenSet: false })
    await f.manager.restore()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.startTunnel).not.toHaveBeenCalled()
    expect(JSON.stringify(f.manager.getStatus())).not.toContain('fake-retired-secret')
    const persisted = JSON.parse(readFileSync(f.file, 'utf8'))
    expect(persisted).toMatchObject({ version: 6, futureSetting: { enabled: true }, legacyRemoteConfiguration: original, p2pEnabled: true })
    expect(migratePublicAccessSettings(persisted)).toEqual(persisted)
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION - 1)).rejects.toThrow('consent')
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', migrationRequired: false })
    expect(JSON.parse(readFileSync(f.file, 'utf8')).legacyRemoteConfiguration).toEqual(original)
  })

  it('migrates a new profile into disabled Quick mode and preserves newer unknown fields', () => {
    expect(migratePublicAccessSettings({})).toEqual({ version: 6, ...quick, tunnelToken: '', autoStart: false, consentVersion: 0, migrationRequired: false, p2pEnabled: true })
    expect(migratePublicAccessSettings({ ...named, version: 8, future: 7, autoStart: true, consentVersion: 4 })).toMatchObject({ version: 8, future: 7, autoStart: true, consentVersion: 4 })
  })

  it('a version 5 file gains direct connections switched on and keeps everything else', async () => {
    const saved = { ...quick, version: 5, tunnelToken: '', autoStart: true, consentVersion: 4, migrationRequired: false, futureSetting: { kept: true } }
    const f = fixture(saved)
    expect(f.manager.getStatus().p2pEnabled).toBe(true)
    const persisted = JSON.parse(readFileSync(f.file, 'utf8'))
    expect(persisted).toEqual({ ...saved, version: 6, p2pEnabled: true })
    // An explicit opt-out survives every later migration.
    expect(migratePublicAccessSettings({ ...persisted, p2pEnabled: false }).p2pEnabled).toBe(false)
  })

  it('switching direct connections persists and notifies without touching the tunnel', async () => {
    const states: Array<boolean | undefined> = []
    const f = fixture()
    const manager = new PublicAccessManager({ directory: f.directory, backend: { request: f.request as never }, startTunnel: f.startTunnel, onState: status => states.push(status.p2pEnabled) })
    managers.push(manager)
    expect(manager.setP2PEnabled(false).p2pEnabled).toBe(false)
    expect(manager.setP2PEnabled(false).p2pEnabled).toBe(false)
    expect(JSON.parse(readFileSync(f.file, 'utf8')).p2pEnabled).toBe(false)
    expect(states).toEqual([false])
    expect(f.request).not.toHaveBeenCalled()
  })

  it('reports connection state changes so the P2P endpoint can follow them', async () => {
    const seen: string[] = []
    const f = fixture()
    const manager = new PublicAccessManager({ directory: f.directory, backend: { request: f.request as never }, startTunnel: f.startTunnel, onState: status => seen.push(status.state) })
    managers.push(manager)
    await manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await manager.stop()
    expect(seen).toEqual(['connecting', 'online', 'disabled'])
  })

  it.each(['{broken', { mode: 'unknown' }, { ...quick, version: 5, localPort: null }, { ...named, tunnelToken: 'fake\nsecret' }, { version: 4, mode: 'tailscale', customUrl: 'http://unsafe.test', localPort: 17463 }])('preserves corrupt or invalid saved settings: %j', async saved => {
    const f = fixture(saved)
    const serialized = typeof saved === 'string' ? saved : JSON.stringify(saved)
    await f.manager.restore()
    expect(f.manager.getStatus()).toMatchObject({ state: 'unconfigured', error: 'configuration' })
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow('Configuration')
    expect(f.request).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(serialized)
    await f.manager.configure(quick)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', error: null })
  })

  it.each(['{broken', { ...named, version: 5, tunnelToken: 'fake\nsecret' }])('switching direct connections never overwrites invalid saved settings: %j', saved => {
    const f = fixture(saved)
    const serialized = typeof saved === 'string' ? saved : JSON.stringify(saved)
    expect(() => f.manager.setP2PEnabled(false)).toThrow('configuration')
    expect(readFileSync(f.file, 'utf8')).toBe(serialized)
    expect(f.manager.getStatus()).toMatchObject({ state: 'unconfigured', error: 'configuration', p2pEnabled: true })
  })

  it.each(['{broken', { ...named, version: 5, tunnelToken: 'fake\nsecret' }])('switching auto start never overwrites invalid saved settings: %j', saved => {
    const f = fixture(saved)
    const serialized = typeof saved === 'string' ? saved : JSON.stringify(saved)
    expect(() => f.manager.setAutoStart(true)).toThrow('configuration')
    expect(readFileSync(f.file, 'utf8')).toBe(serialized)
    expect(f.manager.getStatus()).toMatchObject({ state: 'unconfigured', error: 'configuration' })
  })
})

describe('public access settings write protection', () => {
  const saved = { ...quick, version: 6, autoStart: true, consentVersion: PUBLIC_ACCESS_CONSENT_VERSION }
  const future = JSON.stringify({ ...saved, version: 8, extra: { keep: true } }, null, 2)

  it.each([
    '"version":9,"ver\\u0073ion":6',
    '"version":6.0000000000000001',
    '"version":6,"autoStart":false,"autoStart":true',
  ])('denies restoration and explicit replacement of ambiguous settings %s', async fields => {
    const original = JSON.stringify(saved).replace('"version":6,"autoStart":true', fields.includes('autoStart') ? fields : fields + ',"autoStart":true')
    const f = fixture(original)
    expect(await f.manager.restore()).toMatchObject({ state: 'unconfigured', error: 'configuration', autoStart: false })
    await expect(f.manager.configure(quick)).rejects.toThrow(/configuration/i)
    expect(f.startTunnel).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(original)
  })

  it('never restores a rounded consent version and preserves precise private extensions', async () => {
    const original = JSON.stringify(saved).replace(/"consentVersion":\d+/, '"consentVersion":' + PUBLIC_ACCESS_CONSENT_VERSION + '.0000000000000001,"extension":9007199254740993')
    const f = fixture(original)
    await f.manager.restore()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.startTunnel).not.toHaveBeenCalled()
    f.manager.setAutoStart(false)
    expect(readFileSync(f.file, 'utf8')).toContain('9007199254740993')
  })

  it('keeps precise private fields during explicit repair and accepts malformed JSON reset', async () => {
    const f = fixture('{"mode":"quick","localPort":null,"extension":9007199254740993}')
    await f.manager.configure(quick)
    expect(readFileSync(f.file, 'utf8')).toContain('9007199254740993')
    const malformed = fixture('{"id":9007199254740993,')
    await malformed.manager.configure(quick)
    expect(malformed.manager.getStatus()).toMatchObject({ state: 'disabled', autoStart: false })
  })

  it('keeps an invalid numeric document intact until explicit repair', async () => {
    const original = '9007199254740993'
    const f = fixture(original)
    expect(f.manager.getStatus()).toMatchObject({ state: 'unconfigured', error: 'configuration' })
    expect(readFileSync(f.file, 'utf8')).toBe(original)
    await f.manager.configure(quick)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual(migratePublicAccessSettings({}))
  })

  it('protects damaged UTF-8 through startup, switches and explicit configuration', async () => {
    const bytes = Buffer.from(JSON.stringify({ ...saved, extra: '~' }))
    bytes[bytes.indexOf('~')] = 0xff
    const f = fixture(bytes)
    expect(readFileSync(f.file)).toEqual(bytes)
    expect(await f.manager.restore()).toMatchObject({ error: 'configuration', autoStart: false })
    expect(f.request).not.toHaveBeenCalled()
    expect(() => f.manager.setAutoStart(false)).toThrow()
    await expect(f.manager.configure(quick)).rejects.toThrow()
    expect(readFileSync(f.file)).toEqual(bytes)
  })

  it('checks the version after a UTF-8 BOM before allowing explicit repair', async () => {
    const original = '\uFEFF' + future
    const f = fixture(original)
    await expect(f.manager.configure(quick)).rejects.toThrow(/configuration/i)
    expect(readFileSync(f.file, 'utf8')).toBe(original)
  })

  it('migrates supported UTF-8 BOM settings without losing extensions or an opt-out', () => {
    const original = { ...quick, version: 5, p2pEnabled: false, extra: '保留' }
    const f = fixture('\uFEFF' + JSON.stringify(original))
    expect(f.manager.getStatus()).toMatchObject({ error: null, p2pEnabled: false })
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toMatchObject({ ...original, version: 6 })
  })

  it.each([{ version: 8 }, { version: '6' }, { version: null }, { version: -1 }, { version: 5.5 }, { schemaVersion: 8 }])(
    'leaves unsupported settings untouched through launch, restore and reconfiguration: %j',
    async marker => {
      const original = JSON.stringify({ ...saved, ...marker, extra: true }, null, 2)
      const f = fixture(original)
      expect(readFileSync(f.file, 'utf8')).toBe(original)
      expect(await f.manager.restore()).toMatchObject({ state: 'unconfigured', error: 'configuration', autoStart: false })
      await expect(f.manager.configure(named)).rejects.toThrow(/configuration/i)
      expect(f.request).not.toHaveBeenCalled()
      await f.manager.stop()
      expect(() => f.manager.setP2PEnabled(false)).toThrow(/configuration/i)
      expect(() => f.manager.setAutoStart(true)).toThrow(/configuration/i)
      await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow(/configuration/i)
      expect(f.startTunnel).not.toHaveBeenCalled()
      expect(readFileSync(f.file, 'utf8')).toBe(original)
    },
  )

  it.each([future, '{"version":"8"}', '{broken', null])('rejects stale changes after replacement or deletion: %s', async replacement => {
    const f = fixture({ ...quick, version: 6 })
    if (replacement === null) rmSync(f.file)
    else writeFileSync(f.file, replacement)
    expect(() => f.manager.setP2PEnabled(false)).toThrow(/configuration/i)
    expect(() => f.manager.setAutoStart(true)).toThrow(/configuration/i)
    await expect(f.manager.configure(named)).rejects.toThrow(/configuration/i)
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow(/configuration/i)
    expect(f.manager.getStatus()).toMatchObject({ mode: 'quick', autoStart: false, p2pEnabled: true, consentVersion: 0 })
    expect(f.request).not.toHaveBeenCalled()
    expect(f.startTunnel).not.toHaveBeenCalled()
    if (replacement === null) expect(fs.existsSync(f.file)).toBe(false)
    else expect(readFileSync(f.file, 'utf8')).toBe(replacement)
  })

  it('keeps corruption protected across a stop until an explicit repair of the same record', async () => {
    const f = fixture('{broken')
    await f.manager.stop()
    expect(() => f.manager.setAutoStart(true)).toThrow(/configuration/i)
    expect(readFileSync(f.file, 'utf8')).toBe('{broken')
    await f.manager.configure(quick)
    expect(f.manager.setAutoStart(true)).toMatchObject({ state: 'disabled', error: null, autoStart: true })
  })

  it('preserves extensions and an opt-out when explicitly replacing an invalid listener', async () => {
    const f = fixture({ ...saved, localPort: null, p2pEnabled: false, extra: { keep: 7 } })
    expect(f.manager.getStatus().error).toBe('configuration')
    await f.manager.configure(quick)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toMatchObject({
      ...quick, autoStart: false, consentVersion: 0, p2pEnabled: false, extra: { keep: 7 },
    })
  })

  it('merges only the changed switch with the latest settings and honours removed fields', () => {
    const f = fixture({ ...saved, removed: true })
    const latest = { ...saved, autoStart: false, extra: { keep: [1, 2] } }
    writeFileSync(f.file, JSON.stringify(latest))
    expect(f.manager.setP2PEnabled(false)).toMatchObject({ autoStart: false, p2pEnabled: false })
    const updated = JSON.parse(readFileSync(f.file, 'utf8'))
    expect(updated).toMatchObject({ ...latest, p2pEnabled: false })
    expect(updated).not.toHaveProperty('removed')
    writeFileSync(f.file, JSON.stringify({ ...updated, extra: 7, p2pEnabled: true }))
    expect(f.manager.setAutoStart(true)).toMatchObject({ autoStart: true, p2pEnabled: true })
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toMatchObject({ extra: 7, p2pEnabled: true, autoStart: true })
  })

  it('keeps an explicit route clear and the latest extensions when a save waits for shutdown', async () => {
    const f = fixture({ ...named, version: 6, requireCustomUrl: true })
    const pending = f.manager.configure({ ...tokenOnly, tunnelToken: '' })
    const latest = { ...named, version: 6, requireCustomUrl: true, extra: 'later', p2pEnabled: false }
    writeFileSync(f.file, JSON.stringify(latest))
    await pending
    const updated = JSON.parse(readFileSync(f.file, 'utf8'))
    expect(updated).toMatchObject({ ...tokenOnly, extra: 'later', p2pEnabled: false, consentVersion: 0 })
    expect(updated).not.toHaveProperty('requireCustomUrl')
    expect(f.manager.getStatus()).toMatchObject({ tokenSet: true, customUrl: '', p2pEnabled: false })
  })

  it('rechecks the destination after shutdown and discards an interrupted configuration', async () => {
    const f = fixture(saved)
    const pending = f.manager.configure(named)
    expect(f.request).toHaveBeenCalledWith('/disable', 'POST')
    writeFileSync(f.file, future)
    await expect(pending).rejects.toThrow(/configuration/i)
    expect(readFileSync(f.file, 'utf8')).toBe(future)
    expect(f.manager.getStatus()).toMatchObject({ mode: 'quick', tokenSet: false, consentVersion: PUBLIC_ACCESS_CONSENT_VERSION })
  })

  it.each([{ autoStart: false }, { consentVersion: 0 }, { localPort: 18321 }])('does not restore stale consent or a changed listener: %j', async patch => {
    const f = fixture(saved)
    const latest = JSON.stringify({ ...saved, ...patch })
    writeFileSync(f.file, latest)
    await f.manager.restore()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.startTunnel).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(latest)
  })

  it('reflects an explicit auto-start opt-out even when no write is needed', async () => {
    const f = fixture(saved)
    const latest = JSON.stringify({ ...saved, autoStart: false, p2pEnabled: false })
    writeFileSync(f.file, latest)
    expect(await f.manager.restore()).toMatchObject({ autoStart: false, p2pEnabled: false, state: 'disabled' })
    expect(f.request).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(latest)
  })

  it('blocks writes after a read error even during explicit configuration, then allows retry', async () => {
    const f = fixture({ ...quick, version: 6, extra: true })
    const before = readFileSync(f.file, 'utf8')
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    })
    try {
      expect(() => f.manager.setP2PEnabled(false)).toThrow()
      await expect(f.manager.configure(named)).rejects.toThrow()
    } finally {
      failure.mockRestore()
    }
    expect(f.manager.getStatus()).toMatchObject({ mode: 'quick', p2pEnabled: true })
    expect(readFileSync(f.file, 'utf8')).toBe(before)
    f.manager.setP2PEnabled(false)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toMatchObject({ extra: true, p2pEnabled: false })
  })

  it('does not treat an initial read failure as a corrupt file the user can reset', async () => {
    const original = JSON.stringify({ ...saved, extra: 'keep' })
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    })
    let f: ReturnType<typeof fixture>
    try {
      f = fixture(original)
    } finally {
      failure.mockRestore()
    }
    await f.manager.restore()
    await expect(f.manager.configure(named)).rejects.toThrow(/configuration/i)
    expect(f.request).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(original)
  })

  it('cannot repair a different file after a corrupt launch', async () => {
    const f = fixture('{broken')
    writeFileSync(f.file, future)
    await expect(f.manager.configure(quick)).rejects.toThrow(/configuration/i)
    expect(readFileSync(f.file, 'utf8')).toBe(future)
  })

  it('refuses explicit repair after an identical damaged file replaces the original', async () => {
    const f = fixture('{broken')
    const pending = f.manager.configure(quick)
    writeFileSync(f.file + '.next', '{broken')
    fs.renameSync(f.file + '.next', f.file)
    await expect(pending).rejects.toThrow(/changed/)
    expect(readFileSync(f.file, 'utf8')).toBe('{broken')
    expect(f.manager.getStatus()).toMatchObject({ state: 'unconfigured', error: 'configuration' })
  })

  it('keeps a replacement made while staging the new settings', () => {
    const f = fixture(saved)
    const originalWrite = fs.writeFileSync
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      originalWrite(target, data, options)
      originalWrite(f.file, future)
    })
    try {
      expect(() => f.manager.setAutoStart(false)).toThrow(/configuration/i)
    } finally {
      write.mockRestore()
    }
    expect(readFileSync(f.file, 'utf8')).toBe(future)
    expect(f.manager.getStatus().autoStart).toBe(true)
    expect(fs.readdirSync(f.directory)).toEqual([path.basename(f.file)])
  })

  it('does not publish a switch change or leave temporary data after a failed replacement', () => {
    const f = fixture(saved)
    const onState = vi.fn()
    const manager = new PublicAccessManager({ directory: f.directory, backend: { request: f.request as never }, startTunnel: f.startTunnel, onState })
    managers.push(manager)
    const before = readFileSync(f.file, 'utf8')
    const failure = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture rename failure') })
    try {
      expect(() => manager.setP2PEnabled(false)).toThrow()
    } finally {
      failure.mockRestore()
    }
    expect(manager.getStatus().p2pEnabled).toBe(true)
    expect(onState).not.toHaveBeenCalled()
    expect(readFileSync(f.file, 'utf8')).toBe(before)
    expect(fs.readdirSync(f.directory)).toEqual([path.basename(f.file)])
    manager.setP2PEnabled(false)
    expect(onState).toHaveBeenCalledTimes(1)
  })

  it('abandons a scheduled retry when the file is upgraded during the delay', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.exit()
    await advance(0)
    expect(f.manager.getStatus().state).toBe('reconnecting')
    writeFileSync(f.file, future)
    await advance(1000)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'configuration' })
    expect(readFileSync(f.file, 'utf8')).toBe(future)
  })

  it('cancels a pending retry after a manual start failed to read its settings', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.exit()
    await advance(0)
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    })
    try {
      await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow(/configuration/i)
    } finally {
      failure.mockRestore()
    }
    await advance(1000)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'configuration' })
  })
})

describe('Cloudflare gateway lifecycle', () => {
  it('starts Quick without manual configuration and marks online only after verification', async () => {
    const f = fixture()
    await f.manager.restore()
    expect(f.request).not.toHaveBeenCalled()
    const results = await Promise.all([f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION), f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)])
    expect(results[0]).toEqual(results[1])
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
    expect(f.startTunnel.mock.calls[0]![0]).toMatchObject({ mode: 'quick', localPort: 17463 })
    expect(f.request.mock.calls.map(([route]) => route)).toEqual(['/enable', '/network', '/origin', '/verify'])
    expect(f.request).toHaveBeenCalledWith('/enable', 'POST', { port: 17463 })
    expect(f.request).toHaveBeenCalledWith('/origin', 'PUT', { publicUrl: 'https://fixture-phone.trycloudflare.com' })
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', phase: null, publicUrl: 'https://fixture-phone.trycloudflare.com' })
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
  })

  it('keeps the named token private, retains it on an empty save, and restores only opted-in access', async () => {
    const f = fixture()
    f.routes([gatewayRoute])
    await f.manager.configure({ ...named, customUrl: 'https://PHONE.example.test/' })
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.startTunnel.mock.calls[0]![0]).toMatchObject({ mode: 'named', token: fakeToken })
    expect(f.manager.getStatus()).toMatchObject({ mode: 'named', tokenSet: true, publicUrl: named.customUrl })
    expect(JSON.stringify(f.manager.getStatus())).not.toContain(fakeToken)
    expect(JSON.stringify(f.manager.getStatus())).not.toContain('tunnelToken')
    if (process.platform !== 'win32') expect(statSync(f.file).mode & 0o777).toBe(0o600)
    await f.manager.configure({ ...named, tunnelToken: '' })
    expect(f.manager.getStatus().state).toBe('online')
    f.manager.setAutoStart(true)
    await f.manager.stop()
    const restored = new PublicAccessManager({ directory: f.directory, backend: { request: f.request as never }, startTunnel: f.startTunnel })
    managers.push(restored)
    await restored.restore()
    expect(restored.getStatus().state).toBe('online')
    await restored.configure({ ...named, customUrl: 'https://second.example.test', tunnelToken: '' })
    expect(restored.getStatus()).toMatchObject({ state: 'disabled', consentVersion: 0 })
    f.startTunnel.mockClear()
    await restored.restore()
    expect(f.startTunnel).not.toHaveBeenCalled()
  })

  it('rejects malformed configuration before disturbing an active connection', async () => {
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.request.mockClear()
    for (const patch of [{ mode: 'tailscale' }, { mode: 'ngrok' }, { localHost: '0.0.0.0' }, { customUrl: 'https://wrong.example.test' }, { localPort: 80 }]) await expect(f.manager.configure({ ...quick, ...patch } as never)).rejects.toThrow('configuration')
    expect(f.request).not.toHaveBeenCalled()
    expect(f.manager.getStatus().state).toBe('online')
  })

  it('passes the saved network proxy to the connector without exposing it in status', async () => {
    const f = fixture()
    const proxy = 'http://fixture:fake-password@127.0.0.1:8888'
    f.proxy(proxy)
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.startTunnel.mock.calls[0]![0].proxyUrl).toBe(proxy)
    expect(JSON.stringify(f.manager.getStatus())).not.toContain('fake-password')
  })

  it('never advertises an unverified hostname and retries recoverable network failures', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.reachable(false)
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'reconnecting', error: 'network', publicUrl: null })
    expect(f.stop).toHaveBeenCalledTimes(1)
    expect(f.request.mock.calls.filter(([route]) => route === '/verify')).toHaveLength(3)
    f.reachable(true)
    await advance(1000)
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', error: null })
    await f.manager.stop()
    await advance(60000)
    expect(f.startTunnel).toHaveBeenCalledTimes(2)
  })

  it('names the saved tunnel without exposing its credential', async () => {
    const f = fixture()
    expect(f.manager.getStatus().tunnelId).toBeNull()
    await f.manager.configure({ ...named, tunnelToken: credential })
    expect(f.manager.getStatus()).toMatchObject({ tokenSet: true, tunnelId })
    expect(JSON.stringify(f.manager.getStatus())).not.toContain(credential)
    await f.manager.configure({ ...named, tunnelToken: fakeToken })
    expect(f.manager.getStatus()).toMatchObject({ tokenSet: true, tunnelId: null })
  })

  it('reports a token Cloudflare refuses and does not retry it as a network outage', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.configure(named)
    f.startTunnel.mockRejectedValueOnce(new CloudflareTunnelError('token', 'fixture refusal'))
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'token', publicUrl: null })
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST')
    await advance(60000)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
  })

  it('enables a fixed domain with only a token and keeps the connector registered until Cloudflare routes a hostname to it', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.configure(tokenOnly)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', tokenSet: true, customUrl: '' })
    f.request.mockClear()
    const started = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await advance(0)
    await advance(5000)
    // The setup wizard needs a live connector before it offers the route step, so start returns while waiting.
    expect(await started).toMatchObject({ state: 'connecting', phase: 'routing', error: null, publicUrl: null })
    expect(f.request.mock.calls.map(([route]) => route)).toEqual(['/enable', '/network'])
    await advance(10 * 60_000)
    expect(f.manager.getStatus()).toMatchObject({ state: 'connecting', phase: 'routing' })
    expect(f.stop).not.toHaveBeenCalled()
    f.routes([{ hostname: 'blog.example.test', service: 'http://127.0.0.1:2368' }, { service: 'http_status:404' }])
    await advance(0)
    expect(f.manager.getStatus()).toMatchObject({ state: 'connecting', phase: 'routing', error: 'route' })
    f.routes([{ hostname: 'blog.example.test', service: 'http://127.0.0.1:2368' }, { hostname: 'Phone.Example.test', service: 'http://localhost:17463' }, { service: 'http_status:404' }])
    await advance(0)
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', phase: null, error: null, publicUrl: 'https://phone.example.test' })
    expect(f.request).toHaveBeenCalledWith('/origin', 'PUT', { publicUrl: 'https://phone.example.test' })
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
    expect(f.stop).not.toHaveBeenCalled()
  })

  it('requires the manually selected host across restart and waits for its corrected route', async () => {
    vi.useFakeTimers()
    const original = fixture({ ...named, version: 6, extra: 'keep' })
    await original.manager.configure({ ...named, requireCustomUrl: true })
    const saved = JSON.parse(readFileSync(original.file, 'utf8'))
    expect(saved).toMatchObject({ requireCustomUrl: true, extra: 'keep' })
    const restored = fixture(saved)
    const other = { ...gatewayRoute, hostname: 'other.example.test' }
    restored.routes([other])
    expect(await restored.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).toMatchObject({
      phase: 'routing', error: 'route', publicUrl: null, requireCustomUrl: true,
    })
    expect(restored.request.mock.calls.map(([route]) => route)).toEqual(['/enable', '/network'])
    restored.routes([other, gatewayRoute])
    await advance(0)
    expect(restored.manager.getStatus()).toMatchObject({ state: 'online', publicUrl: named.customUrl, error: null })
    expect(restored.request.mock.calls.filter(([route]) => route === '/origin')).toEqual([
      ['/origin', 'PUT', { publicUrl: named.customUrl }],
    ])
    await restored.manager.configure(tokenOnly)
    expect(JSON.parse(readFileSync(restored.file, 'utf8')).requireCustomUrl).toBeUndefined()
    expect(await restored.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).toMatchObject({ publicUrl: 'https://other.example.test' })
  })

  it.each([tokenOnly, named])('retains legacy automatic and preferred address selection: $customUrl', async saved => {
    const host = fixture({ version: 6, ...saved })
    host.routes([{ ...gatewayRoute, hostname: 'other.example.test' }])
    expect(await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).toMatchObject({
      state: 'online', publicUrl: 'https://other.example.test',
    })
  })

  it('stops waiting for a route and closes the connector when the connection is turned off', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.configure(tokenOnly)
    const started = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await advance(0)
    await advance(5000)
    await started
    const signal = f.startTunnel.mock.calls[0]![0].signal!
    await f.manager.stop()
    expect(signal.aborted).toBe(true)
    expect(f.stop).toHaveBeenCalledTimes(1)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', phase: null, error: null, publicUrl: null })
    f.routes([gatewayRoute])
    await advance(60_000)
    expect(f.request.mock.calls.some(([route]) => route === '/origin')).toBe(false)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
  })

  it('keeps retrying an unreachable fixed domain whose route already reaches this gateway', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.configure(named)
    f.reachable(false)
    f.routes([{ hostname: 'phone.example.test', service: 'http://localhost:17463' }])
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'reconnecting', error: 'network' })
    f.reachable(true)
    await advance(1000)
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', error: null })
  })

  it('fails a fixed-port mismatch without launching a connector', async () => {
    const f = fixture()
    f.request.mockResolvedValueOnce({ port: 32123 })
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'configuration' })
    expect(f.startTunnel).not.toHaveBeenCalled()
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST')
  })

  it('reports missing runtime separately and never retries it as a network outage', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.startTunnel.mockRejectedValueOnce(new CloudflareTunnelError('runtime', 'fixture unavailable'))
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'runtime' })
    await advance(60000)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
  })

  it.each(['stop', 'dispose'] as const)('cancels a pending connector and discards a late result after %s', async action => {
    const f = fixture()
    let finish!: (value: Awaited<ReturnType<typeof f.startTunnel>>) => void
    let entered!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    f.startTunnel.mockImplementationOnce(async () => { entered(); return await new Promise(resolve => { finish = resolve }) })
    const connecting = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await entering
    const signal = f.startTunnel.mock.calls[0]![0].signal!
    const stopping = f.manager[action]()
    expect(signal.aborted).toBe(true)
    finish({ url: 'https://late.trycloudflare.com', stop: f.stop, publishedRoutes: f.publishedRoutes, onExit: () => () => {} })
    await Promise.all([connecting, stopping])
    expect(f.stop).toHaveBeenCalled()
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', publicUrl: null })
    expect(f.request.mock.calls.some(([route]) => route === '/origin')).toBe(false)
  })

  it('waits for aborted startup cleanup before disposal completes', async () => {
    const f = fixture()
    let entered!: () => void
    let aborted!: () => void
    let finishCleanup!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const aborting = new Promise<void>(resolve => { aborted = resolve })
    const cleanup = new Promise<void>(resolve => { finishCleanup = resolve })
    f.startTunnel.mockImplementationOnce(async options => {
      entered()
      await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => { aborted(); resolve() }, { once: true }))
      await cleanup
      const error = new Error('Fixture connector cancelled')
      error.name = 'AbortError'
      throw error
    })
    const connecting = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await entering
    let disposed = false
    const disposing = f.manager.dispose().then(() => { disposed = true })
    await aborting
    for (let index = 0; index < 30; index++) await Promise.resolve()
    const disposedBeforeCleanup = disposed
    finishCleanup()
    await Promise.all([connecting, disposing])
    expect(disposedBeforeCleanup).toBe(false)
    expect(disposed).toBe(true)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', error: null, publicUrl: null })
    expect(f.request).toHaveBeenCalledWith('/disable', 'POST')
  })

  it('waits for a late connector to close before disposal completes', async () => {
    const f = fixture()
    let entered!: () => void
    let finishStartup!: (value: Awaited<ReturnType<typeof f.startTunnel>>) => void
    let closing!: () => void
    let finishShutdown!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const closeStarted = new Promise<void>(resolve => { closing = resolve })
    const shutdown = new Promise<void>(resolve => { finishShutdown = resolve })
    f.startTunnel.mockImplementationOnce(async () => { entered(); return await new Promise(resolve => { finishStartup = resolve }) })
    f.stop.mockImplementationOnce(async () => { closing(); await shutdown })
    const connecting = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await entering
    let disposed = false
    const disposing = f.manager.dispose().then(() => { disposed = true })
    finishStartup({ url: 'https://late.trycloudflare.com', stop: f.stop, publishedRoutes: f.publishedRoutes, onExit: () => () => {} })
    await closeStarted
    for (let index = 0; index < 30; index++) await Promise.resolve()
    const disposedBeforeShutdown = disposed
    finishShutdown()
    await Promise.all([connecting, disposing])
    expect(disposedBeforeShutdown).toBe(false)
    expect(disposed).toBe(true)
    expect(f.stop).toHaveBeenCalledOnce()
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', publicUrl: null })
  })

  it('checks immediately on resume, serializes probes and releases the listener on recovery', async () => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.request.mockClear()
    let finish!: (value: { ok: boolean }) => void
    host.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await advance(29_000)
    host.powerMonitor.emit('resume')
    expect(host.request.mock.calls).toEqual([['/verify', 'POST']])
    host.powerMonitor.emit('resume')
    host.powerMonitor.emit('resume')
    await advance(30_000)
    expect(host.request).toHaveBeenCalledOnce()
    host.reachable(false)
    finish({ ok: false })
    await advance(0)
    expect(host.request.mock.calls.filter(([route]) => route === '/verify')).toHaveLength(2)
    expect(host.manager.getStatus().state).toBe('reconnecting')
    expect(host.powerMonitor.listenerCount('resume')).toBe(0)
    host.reachable(true)
    await advance(1000)
    expect(host.powerMonitor.listenerCount('resume')).toBe(1)
    await host.manager.stop()
    expect(host.powerMonitor.listenerCount('resume')).toBe(0)
  })

  it('checks an online gateway periodically and forgets a single failure after a success', async () => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.request.mockClear()
    host.request.mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'))
    await advance(30_000)
    await advance(30_000)
    host.reachable(false)
    await advance(30_000)
    expect(host.request.mock.calls).toEqual([
      ['/verify', 'POST'], ['/verify', 'POST'], ['/verify', 'POST'],
    ])
    expect(host.manager.getStatus()).toMatchObject({ state: 'online', publicUrl: 'https://fixture-phone.trycloudflare.com' })
    expect(host.stop).not.toHaveBeenCalled()
    expect(host.startTunnel).toHaveBeenCalledOnce()
  })

  it('recovers a restored named tunnel only after consecutive failed checks and resumes checking', async () => {
    vi.useFakeTimers()
    const host = fixture({ ...named, autoStart: true, consentVersion: PUBLIC_ACCESS_CONSENT_VERSION })
    host.routes([gatewayRoute])
    await host.manager.restore()
    host.reachable(false)
    await advance(30_000)
    expect(host.manager.getStatus().state).toBe('online')
    expect(host.stop).not.toHaveBeenCalled()
    await advance(30_000)
    expect(host.manager.getStatus()).toMatchObject({ state: 'reconnecting', publicUrl: null })
    expect(host.stop).toHaveBeenCalledOnce()
    expect(host.request).toHaveBeenLastCalledWith('/disable', 'POST', { reason: 'restart' })
    host.reachable(true)
    await advance(999)
    expect(host.startTunnel).toHaveBeenCalledOnce()
    await advance(1)
    expect(host.manager.getStatus()).toMatchObject({ state: 'online', publicUrl: named.customUrl })
    expect(host.startTunnel).toHaveBeenCalledTimes(2)
    host.request.mockClear()
    host.reachable(false)
    await advance(30_000)
    expect(host.request.mock.calls).toEqual([['/verify', 'POST']])
    expect(host.manager.getStatus().state).toBe('online')
  })

  it.each([true, false])('ignores a late gateway check (ok: %s) after the connector exits and is replaced', async ok => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.request.mockResolvedValueOnce({ ok: false })
    await advance(30_000)
    let finish!: (value: { ok: boolean }) => void
    host.request.mockClear()
    host.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await advance(30_000)
    await advance(30_000)
    expect(host.request.mock.calls).toEqual([['/verify', 'POST']])
    host.exit()
    await advance(0)
    await advance(1000)
    host.request.mockClear()
    finish({ ok })
    await advance(0)
    await advance(30_000)
    expect(host.request.mock.calls).toEqual([['/verify', 'POST']])
    expect(host.manager.getStatus().state).toBe('online')
    expect(host.stop).toHaveBeenCalledOnce()
    expect(host.startTunnel).toHaveBeenCalledTimes(2)
  })

  it('coalesces a health failure and tunnel exit into one recovery', async () => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.request.mockClear()
    host.request.mockResolvedValueOnce({ ok: false })
    await advance(30_000)
    host.request.mockImplementationOnce(async () => {
      host.exit()
      return { ok: false }
    })
    await advance(30_000)
    expect(host.request.mock.calls).toEqual([
      ['/verify', 'POST'], ['/verify', 'POST'], ['/disable', 'POST', { reason: 'restart' }],
    ])
    expect(host.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(1)
    await advance(1000)
    expect(host.startTunnel).toHaveBeenCalledTimes(2)
    expect(host.manager.getStatus().state).toBe('online')
  })

  it('honors an explicit stop during the delay before a health restart', async () => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.reachable(false)
    await advance(30_000)
    await advance(30_000)
    expect(host.manager.getStatus().state).toBe('reconnecting')
    await host.manager.stop()
    await advance(60_000)
    expect(host.request).toHaveBeenLastCalledWith('/disable', 'POST')
    expect(host.manager.getStatus().state).toBe('disabled')
    expect(host.startTunnel).toHaveBeenCalledOnce()
  })

  it.each(['stop', 'dispose'] as const)('clears scheduled gateway checks on %s', async action => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(vi.getTimerCount()).toBe(1)
    await host.manager[action]()
    expect(vi.getTimerCount()).toBe(0)
    host.request.mockClear()
    await advance(60_000)
    expect(host.request).not.toHaveBeenCalled()
    expect(host.startTunnel).toHaveBeenCalledOnce()
  })

  it('does not relaunch an unreachable tunnel when shutdown is unconfirmed', async () => {
    vi.useFakeTimers()
    const host = fixture()
    await host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    host.stop.mockRejectedValueOnce(new Error('Fixture still running'))
    host.reachable(false)
    await advance(30_000)
    host.request.mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'))
    await advance(30_000)
    expect(host.manager.getStatus()).toMatchObject({ state: 'failed', error: 'stop', publicUrl: null })
    await advance(60_000)
    expect(host.startTunnel).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await expect(host.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow('stop')
  })

  it('reconnects after an unexpected process exit and honors an explicit stop', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.exit()
    await advance(0)
    expect(f.manager.getStatus().state).toBe('reconnecting')
    await advance(1000)
    expect(f.manager.getStatus().state).toBe('online')
    expect(f.startTunnel).toHaveBeenCalledTimes(2)
    await f.manager.stop()
    f.exit()
    await advance(60000)
    expect(f.startTunnel).toHaveBeenCalledTimes(2)
  })

  it('a recovery restart keeps phone streams resumable; an explicit stop ends them', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.exit()
    await advance(0)
    expect(f.request.mock.calls.filter(([route]) => route === '/disable')).toEqual([['/disable', 'POST', { reason: 'restart' }]])
    await advance(1000)
    f.request.mockClear()
    await f.manager.serverUnavailable()
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST', { reason: 'restart' })
    f.request.mockClear()
    await f.manager.stop()
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST')
  })

  it('a failed automatic retry keeps phone streams resumable while it keeps retrying', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.request.mockClear()
    // cloudflared exits and the network is still down on the first retry.
    f.reachable(false)
    f.exit()
    await advance(0)
    await advance(1000)
    expect(f.manager.getStatus()).toMatchObject({ state: 'reconnecting', error: 'network' })
    const disables = f.request.mock.calls.filter(([route]) => route === '/disable')
    expect(disables).toEqual([['/disable', 'POST', { reason: 'restart' }], ['/disable', 'POST', { reason: 'restart' }]])
    f.reachable(true)
    await advance(2000)
    expect(f.manager.getStatus().state).toBe('online')
  })

  it('a failure that will not be retried ends phone streams', async () => {
    const f = fixture()
    // The gateway came up on another port: a configuration problem, not a network blip.
    f.request.mockImplementation(async (route: string) => route === '/enable' ? { port: 17464 } : {})
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'configuration' })
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST')
  })

  it('a tunnel recovery stays reconnecting until it is back online, without passing through disabled or failed', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const states: string[] = []
    const manager = new PublicAccessManager({ directory: f.directory, backend: { request: f.request as never }, startTunnel: f.startTunnel, onState: status => states.push(status.state) })
    managers.push(manager)
    await manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.reachable(false)
    f.exit()
    await advance(0)
    await advance(1000)
    f.reachable(true)
    await advance(2000)
    expect(manager.getStatus().state).toBe('online')
    expect(states).toEqual(['connecting', 'online', 'reconnecting', 'online'])
    states.length = 0
    await manager.serverUnavailable()
    expect(states).toEqual(['reconnecting'])
  })

  it('waits for cancelled startup cleanup before honoring a new enable request', async () => {
    const f = fixture()
    let finish!: (value: Awaited<ReturnType<typeof f.startTunnel>>) => void
    let entered!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    f.startTunnel.mockImplementationOnce(async () => { entered(); return await new Promise(resolve => { finish = resolve }) })
    const first = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    await entering
    await f.manager.stop()
    const second = f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.startTunnel).toHaveBeenCalledTimes(1)
    finish({ url: 'https://cancelled.trycloudflare.com', stop: f.stop, publishedRoutes: f.publishedRoutes, onExit: () => () => {} })
    await Promise.all([first, second])
    expect(f.stop).toHaveBeenCalledTimes(1)
    expect(f.startTunnel).toHaveBeenCalledTimes(2)
    expect(f.manager.getStatus().state).toBe('online')
  })

  it('closes the gateway even when connector shutdown fails and blocks another launch', async () => {
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.stop.mockRejectedValueOnce(new Error('fixture process did not exit'))
    await f.manager.stop()
    expect(f.request).toHaveBeenLastCalledWith('/disable', 'POST')
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'stop' })
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow('stop')
    await f.manager.stop()
    expect(f.stop).toHaveBeenCalledTimes(2)
    expect(f.manager.getStatus()).toMatchObject({ state: 'disabled', error: null })
  })

  it('cannot clear the stop error while a retained connector still refuses to exit', async () => {
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.stop.mockRejectedValueOnce(new Error('fixture still alive')).mockRejectedValueOnce(new Error('fixture still alive'))
    await f.manager.stop()
    await f.manager.stop()
    expect(f.stop).toHaveBeenCalledTimes(2)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'stop' })
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow('stop')
    await f.manager.stop()
    expect(f.stop).toHaveBeenCalledTimes(3)
    expect(f.manager.getStatus().state).toBe('disabled')
  })

  it('retains failed startup cleanup and blocks new launches until its child exits', async () => {
    const f = fixture()
    const retryStop = vi.fn(async () => {})
    f.startTunnel.mockRejectedValueOnce(new CloudflareTunnelError('runtime', 'fixture shutdown unconfirmed', retryStop))
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'stop' })
    await expect(f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)).rejects.toThrow('stop')
    await f.manager.stop()
    expect(retryStop).toHaveBeenCalledOnce()
    expect(f.manager.getStatus().state).toBe('disabled')
  })

  it.each(['active', 'stopped', 'consent withdrawn'])('resumes only a wanted gateway after an update fails (%s)', async state => {
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    expect(f.manager.getStatus()).toMatchObject({ state: 'online', autoStart: false })
    const source = readFileSync(path.join(import.meta.dirname, '../main.ts'), 'utf8')
    const start = source.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.updatePrepareInstall,')
    const end = source.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.updateCancelInstall,', start)
    let prepare!: () => Promise<void>
    const runtime = new ElectronServerRuntime({ desktopRoot: '/isolated/desktop', env: {} })
    vi.spyOn(runtime, 'stopAllAndWait').mockImplementation(async () => {
      // stopAll reports the sidecar loss again, after the first /disable.
      await f.manager.serverUnavailable()
      throw new Error('Runtime processes did not exit')
    })
    runInNewContext(source.slice(start, end), {
      ELECTRON_IPC_CHANNELS: { updatePrepareInstall: 'prepare' },
      isQuitting: false,
      registerHandler: (_channel: string, handler: typeof prepare) => { prepare = handler },
      publicAccessManager: f.manager,
      getUpdaterService: () => ({ assertMacDownloadSettled: vi.fn() }),
      getServerRuntime: () => runtime,
    })
    await expect(prepare()).rejects.toThrow('still shutting down')
    expect(f.stop).toHaveBeenCalledOnce()
    if (state === 'stopped') await f.manager.stop()
    if (state === 'consent withdrawn') {
      const saved = JSON.parse(readFileSync(f.file, 'utf8'))
      writeFileSync(f.file, JSON.stringify({ ...saved, consentVersion: 0 }))
    }
    const beforeRecovery = readFileSync(f.file, 'utf8')
    await f.manager.serverChanged()
    expect(f.startTunnel).toHaveBeenCalledTimes(state === 'active' ? 2 : 1)
    expect(f.manager.getStatus().state === 'online').toBe(state === 'active')
    expect(readFileSync(f.file, 'utf8')).toBe(beforeRecovery)
    expect(f.request).toHaveBeenNthCalledWith(1, '/enable', 'POST', { port: quick.localPort })
    expect(f.request.mock.calls.find(([route]) => route === '/disable')).toEqual(['/disable', 'POST', { reason: 'restart' }])
  })

  it('restores the tunnel after a sidecar restart without reviving an explicitly stopped connection', async () => {
    const f = fixture()
    await f.manager.start(PUBLIC_ACCESS_CONSENT_VERSION)
    f.request.mockRejectedValueOnce(new Error('Server unavailable'))
    await f.manager.serverUnavailable()
    expect(f.manager.getStatus()).toMatchObject({ state: 'failed', error: 'stop' })
    await f.manager.serverChanged()
    expect(f.manager.getStatus().state).toBe('online')
    await f.manager.stop()
    await f.manager.serverChanged()
    expect(f.startTunnel).toHaveBeenCalledTimes(2)
  })
})

it('classifies actionable failures without using provider messages as UI content', () => {
  expect(classifyPublicAccessError(new CloudflareTunnelError('proxy', 'fake'))).toBe('proxy')
  expect(classifyPublicAccessError(new CloudflareTunnelError('token', 'fake'))).toBe('token')
  expect(classifyPublicAccessError(new CloudflareTunnelError('route', 'fake'))).toBe('route')
  expect(classifyPublicAccessError(new Error('EADDRINUSE'))).toBe('configuration')
  expect(classifyPublicAccessError(new Error('connection refused'))).toBe('network')
})

it('preserves the controlled proxy error across the loopback host boundary without raw errors', async () => {
  const response = Response.json({ code: 'proxy', error: 'fake-user:fake-secret@proxy.invalid' }, { status: 503 })
  const error = await readPublicAccessControlResponse(response).catch(value => value)
  expect(classifyPublicAccessError(error)).toBe('proxy')
  expect(String(error)).not.toContain('fake-secret')
  expect(await readPublicAccessControlResponse(Response.json({ ok: true }))).toEqual({ ok: true })
})
