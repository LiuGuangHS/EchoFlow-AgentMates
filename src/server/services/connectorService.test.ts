import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnectorsApi } from '../api/connectors.js'
import { ConnectorService, type ConnectorServiceDependencies } from './connectorService.js'
import type { ConnectorAdapter, ConnectorProgress } from '../../services/connectors/types.js'

const definition = { id: 'feishu' as const, pluginId: 'feishu@test', packageName: 'fake', version: '1.0.0', homepage: 'https://example.test', credentialMode: 'shared' as const, platforms: [`${process.platform}-${process.arch}`] }
async function settled(service: ConnectorService, id = 'feishu') {
  for (let index = 0; index < 100 && service.get(id).operation; index++) await new Promise(resolve => setTimeout(resolve, 1))
  expect(service.get(id).operation).toBeUndefined()
}
function fixture(overrides: Partial<ConnectorAdapter> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'connector-service-'))
  let authenticated = false
  const calls: string[] = []
  const adapter: ConnectorAdapter = {
    prepare: async () => ({ directory: root, command: 'fake', args: [], env: {} }),
    authenticate: async () => { calls.push('authenticate'); authenticated = true }, check: async () => ({ authenticated, verification: 'remote' }),
    deactivate: async () => { calls.push('deactivate') }, remove: async () => { calls.push('remove') }, ...overrides,
  }
  const deps: ConnectorServiceDependencies = { root, definitions: [definition], createAdapter: () => adapter,
    bridge: { installConnectorPlugin: async () => { calls.push('install') }, setConnectorPluginEnabled: async (_, enabled) => { calls.push(`enabled:${enabled}`) },
      removeConnectorPlugin: async () => { calls.push('remove-plugin') }, isConnectorPluginReady: async () => true, reloadConnectorSessions: async () => { calls.push('reload') } } }
  return { service: new ConnectorService(deps), deps, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('connector ownership', () => {
  const skill = { ...definition, credentialMode: 'isolated' as const, transport: 'skills' as const }
  const installation = { directory: 'fixture', command: 'fake', args: [], env: {} }

  function pausedPrepare() {
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    let attempts = 0
    let enabled = false
    const f = fixture({
      prepare: async () => {
        if (++attempts === 1) await paused
        return installation
      },
      check: async () => ({ authenticated: true, verification: 'local' }),
    })
    f.deps.definitions = [skill, { ...skill, id: 'other', pluginId: 'other@test' }]
    f.deps.bridge.setConnectorPluginEnabled = async (def, next) => {
      if (def.id === skill.id) enabled = next
      f.calls.push(`${def.id}:${next}`)
    }
    const file = join(f.deps.root, 'state.json')
    const initial = f.service.action('feishu', 'prepare')
    return { ...f, file, initial, release, attempts: () => attempts, enabled: () => enabled }
  }

  test('a second service cannot take over a live prepare or disable its publication', async () => {
    const f = pausedPrepare()
    try {
      const second = new ConnectorService(f.deps)
      let conflict: unknown
      try { second.action('feishu', 'prepare') } catch (error) { conflict = error }
      if (!conflict) await settled(second)
      f.release()
      await settled(f.service)
      const disk = JSON.parse(readFileSync(f.file, 'utf8')).connectors.feishu
      expect({ disk: disk.enabled, bridge: f.enabled(), attempts: f.attempts() }).toEqual({ disk: true, bridge: true, attempts: 1 })
      expect(conflict).toMatchObject({ statusCode: 409 })
      expect(f.calls.filter(call => call === 'install')).toHaveLength(1)
      second.action('feishu', 'check')
      await settled(second)
      expect(second.get('feishu')).toMatchObject({ runtime: 'ready', enabled: true })
      expect(fs.readdirSync(f.deps.root)).toEqual(['state.json'])
    } finally {
      f.release()
      await settled(f.service)
      f.cleanup()
    }
  })

  test('a competing prepare in another process returns HTTP 409 without changing the owner', async () => {
    const f = pausedPrepare()
    try {
      const before = readFileSync(f.file, 'utf8')
      const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--eval', `
        import { ConnectorService } from './src/server/services/connectorService.ts'
        import { createConnectorsApi } from './src/server/api/connectors.ts'
        const service = new ConnectorService({ root: process.env.FIXTURE_ROOT, definitions: [${JSON.stringify(skill)}], bridge: {} })
        const handler = createConnectorsApi(async () => service)
        const url = new URL('http://localhost/api/connectors/feishu/prepare')
        const request = new Request(url, { method: 'POST', body: '{}' })
        const response = await handler(request, url, url.pathname.split('/').filter(Boolean))
        console.log(response.status, (await response.json()).error)
      `], {
        cwd: join(import.meta.dir, '../../..'), timeout: 4000,
        env: { HOME: f.deps.root, CLAUDE_CONFIG_DIR: f.deps.root, FIXTURE_ROOT: f.deps.root },
      })
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString().trim()).toBe('409 CONFLICT')
      expect(readFileSync(f.file, 'utf8')).toBe(before)
      f.release()
      await settled(f.service)
      expect(f.enabled()).toBe(true)
    } finally { f.release(); await settled(f.service); f.cleanup() }
  })

  test('a resumed operation cannot release the successor lease after stale lock recovery', async () => {
    const f = pausedPrepare()
    let resume!: () => void
    const pending = new Promise<void>(resolve => { resume = resolve })
    const second = new ConnectorService(f.deps)
    const third = new ConnectorService(f.deps)
    try {
      const lock = fs.readdirSync(f.deps.root).find(name => name.endsWith('.lock'))!
      fs.utimesSync(join(f.deps.root, lock), 1, 1)
      f.deps.createAdapter(skill, f.deps.root).prepare = async () => { await pending; return installation }
      second.action('feishu', 'prepare')
      f.release()
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(() => third.action('feishu', 'prepare')).toThrow('already running')
      resume()
      await settled(second)
      expect(second.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
      expect(f.calls.filter(call => call === 'install')).toHaveLength(1)
      expect(fs.readdirSync(f.deps.root)).toEqual(['state.json'])
    } finally {
      f.release()
      resume()
      await Promise.all([settled(f.service), settled(second), settled(third)])
      f.cleanup()
    }
  })

  test('a missing operation lock stops publication before the next renewal', async () => {
    const f = pausedPrepare()
    try {
      const before = readFileSync(f.file, 'utf8')
      const lock = fs.readdirSync(f.deps.root).find(name => name.endsWith('.lock'))!
      fs.rmdirSync(join(f.deps.root, lock))
      f.release()
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(readFileSync(f.file, 'utf8')).toBe(before)
      expect(f.service.get('feishu').failedPhase).toBe('persistence')
    } finally { f.release(); await settled(f.service); f.cleanup() }
  })

  test('losing the operation lock while staging an update prevents its rename', async () => {
    const f = pausedPrepare()
    const before = readFileSync(f.file, 'utf8')
    const lock = fs.readdirSync(f.deps.root).find(name => name.endsWith('.lock'))!
    const write = fs.writeFileSync
    const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      fs.rmdirSync(join(f.deps.root, lock))
    })
    try {
      f.release()
      await settled(f.service)
      expect(readFileSync(f.file, 'utf8')).toBe(before)
      expect(f.calls).toEqual([])
      expect(fs.readdirSync(f.deps.root)).toEqual(['state.json'])
    } finally { staged.mockRestore(); f.release(); await settled(f.service); f.cleanup() }
  })

  test('a different connector can finish while the owner cancels and drains its adapter', async () => {
    const f = pausedPrepare()
    try {
      const second = new ConnectorService(f.deps)
      const operationId = f.initial.operation!.id
      expect(() => second.action('feishu', 'cancel', { operationId })).toThrow('No operation')
      f.service.action('feishu', 'cancel', { operationId })
      second.action('other', 'prepare')
      await settled(second, 'other')
      expect(second.get('other')).toMatchObject({ enabled: true, runtime: 'ready' })
      expect(f.service.get('feishu').operation?.phase).toBe('cancelling')
      expect(() => second.action('feishu', 'prepare')).toThrow('already running')
      f.release()
      await settled(f.service)
      second.action('feishu', 'prepare')
      await settled(second)
      expect(second.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
    } finally {
      f.release()
      await settled(f.service)
      f.cleanup()
    }
  })

  test('an external replacement prevents stale bridge cleanup and allows a fresh explicit check', async () => {
    const f = pausedPrepare()
    try {
      const replacement = JSON.stringify({ schemaVersion: 1, connectors: { feishu: {
        installed: true, enabled: true, installedVersion: '1.0.0', installation, extra: 'other writer',
      } } })
      writeFileSync(f.file, replacement)
      f.release()
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(readFileSync(f.file, 'utf8')).toBe(replacement)
      f.service.action('feishu', 'check')
      await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
      expect(JSON.parse(readFileSync(f.file, 'utf8')).connectors.feishu.extra).toBe('other writer')
      expect(f.attempts()).toBe(1)
    } finally {
      f.release()
      await settled(f.service)
      f.cleanup()
    }
  })

  test('a changed operation during bridge readback prevents rollback and compensating disables', async () => {
    const f = fixture()
    try {
      const file = join(f.deps.root, 'state.json')
      f.deps.bridge.installConnectorPlugin = async () => { throw new Error('fixture: read back publication') }
      f.deps.bridge.isConnectorPluginInstalled = async () => {
        writeFileSync(file, JSON.stringify({ schemaVersion: 1, connectors: { feishu: {
          installed: true, enabled: true, installation, operation: { id: 'successor' },
        } } }))
        return true
      }
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(JSON.parse(readFileSync(file, 'utf8')).connectors.feishu).toMatchObject({
        enabled: true, operation: { id: 'successor' },
      })
    } finally { f.cleanup() }
  })

  test('losing the operation lease during install fences subsequent state and bridge writes', async () => {
    const locks = await import('../../utils/lockfile.js')
    const acquire = locks.lockSync
    const f = fixture()
    const path = join(f.deps.root, 'state.json')
    let revoke!: () => void
    const lock = spyOn(locks, 'lockSync').mockImplementation((file, options) => {
      const release = acquire(file, options)
      const lost = options?.onCompromised
      if (lost) revoke = () => {
        release()
        lost(new Error('fixture: operation lease lost'))
      }
      return release
    })
    let before = ''
    f.deps.bridge.installConnectorPlugin = async () => {
      before = readFileSync(path, 'utf8')
      revoke()
    }
    try {
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(f.service.get('feishu')).toMatchObject({ status: 'error', failedPhase: 'persistence' })
      expect(fs.readdirSync(f.deps.root)).toEqual(['state.json'])
    } finally { lock.mockRestore(); f.cleanup() }
  })

  test('an unreadable ownership record stops late cleanup until an explicit retry', async () => {
    const f = pausedPrepare()
    const previous = readFileSync(f.file, 'utf8')
    const read = spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    })
    try {
      f.release()
      await settled(f.service)
      expect(f.calls).toEqual([])
      expect(readFileSync(f.file, 'utf8')).toBe(previous)
      expect(f.service.get('feishu')).toMatchObject({ status: 'error', failedPhase: 'persistence' })
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
    } finally { read.mockRestore(); f.release(); f.cleanup() }
  })

  test.each(['list', 'detail'])('connector GET %s observes OAuth revocation from another instance', async view => {
    const f = fixture({ check: async () => ({
      authenticated: true, verification: 'remote', tools: ['search'], accountLabel: 'fixture account',
    }) })
    f.deps.definitions = [
      { ...definition, credentialMode: 'isolated', transport: 'mcp', authMode: 'oauth' },
      { ...skill, id: 'other', pluginId: 'other@test' },
    ]
    try {
      const second = new ConnectorService(f.deps)
      f.service.action('other', 'prepare')
      await settled(f.service, 'other')
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      f.service.action('feishu', 'check')
      await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ runtime: 'ready', enabled: true, tools: ['search'] })
      second.action('feishu', 'revoke')
      await settled(second)
      expect(second.get('feishu')).toMatchObject({ connection: 'needs-auth', enabled: false, tools: [] })
      const file = join(f.deps.root, 'state.json')
      const before = readFileSync(file)
      f.calls.length = 0
      const handler = createConnectorsApi(async () => f.service)
      const url = new URL(view === 'list' ? 'http://localhost/api/connectors' : 'http://localhost/api/connectors/feishu')
      const response = await handler(new Request(url), url, url.pathname.split('/').filter(Boolean))
      expect(response.status).toBe(200)
      const body = await response.json()
      const item = view === 'list' ? body.items[0] : body.connector
      expect(item).toMatchObject({ connection: 'needs-auth', enabled: false, runtime: 'missing', tools: [] })
      expect(item.accountLabel).toBeUndefined()
      expect(f.service.get('other')).toMatchObject({ runtime: 'ready', enabled: true })
      expect(readFileSync(file)).toEqual(before)
      expect(f.calls).toEqual([])
    } finally { f.cleanup() }
  })

  test('connector GET omits a custom connector removed by another instance', async () => {
    const f = fixture()
    const id = 'custom-0123456789abcdef01234567'
    f.deps.platform = 'linux-x64'
    f.deps.definitions = []
    try {
      f.service.action(id, 'prepare', {
        authMode: 'oauth', custom: { name: 'Fixture', transport: 'http', endpoint: 'https://fixture.invalid/mcp' },
      })
      await settled(f.service, id)
      expect(f.service.list()).toMatchObject([{ id, installed: true }])
      const second = new ConnectorService(f.deps)
      second.action(id, 'remove')
      for (let index = 0; index < 100 && second.list().length; index++) await Bun.sleep(1)
      expect(second.list()).toEqual([])
      expect(f.service.list()).toEqual([])
      expect(() => f.service.get(id)).toThrow('Unknown connector')
    } finally { f.cleanup() }
  })

  test('connector GET hides cached tools on an unsupported state version', async () => {
    const f = fixture({ check: async () => ({ authenticated: true, verification: 'remote', tools: ['search'] }) })
    f.deps.definitions = [{ ...definition, credentialMode: 'isolated', transport: 'mcp' }]
    try {
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      f.service.action('feishu', 'check')
      await settled(f.service)
      expect(f.service.get('feishu').tools).toEqual(['search'])
      const file = join(f.deps.root, 'state.json')
      const future = '{"schemaVersion":9,"connectors":{},"unknown":true}'
      writeFileSync(file, future)
      expect(f.service.list()[0]).toMatchObject({ enabled: false, runtime: 'error', tools: [], failedPhase: 'persistence' })
      expect(readFileSync(file, 'utf8')).toBe(future)
    } finally { f.cleanup() }
  })

  test('a stale service retries from the current installation without claiming runtime readiness', async () => {
    const f = fixture({ check: async () => ({ authenticated: true, verification: 'local' }) })
    try {
      f.deps.definitions = [skill]
      const second = new ConnectorService(f.deps)
      second.action('feishu', 'prepare')
      await settled(second)
      f.service.action('feishu', 'check')
      await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ status: 'configured', enabled: true, runtime: 'ready' })
      expect(f.calls.filter(call => call === 'install')).toHaveLength(1)
      expect(() => second.action('feishu', 'prepare')).toThrow('already installed')
      expect(second.get('feishu').runtime).toBe('missing')
    } finally { f.cleanup() }
  })

  test('a rejected refresh clears cached readiness and allows an explicit retry after repair', async () => {
    const f = fixture({ check: async () => ({ authenticated: true, verification: 'local' }) })
    try {
      f.deps.definitions = [skill]
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      expect(f.service.get('feishu').runtime).toBe('ready')
      const file = join(f.deps.root, 'state.json')
      const previous = readFileSync(file, 'utf8')
      const future = JSON.stringify({ schemaVersion: 8, connectors: {}, extra: true })
      writeFileSync(file, future)
      f.calls.length = 0
      expect(() => f.service.action('feishu', 'check')).toThrow()
      expect(f.calls).toEqual([])
      expect(readFileSync(file, 'utf8')).toBe(future)
      expect(f.service.get('feishu')).toMatchObject({ runtime: 'error', enabled: false, failedPhase: 'persistence' })
      writeFileSync(file, previous)
      f.service.action('feishu', 'check')
      await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
      expect(f.calls).not.toContain('install')
    } finally { f.cleanup() }
  })

  test('a late adapter progress callback cannot modify the next operation or resurrect the old one', async () => {
    let report!: ConnectorProgress
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const f = fixture({
      prepare: async (_signal, progress) => { report = progress; return installation },
      check: async () => { await pending; return { authenticated: true } },
    })
    try {
      f.service.action('feishu', 'prepare')
      await settled(f.service)
      f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true })
      const before = f.service.get('feishu').operation
      report('awaiting-authorization', 'https://fixture.invalid/obsolete')
      const during = f.service.get('feishu').operation
      release()
      await settled(f.service)
      report('downloading')
      expect(during).toEqual(before)
      expect(f.service.get('feishu').operation).toBeUndefined()
    } finally { release(); f.cleanup() }
  })

  test('a restarted service can explicitly recover an interrupted operation without rerunning setup', async () => {
    const f = fixture({ check: async () => ({ authenticated: true }) })
    try {
      writeFileSync(join(f.deps.root, 'state.json'), JSON.stringify({ schemaVersion: 1, connectors: { feishu: {
        installed: true, enabled: true, installation, sharedCredentialsAcknowledged: true, operation: { id: 'previous' },
      } } }))
      const restarted = new ConnectorService(f.deps)
      expect(restarted.get('feishu')).toMatchObject({ runtime: 'missing', error: expect.stringContaining('interrupted') })
      expect(f.calls).toEqual([])
      restarted.action('feishu', 'check')
      await settled(restarted)
      expect(restarted.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready' })
      expect(f.calls).not.toContain('install')
      expect(f.calls).not.toContain('authenticate')
    } finally { f.cleanup() }
  })
})

test('cancellation during first publication retains a disabled, removable registration', async () => {
  const f = fixture()
  try {
    f.deps.bridge.installConnectorPlugin = async () => { f.service.action('feishu', 'cancel') }
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: true, enabled: false, status: 'needs-auth', runtime: 'missing' })
    f.service.action('feishu', 'remove')
    await settled(f.service)
    expect(f.calls).toContain('remove')
  } finally { f.cleanup() }
})

test('reads back actual registration after a partial bridge failure and retains cleanup for a retry', async () => {
  let registered = false
  let attempts = 0
  const f = fixture({ remove: async () => {
    if (++attempts === 1) throw new Error('partial cleanup')
  } })
  try {
    f.deps.bridge.isConnectorPluginInstalled = async () => registered
    f.deps.bridge.installConnectorPlugin = async () => {
      registered = true
      throw new Error('failure after registration')
    }
    f.deps.bridge.removeConnectorPlugin = async () => { registered = false }
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: true, status: 'error', enabled: false })
    f.service.action('feishu', 'remove')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: false, status: 'error', enabled: false })
    expect(f.service.get('feishu').cleanupPending).toBe(true)
    f.calls.length = 0
    f.service.action('feishu', 'remove')
    await settled(f.service)
    expect(attempts).toBe(2)
    expect(f.calls).not.toContain('enabled:false')
    expect(f.service.get('feishu').status).toBe('not-installed')
  } finally { f.cleanup() }
})

test('a late cancellation cannot abort another operation for the same connector', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare')
    expect(() => f.service.action('feishu', 'cancel', { operationId: 'older' })).toThrow('operation')
    await settled(f.service)
    expect(f.service.get('feishu').installed).toBe(true)
  } finally { f.cleanup() }
})

test('a rejected key replacement never reaches secure storage or republishes old tools', async () => {
  let saves = 0
  const f = fixture({
    checkConfiguration: async () => ({ authenticated: false, verification: 'remote' }),
    configure: async () => { saves++ },
    check: async () => ({ authenticated: true, tools: ['old'] }),
  })
  f.deps.definitions = [{ ...definition, transport: 'mcp', credentialMode: 'isolated' }]
  try {
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    f.service.action('feishu', 'authenticate', { configuration: { apiKey: 'invalid-fixture' } })
    await settled(f.service)
    expect(saves).toBe(0)
    expect(f.service.get('feishu')).toMatchObject({ status: 'needs-auth', tools: [], enabled: false })
  } finally { f.cleanup() }
})

test('tool selection persists across rechecks, key changes and a revoked authorization without exposing stale tools', async () => {
  let tools: string[] = ['search', 'write']
  const f = fixture({
    configure: async () => { tools = ['search', 'export'] },
    check: async () => ({ authenticated: tools.length > 0, verification: 'remote', tools }),
  })
  f.deps.definitions = [{ ...definition, transport: 'mcp', credentialMode: 'isolated' }]
  try {
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    f.service.action('feishu', 'check')
    await settled(f.service)
    expect(f.service.get('feishu').tools).toEqual(['search', 'write'])
    expect(() => f.service.action('feishu', 'set-tool', { tool: { name: 'unknown', enabled: false } })).toThrow()
    f.service.action('feishu', 'set-tool', { tool: { name: 'search', enabled: false } })
    await settled(f.service)
    expect(f.service.get('feishu').disabledTools).toEqual(['search'])
    f.service.action('feishu', 'authenticate', { configuration: { apiKey: 'fake-key' } })
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ tools: ['search', 'export'], disabledTools: ['search'] })
    tools = []
    f.service.action('feishu', 'check')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ status: 'needs-auth', enabled: false, tools: [] })
    const restarted = new ConnectorService(f.deps)
    expect(restarted.get('feishu')).toMatchObject({ tools: [], disabledTools: ['search'] })
    expect(readFileSync(join(f.deps.root, 'state.json'), 'utf8')).not.toContain('fake-key')
  } finally { f.cleanup() }
})

test('remote authorization verifies chat tools before publishing ready and fails closed on refresh failure', async () => {
  const f = fixture()
  try {
    f.deps.definitions = [{ ...definition, transport: 'mcp' }]
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    const refreshes: Array<[string | undefined, unknown]> = []
    let ready = true
    f.deps.bridge.reloadConnectorSessions = async (sessionId, requiredServer) => {
      refreshes.push([sessionId, requiredServer])
      if (requiredServer && !ready) throw new Error('Chat still needs auth')
    }
    f.service.action('feishu', 'authenticate', { sessionId: 'active-chat', acknowledgeSharedCredentials: true })
    await settled(f.service)
    expect(refreshes).toEqual([['active-chat', undefined], ['active-chat', { ...definition, transport: 'mcp' }]])
    expect(f.service.get('feishu')).toMatchObject({ status: 'ready', runtime: 'ready' })
    ready = false
    f.service.action('feishu', 'check', { sessionId: 'active-chat' })
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ status: 'error', runtime: 'error', enabled: false, failedPhase: 'refreshing-sessions' })
    expect(refreshes.at(-1)).toEqual(['active-chat', undefined])
  } finally { f.cleanup() }
})
test('installation, shared authorization and runtime readiness remain independent; restart invalidates readiness', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: true, enabled: false, status: 'needs-auth', runtime: 'missing' })
    expect(() => f.service.action('feishu', 'check')).toThrow('Confirm shared')
    expect(() => f.service.action('feishu', 'authenticate')).toThrow('Confirm shared')
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true })
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ connection: 'connected', enabled: true, runtime: 'ready' })
    expect(f.calls.filter(call => call === 'authenticate')).toHaveLength(1)
    expect(new ConnectorService(f.deps).get('feishu').runtime).toBe('missing')
    f.service.action('feishu', 'remove')
    await settled(f.service)
    expect(f.calls.indexOf('remove-plugin')).toBeLessThan(f.calls.indexOf('remove'))
    expect(f.service.get('feishu')).toMatchObject({ installed: false, enabled: false })
  } finally { f.cleanup() }
})
test('cancel retains operation lock until aborted adapter exits and returns a neutral needs-auth state', async () => {
  let release: () => void = () => {}
  const f = fixture({ authenticate: async () => new Promise<void>(resolve => { release = resolve }) })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true })
    await new Promise(resolve => setTimeout(resolve, 1))
    f.service.action('feishu', 'cancel')
    expect(f.service.get('feishu').operation?.phase).toBe('cancelling')
    expect(() => f.service.action('feishu', 'check')).toThrow('already running')
    release(); await settled(f.service)
    // Cancellation is not a runtime failure: the connector asks to be
    // connected again instead of offering a retry check, and stored
    // credentials are detached rather than deleted.
    expect(f.service.get('feishu')).toMatchObject({ enabled: false, runtime: 'missing', status: 'needs-auth', connection: 'needs-auth' })
    expect(f.service.get('feishu').error).toBeUndefined()
    expect(f.service.get('feishu').failedPhase).toBeUndefined()
    expect(f.calls).not.toContain('enabled:true')
    expect(f.calls).not.toContain('remove')
  } finally { f.cleanup() }
})

test('cancelling an upgrade restores the previous ready connection instead of an error', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ status: 'ready', enabled: true, installedVersion: '1.0.0' })
    f.deps.definitions = [{ ...definition, version: '2.0.0' }]
    let release: () => void = () => {}
    const baseAdapter = f.deps.createAdapter
    f.deps.createAdapter = (def, root) => ({ ...baseAdapter(def, root), prepare: async () => { await new Promise<void>(resolve => { release = resolve }); return { directory: root, command: 'fake', args: [], env: {} } } })
    f.service.action('feishu', 'prepare')
    await new Promise(resolve => setTimeout(resolve, 1))
    f.service.action('feishu', 'cancel')
    release(); await settled(f.service)
    // The old installation was rolled back and re-enabled, so the connector is
    // ready again rather than reported as a failed update.
    expect(f.service.get('feishu')).toMatchObject({ installedVersion: '1.0.0', updateAvailable: true, status: 'ready', runtime: 'ready', enabled: true, connection: 'connected' })
    expect(f.service.get('feishu').error).toBeUndefined()
    expect(f.service.get('feishu').failedPhase).toBeUndefined()
  } finally { f.cleanup() }
})

test('cancelling a first install leaves no installed or failed connector behind', async () => {
  let release: () => void = () => {}
  const f = fixture({ prepare: async () => { await new Promise<void>(resolve => { release = resolve }); return { directory: '', command: '', args: [], env: {} } } })
  try {
    f.service.action('feishu', 'prepare')
    await new Promise(resolve => setTimeout(resolve, 1))
    f.service.action('feishu', 'cancel')
    release(); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: false, status: 'not-installed', enabled: false, connection: 'disconnected', runtime: 'missing' })
    expect(f.service.get('feishu').error).toBeUndefined()
    expect(f.service.get('feishu').failedPhase).toBeUndefined()
    expect(f.calls).not.toContain('install')
    expect(f.calls).not.toContain('enabled:true')
    // No enabled=false tombstone either: the plugin was never published to a
    // marketplace, so a settings entry would surface as plugin-not-found in
    // every later plugin load and fail unrelated reloads.
    expect(f.calls).not.toContain('enabled:false')
  } finally { f.cleanup() }
})

test('a failed first install writes no disabled plugin tombstone into settings', async () => {
  const f = fixture()
  try {
    const baseInstall = f.deps.bridge.installConnectorPlugin
    f.deps.bridge.installConnectorPlugin = async (def, installation) => { await baseInstall(def, installation); throw new Error('simulated bridge failure') }
    f.service.action('feishu', 'prepare')
    await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: false, status: 'error' })
    expect(f.calls).toContain('install')
    // The failure path must not disable an unpublished plugin: that settings
    // key refers to a plugin no marketplace knows and never gets cleaned up.
    expect(f.calls).not.toContain('enabled:false')
  } finally { f.cleanup() }
})

test('a cancelled upgrade whose rollback fails keeps the failure visible', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    f.deps.definitions = [{ ...definition, version: '2.0.0' }]
    let release: () => void = () => {}
    const baseAdapter = f.deps.createAdapter
    f.deps.createAdapter = (def, root) => ({ ...baseAdapter(def, root), prepare: async () => { await new Promise<void>(resolve => { release = resolve }); return { directory: root, command: 'fake', args: [], env: {} } } })
    f.deps.bridge.installConnectorPlugin = async () => { throw new Error('simulated rollback failure') }
    f.service.action('feishu', 'prepare')
    await new Promise(resolve => setTimeout(resolve, 1))
    f.service.action('feishu', 'cancel')
    release(); await settled(f.service)
    // A rollback that could not restore the old installation must not be
    // reported as a neutral cancellation.
    expect(f.service.get('feishu')).toMatchObject({ enabled: false, runtime: 'error', status: 'error' })
    expect(f.service.get('feishu').error).toContain('cancelled')
    expect(f.service.get('feishu').failedPhase).toBeDefined()
  } finally { f.cleanup() }
})
test('GET is read-only and negative checks cannot enable the plugin', async () => {
  const f = fixture()
  try {
    expect(f.service.list()[0]?.status).toBe('not-installed')
    expect(f.calls).toEqual([])
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.calls.length = 0
    f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: true, connection: 'needs-auth', enabled: false, runtime: 'missing' })
    expect(f.calls).not.toContain('enabled:true')
  } finally { f.cleanup() }
})
test('runtime failure disables the plugin and does not expose secret-bearing adapter errors', async () => {
  const f = fixture({ check: async () => { throw new Error('secret-token-do-not-expose') } })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ enabled: false, runtime: 'error', status: 'error' })
    expect(JSON.stringify(f.service.get('feishu'))).not.toContain('secret-token')
    expect(f.calls.at(-2)).toBe('enabled:false')
  } finally { f.cleanup() }
})
test('local credential presence is configured, not remotely verified readiness', async () => {
  const f = fixture({ check: async () => ({ authenticated: true, verification: 'local' }) })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ enabled: true, runtime: 'ready', status: 'configured', verification: 'local' })
    expect(new ConnectorService(f.deps).get('feishu').verification).toBeUndefined()
  } finally { f.cleanup() }
})
test('a confirmed shared connection can be re-enabled after deactivation without another login', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    f.service.action('feishu', 'deactivate'); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ installed: true, enabled: false, status: 'disabled' })
    f.service.action('feishu', 'check'); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ enabled: true, status: 'ready', verification: 'remote' })
  } finally { f.cleanup() }
})
test('background persistence failure is contained and cannot leave ready or a stuck operation', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    const adapter = f.deps.createAdapter(definition, f.deps.root)
    const target = join(f.deps.root, 'state.json')
    const rename = fs.renameSync
    let failPublish = false
    const publish = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (failPublish && to === target) throw new Error('fixture: publication failed')
      rename(from, to)
    })
    try {
      adapter.authenticate = async () => { failPublish = true }
      f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true })
      await settled(f.service)
      expect(publish.mock.calls.some(([, destination]) => destination === target)).toBe(true)
      expect(fs.readdirSync(f.deps.root).filter(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([])
    } finally { publish.mockRestore() }
    expect(f.service.get('feishu')).toMatchObject({ status: 'error', runtime: 'error', enabled: false, failedPhase: 'persistence' })
    f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true })
    await settled(f.service)
    expect(f.service.get('feishu').status).toBe('needs-auth')
  } finally { f.cleanup() }
})
test('confirmed binding reuses an existing shared account without running login or init', async () => {
  const f = fixture({ check: async () => ({ authenticated: true, verification: 'remote', accountLabel: 'Existing account' }) })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.calls).not.toContain('authenticate')
    expect(f.service.get('feishu')).toMatchObject({ enabled: true, status: 'ready', accountLabel: 'Existing account' })
  } finally { f.cleanup() }
})
test('a status command failure does not trigger account login', async () => {
  const f = fixture({ check: async () => { throw new Error('runtime check failed') } })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.calls).not.toContain('authenticate')
    expect(f.service.get('feishu')).toMatchObject({ enabled: false, status: 'error', failedPhase: 'checking' })
  } finally { f.cleanup() }
})
test('catalog upgrades retain the old installation on failure and commit the new version only after success', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ version: '1.0.0', installedVersion: '1.0.0', updateAvailable: false })
    f.deps.definitions = [{ ...definition, version: '2.0.0' }]
    const adapterVersions: string[] = []
    const bridgeVersions: string[] = []
    const installations: string[] = []
    const baseAdapter = f.deps.createAdapter
    f.deps.createAdapter = (def, root) => {
      adapterVersions.push(def.version)
      return { ...baseAdapter(def, root), prepare: async () => ({ directory: join(root, 'v2'), command: 'new-binary', args: [], env: {} }) }
    }
    let failUpgrade = true
    f.deps.bridge.installConnectorPlugin = async (def, installation) => {
      bridgeVersions.push(def.version)
      installations.push(installation.command)
      if (failUpgrade && def.version === '2.0.0') throw new Error('simulated bridge failure')
    }
    expect(f.service.get('feishu')).toMatchObject({ version: '2.0.0', installedVersion: '1.0.0', updateAvailable: true })
    f.service.action('feishu', 'prepare'); await settled(f.service)
    expect(bridgeVersions).toEqual(['2.0.0', '1.0.0'])
    expect(installations).toEqual(['new-binary', 'fake'])
    const restored = JSON.parse(readFileSync(join(f.deps.root, 'state.json'), 'utf8')).connectors.feishu
    expect(restored.installation).toMatchObject({ directory: f.deps.root, command: 'fake' })
    expect(f.service.get('feishu')).toMatchObject({ installedVersion: '1.0.0', updateAvailable: true, status: 'error', enabled: true })
    f.service.action('feishu', 'check'); await settled(f.service)
    expect(adapterVersions.at(-1)).toBe('1.0.0')
    expect(f.service.get('feishu').status).toBe('ready')
    failUpgrade = false
    f.service.action('feishu', 'prepare'); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ version: '2.0.0', installedVersion: '2.0.0', updateAvailable: false, status: 'needs-auth', enabled: false })
    expect(installations).toEqual(['new-binary', 'fake', 'new-binary'])
    f.service.action('feishu', 'check'); await settled(f.service)
    expect(adapterVersions.at(-1)).toBe('2.0.0')
  } finally { f.cleanup() }
})
test('legacy missing installed version advertises an update; invalid stored versions cannot select runtime paths', async () => {
  const f = fixture()
  // Versionless records only exist from macOS/Windows installs (the platforms
  // connectors ship for), so pin one instead of borrowing the test host's.
  f.deps.platform = 'darwin-arm64'
  f.deps.definitions = [{ ...definition, platforms: ['darwin-arm64'] }]
  try {
    const record = { installed: true, enabled: false, sharedCredentialsAcknowledged: true, installation: {
      directory: join(f.deps.root, 'runtime', 'feishu', '0.9.0-darwin-arm64'), command: 'legacy', args: [], env: {},
    } }
    writeFileSync(join(f.deps.root, 'state.json'), JSON.stringify({ schemaVersion: 1, connectors: { feishu: record } }))
    const legacy = new ConnectorService(f.deps)
    expect(legacy.get('feishu')).toMatchObject({ installed: true, updateAvailable: true })
    expect(legacy.get('feishu').installedVersion).toBeUndefined()
    const baseAdapter = f.deps.createAdapter
    const versions: string[] = []
    f.deps.createAdapter = (def, root) => { versions.push(def.version); return baseAdapter(def, root) }
    legacy.action('feishu', 'check'); await settled(legacy)
    expect(versions).toEqual(['0.9.0'])
    writeFileSync(join(f.deps.root, 'state.json'), JSON.stringify({ schemaVersion: 1, connectors: { feishu: { ...record, installedVersion: '../../outside' } } }))
    const invalid = new ConnectorService(f.deps)
    invalid.action('feishu', 'check'); await settled(invalid)
    expect(versions).toEqual(['0.9.0'])
    expect(invalid.get('feishu').status).toBe('error')
  } finally { f.cleanup() }
})


test('remote secrets reach configure only; configuration failure detaches sessions and never leaks into DTO or state', async () => {
  const secret = 'fake-private-api-key'
  let rejectConfiguration = false
  const configs: Record<string, string>[] = []
  const f = fixture({
    check: async () => ({ authenticated: true, verification: 'remote' }),
    configure: async config => {
      configs.push(config)
      expect(f.calls.slice(-2)).toEqual(['enabled:false', 'reload'])
      expect(f.service.get('feishu')).toMatchObject({ enabled: false, runtime: 'missing' })
      if (rejectConfiguration) throw new Error(secret)
    },
  })
  f.deps.definitions = [{ ...definition, credentialMode: 'isolated' }]
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'authenticate', { configuration: { apiKey: secret } }); await settled(f.service)
    expect(configs).toEqual([{ apiKey: secret }])
    expect(f.service.get('feishu').status).toBe('ready')
    rejectConfiguration = true
    f.service.action('feishu', 'authenticate', { configuration: { apiKey: secret } }); await settled(f.service)
    expect(f.service.get('feishu')).toMatchObject({ status: 'error', enabled: false, runtime: 'error' })
    expect(f.service.get('feishu').verification).toBeUndefined()
    expect(JSON.stringify(f.service.list())).not.toContain(secret)
    expect(readFileSync(join(f.deps.root, 'state.json'), 'utf8')).not.toContain(secret)
  } finally { f.cleanup() }
})
test('negative recheck reloads disabled plugin before consulting remote account', async () => {
  let authenticated = true
  const f = fixture({ check: async () => {
    expect(f.calls.slice(-2)).toEqual(['enabled:false', 'reload'])
    return { authenticated, verification: 'remote' }
  } })
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true }); await settled(f.service)
    authenticated = false
    f.calls.length = 0
    f.service.action('feishu', 'check'); await settled(f.service)
    expect(f.calls).toEqual(['enabled:false', 'reload'])
    expect(f.service.get('feishu')).toMatchObject({ status: 'needs-auth', enabled: false })
  } finally { f.cleanup() }
})
test('installed upgrades cannot replace credentials before a rollback, and check never accepts configuration', async () => {
  const f = fixture()
  try {
    f.service.action('feishu', 'prepare'); await settled(f.service)
    f.deps.definitions = [{ ...definition, version: '2.0.0' }]
    expect(() => f.service.action('feishu', 'prepare', { configuration: { apiKey: 'new-secret' } })).toThrow('Use authentication')
    expect(() => f.service.action('feishu', 'check', { acknowledgeSharedCredentials: true, configuration: {} })).toThrow('Configuration is only')
    expect(f.service.get('feishu').installedVersion).toBe('1.0.0')
  } finally { f.cleanup() }
})
test('one remote operation does not block or change another connector state', async () => {
  let release: () => void = () => {}
  const f = fixture({ prepare: async () => {
    await new Promise<void>(resolve => { release = resolve })
    return { directory: f.deps.root, command: '', args: [], env: {} }
  } })
  f.deps.definitions = [{ ...definition, credentialMode: 'isolated' }, { ...definition, id: 'other', credentialMode: 'isolated' }]
  try {
    f.service.action('feishu', 'prepare')
    expect(f.service.get('other')).toMatchObject({ installed: false, status: 'not-installed' })
    expect(f.service.get('other').operation).toBeUndefined()
    f.service.action('other', 'deactivate')
    for (let i = 0; i < 100 && f.service.get('other').operation; i++) await new Promise(resolve => setTimeout(resolve, 1))
    expect(f.service.get('other').status).toBe('disabled')
    expect(f.service.get('feishu').operation).toBeDefined()
    release(); await settled(f.service)
    expect(f.service.get('feishu').installed).toBe(true)
    expect(f.service.get('other').installed).toBe(false)
  } finally { release(); f.cleanup() }
})

test('skill bundles load on add without account authentication and recover through check after restart', async () => {
  const f = fixture({ check: async () => ({ authenticated: true, verification: 'local' }) })
  try {
    f.deps.definitions = [{ ...definition, credentialMode: 'isolated', collection: 'tools', transport: 'skills' }]
    const service = new ConnectorService(f.deps)
    service.action('feishu', 'prepare')
    await settled(service)
    expect(service.get('feishu')).toMatchObject({ installed: true, status: 'configured', enabled: true, verification: 'local' })
    expect(f.calls).not.toContain('authenticate')
    const restarted = new ConnectorService(f.deps)
    expect(restarted.get('feishu').runtime).toBe('missing')
    restarted.action('feishu', 'check')
    await settled(restarted)
    expect(restarted.get('feishu')).toMatchObject({ status: 'configured', runtime: 'ready' })
    restarted.action('feishu', 'remove')
    await settled(restarted)
    expect(restarted.get('feishu').installed).toBe(false)
  } finally { f.cleanup() }
})

test('a negative skill package validation cannot enable or report loaded', async () => {
  const f = fixture({ check: async () => ({ authenticated: false, verification: 'local' }) })
  try {
    f.deps.definitions = [{ ...definition, credentialMode: 'isolated', transport: 'skills', collection: 'tools' }]
    const service = new ConnectorService(f.deps)
    service.action('feishu', 'prepare')
    await settled(service)
    expect(service.get('feishu')).toMatchObject({ status: 'error', enabled: false })
    expect(f.calls).not.toContain('enabled:true')
  } finally { f.cleanup() }
})

for (const failure of ['reload', 'deactivate'] as const) {
  test(`cancelled authentication preserves ${failure} cleanup failures`, async () => {
    let release: () => void = () => {}
    const f = fixture({ authenticate: async () => new Promise<void>(resolve => { release = resolve }),
      ...(failure === 'deactivate' ? { deactivate: async () => { throw new Error('cleanup failed') } } : {}) })
    try {
      f.service.action('feishu', 'prepare'); await settled(f.service)
      f.service.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true })
      await new Promise(resolve => setTimeout(resolve, 1))
      if (failure === 'reload') f.deps.bridge.reloadConnectorSessions = async () => { throw new Error('cleanup failed') }
      f.service.action('feishu', 'cancel')
      release(); await settled(f.service)
      expect(f.service.get('feishu')).toMatchObject({ status: 'error', runtime: 'error', enabled: false })
      expect(f.service.get('feishu').failedPhase).toBeDefined()
    } finally { f.cleanup() }
  })
}
