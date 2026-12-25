import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import dns from 'node:dns/promises'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enableConfigs, getGlobalConfig, getGlobalConfigWriteCount, saveGlobalConfig } from '../../utils/config.js'
import { handleMcpApi } from '../api/mcp.js'
import { createRemoteHostApi } from '../api/remoteHost.js'
import { REMOTE_HOST_HEADER, REMOTE_PROTOCOL_HEADER } from './remoteHostProtocol.js'
import { applyRemoteSync, exportRemoteSync } from './remoteHostSync.js'
import { portableMcp } from './remoteMcpPreflight.js'

const previous = { ...process.env }
const config = { command: 'mcp-fixture.cjs', args: ['--stdio'], env: { LOG_LEVEL: 'warn', NO_COLOR: '1' } as const }
const name = 'remote_fixture'
let home: string
let grant: AbortController
const signal = new AbortController().signal
const sync = async (action: string, receipt?: unknown) => {
  const data = { action, scope: 'user', ...(receipt ? { receipt } : { config }) }
  return await applyRemoteSync(action !== 'preflight', { kind: 'mcp', name, data }, signal, grant.signal)
}
const stored = () => getGlobalConfig().mcpServers?.[name]

beforeEach(() => {
  grant = new AbortController()
  home = mkdtempSync(join(tmpdir(), 'mcp-transfer-'))
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
  process.env.PATH = home + ':' + previous.PATH
  enableConfigs()
  writeFileSync(join(home, config.command), `#!${process.execPath}
    if (process.env.LOG_LEVEL !== 'warn') process.exit(1)
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const input = JSON.parse(line)
      if (input.method === 'initialize') console.log(JSON.stringify({
        jsonrpc: '2.0', id: input.id, result: { protocolVersion: input.params.protocolVersion,
          capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
      }))
    })
  `, { mode: 0o700 })
})

afterEach(() => {
  grant.abort()
  saveGlobalConfig(current => {
    const servers = { ...current.mcpServers }
    delete servers[name]
    return { ...current, mcpServers: servers }
  })
  for (const key of ['CLAUDE_CONFIG_DIR', 'ECHOFLOW_LOCAL_ACCESS_TOKEN', 'PATH']) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  rmSync(home, { recursive: true, force: true })
})

test('safe fields only, no credential values, helpers, private endpoints or shell flags', () => {
  const http = { type: 'http', url: 'https://fixture.example/mcp' }
  expect(portableMcp(config)).toEqual(config)
  expect(portableMcp({ ...http, headers: { 'Accept-Language': 'zh-CN' } })).toBeDefined()
  for (const raw of [
    { ...config, env: { TOKEN: 'fixture' } }, { ...config, env: { LOG_LEVEL: 'fixture-secret' } },
    { ...config, args: ['--key', 'fixture'] }, { ...config, env: { HTTPS_PROXY: 'fixture' } },
    { ...http, headers: { Authorization: 'Bearer fixture' } }, { ...http, headersHelper: 'fixture' },
    { ...http, url: 'https://127.0.0.1/mcp' }, { ...http, url: 'https://fixture.example/mcp?token=fixture' },
  ]) expect(portableMcp(raw)).toBeUndefined()
})

test('the export list omits secrets and offers the same entry after removing unsafe fields', async () => {
  const read = async () => (await exportRemoteSync()).find(item => item.kind === 'mcp' && item.name === name)
  saveGlobalConfig(current => ({
    ...current, mcpServers: { ...current.mcpServers, [name]: { ...config, env: { TOKEN: 'fixture-secret' } } },
  }))
  expect(await read()).toEqual({ kind: 'mcp', name, data: null })
  saveGlobalConfig(current => ({ ...current, mcpServers: { ...current.mcpServers, [name]: config } }))
  expect((await read())?.data).toEqual(config)
})

test('local preflight checks a real fixture handshake, missing command, dependency and scope', async () => {
  const url = new URL('http://localhost/api/mcp/preflight')
  const run = (input: unknown, scope = 'user') => handleMcpApi(new Request(url, {
    method: 'POST', body: JSON.stringify({ name, scope, config: input }),
  }), url, ['api', 'mcp', 'preflight'])
  expect((await run(config, 'project')).status).toBe(403)
  expect(await (await run(config)).json()).toMatchObject({ status: 'ready', checks: {
    command: 'ok', dependency: 'ok', environment: 'ok', network: 'skipped', connection: 'ok',
  } })
  expect(await (await run({ ...config, command: 'mcp-missing-fixture' })).json()).toMatchObject({ checks: { command: 'failed' } })
  writeFileSync(join(home, 'mcp-broken'), '#!/nonexistent/interpreter\n', { mode: 0o700 })
  expect(await (await run({ ...config, command: 'mcp-broken' })).json()).toMatchObject({ checks: { dependency: 'failed' } })
  const denied = await run({ ...config, env: { TOKEN: 'secret-fixture' } })
  expect(await denied.text()).not.toContain('secret-fixture')
  expect(stored()).toBeUndefined()
})

test('HTTP preflight pins public answers for the handshake and refuses private DNS without connecting', async () => {
  const url = new URL('http://localhost/api/mcp/preflight')
  const input = { name, scope: 'user', config: {
    type: 'http', url: 'https://fixture.example/mcp', headers: { 'Accept-Language': 'zh-CN' },
  } }
  const run = async () => (await handleMcpApi(new Request(url, {
    method: 'POST', body: JSON.stringify(input),
  }), url, ['api', 'mcp', 'preflight'])).json()
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never)
  const addresses: string[] = []
  const outgoing = spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, reply: (value: unknown) => void) => {
    addresses.push(String(options.hostname))
    const stream = new PassThrough()
    stream.on('data', chunk => {
      const message = JSON.parse(chunk.toString())
      const response = Object.assign(new PassThrough(), {
        headers: { 'content-type': 'application/json' }, statusCode: message.method === 'initialize' ? 200 : 202,
      })
      reply(response)
      response.end(message.method === 'initialize' ? JSON.stringify({
        jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion,
          capabilities: {}, serverInfo: { name: 'fixture', version: '1' } },
      }) : '')
    })
    return stream
  }) as never)
  try {
    expect(await run()).toMatchObject({ status: 'failed', checks: { network: 'failed' } })
    expect(outgoing).not.toHaveBeenCalled()
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never)
    expect(await run()).toMatchObject({ status: 'ready', checks: { network: 'ok', connection: 'ok' } })
    expect(addresses.length).toBeGreaterThanOrEqual(2)
    expect(new Set(addresses)).toEqual(new Set(['93.184.216.34']))
  } finally {
    lookup.mockRestore()
    outgoing.mockRestore()
  }
})

test('preflight receipts are grant-bound, retryable and protect newer edits on apply and rollback', async () => {
  const preview = await sync('preflight')
  expect(preview.status).toBe('ready')
  const receipt = 'receipt' in preview ? preview.receipt : undefined
  expect(receipt).toBeString()
  expect(stored()).toBeUndefined()
  expect((await sync('apply', receipt)).status).toBe('added')
  expect((await sync('apply', receipt)).status).toBe('added')
  expect(stored()).toEqual(config)
  expect(await sync('preflight')).not.toHaveProperty('receipt')
  expect((await sync('rollback', receipt)).status).toBe('restored')
  expect((await sync('rollback', receipt)).status).toBe('restored')
  expect(stored()).toBeUndefined()
  const edit = (command: string) => saveGlobalConfig(current => ({
    ...current, mcpServers: { ...current.mcpServers, [name]: { ...config, command } },
  }))
  edit('mcp-old')
  const collision = await sync('preflight')
  expect(collision.status).toBe('conflict')
  const replace = 'receipt' in collision ? collision.receipt : undefined
  expect((await sync('apply', replace)).status).toBe('unsupported')
  edit('mcp-external')
  expect((await sync('replace', replace)).status).toBe('conflict')
  edit('mcp-old')
  expect((await sync('replace', replace)).status).toBe('added')
  expect((await sync('rollback', replace)).status).toBe('restored')
  expect(stored()).toMatchObject({ command: 'mcp-old' })
  const second = await sync('preflight')
  const another = 'receipt' in second ? second.receipt : undefined
  expect((await sync('replace', another)).status).toBe('added')
  edit('mcp-external')
  expect((await sync('rollback', another)).status).toBe('conflict')
  expect(stored()).toMatchObject({ command: 'mcp-external' })
  grant.abort()
  grant = new AbortController()
  expect((await sync('rollback', another)).status).toBe('unsupported')
}, 15000)

test('revoking access while preflight is waiting closes the pending transport and denies the result', async () => {
  let started!: () => void
  const pending = new Promise<void>(resolve => { started = resolve })
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never)
  let closed = false
  const outgoing = spyOn(https, 'request').mockImplementation(((options: https.RequestOptions) => {
    const stream = new PassThrough()
    options.signal!.addEventListener('abort', () => {
      closed = true
      stream.destroy(new Error('aborted'))
    }, { once: true })
    started()
    return stream
  }) as never)
  try {
    const result = applyRemoteSync(false, { kind: 'mcp', name, data: {
      action: 'preflight', scope: 'user', config: { type: 'http', url: 'https://fixture.example/mcp' },
    } }, signal, grant.signal)
    await pending
    grant.abort()
    expect((await result).status).toBe('failed')
    expect(closed).toBe(true)
    expect(stored()).toBeUndefined()
  } finally {
    lookup.mockRestore()
    outgoing.mockRestore()
  }
})

function remoteClient() {
  const handler = createRemoteHostApi({
    identity: () => 'host', diagnostics: async () => ({ headless: true, systemBrowser: false, chineseFonts: 'missing' }),
  })
  const context = {
    remoteBrowser: true, remoteDeviceId: 'device', remoteDeviceExpiresAt: Date.now() + 60000,
    remoteHostAccess: { signal: grant.signal },
  }
  const call = (path: string, body?: unknown) => {
    const url = new URL('https://fixture.test/api/remote-host' + path)
    const local = path === '/grants'
    return handler(new Request(url, {
      method: local ? 'PUT' : body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { [REMOTE_PROTOCOL_HEADER]: '1', [REMOTE_HOST_HEADER]: 'host',
        Authorization: local ? 'Bearer fixture-local' : 'Bearer native_' + 'x'.repeat(43) },
    }), url, local ? {} : context)
  }
  const preview = (scope: string) => call('/sync/preview', { kind: 'mcp', name, data: { action: 'preflight', scope, config } })
  const allow = (enabled: boolean) => call('/grants', { deviceId: 'device', grant: 'extensions', enabled })
  return { call, preview, allow }
}

test('remote host requires live extension authorization and user scope', async () => {
  const { call, preview, allow } = remoteClient()
  await call('')
  expect((await preview('user')).status).toBe(403)
  await allow(true)
  expect((await preview('local')).status).toBe(403)
  const reply = await (await preview('user')).json()
  expect(reply.status).toBe('ready')
  expect(JSON.stringify(reply)).not.toContain('warn')
  await allow(false)
  const apply = () => call('/sync/apply', { kind: 'mcp', name, data: { action: 'apply', scope: 'user', receipt: reply.receipt } })
  expect((await apply()).status).toBe(403)
  await allow(true)
  expect(await (await apply()).json()).toEqual({ status: 'unsupported' })
  expect(stored()).toBeUndefined()
})

const oldConfig = { ...config, command: 'mcp-old' }
function seedOldConfig() {
  saveGlobalConfig(current => ({
    ...current, mcpServers: { ...current.mcpServers, [name]: oldConfig },
  }))
}

test('reconnecting to the same host recovers only a confirmed replacement without replay', async () => {
  seedOldConfig()
  const { call, preview, allow } = remoteClient()
  await call('')
  await allow(true)
  const first = await (await preview('user')).json()
  expect(first.status).toBe('conflict')
  const submit = async (action: string) => (await call('/sync/apply', {
    kind: 'mcp', name, data: { action, scope: 'user', receipt: first.receipt },
  })).json()
  expect(await submit('replace')).toEqual({ status: 'added' })
  await call('')
  const writes = getGlobalConfigWriteCount()
  const resumed = await (await preview('user')).json()
  expect(resumed).toMatchObject({ status: 'added', receipt: first.receipt, checks: { connection: 'ok' } })
  expect(JSON.stringify(resumed)).not.toMatch(/warn|mcp-old/)
  expect(stored()).toEqual(config)
  expect(getGlobalConfigWriteCount()).toBe(writes)
  expect(await submit('rollback')).toEqual({ status: 'restored' })
  expect(await submit('replace')).toEqual({ status: 'unsupported' })
  expect(stored()).toEqual(oldConfig)
  const next = await (await preview('user')).json()
  expect(await (await call('/sync/apply', {
    kind: 'mcp', name, data: { action: 'replace', scope: 'user', receipt: next.receipt },
  })).json()).toEqual({ status: 'added' })
  await allow(false)
  await allow(true)
  const renewed = await (await preview('user')).json()
  expect(renewed.status).toBe('added')
  expect(renewed).not.toHaveProperty('receipt')
  await allow(false)
}, 15000)

test('a newer replacement supersedes the earlier rollback even after restoring the same value', async () => {
  seedOldConfig()
  const first = await sync('preflight')
  const receipt = 'receipt' in first ? first.receipt : undefined
  expect((await sync('replace', receipt)).status).toBe('added')
  const data = { action: 'preflight', scope: 'user', config: { ...config, args: [] } }
  const next = await applyRemoteSync(false, { kind: 'mcp', name, data }, signal, grant.signal)
  expect(next.status).toBe('conflict')
  const second = 'receipt' in next ? next.receipt : undefined
  expect((await sync('replace', second)).status).toBe('added')
  expect((await sync('rollback', second)).status).toBe('restored')
  expect(await sync('preflight')).not.toHaveProperty('receipt')
  expect((await sync('rollback', receipt)).status).toBe('unsupported')
  expect(stored()).toEqual(config)
}, 15000)

test('recovery is grant-bound and does not renew the original 15 minute window', async () => {
  seedOldConfig()
  const first = await sync('preflight')
  const receipt = 'receipt' in first ? first.receipt : undefined
  expect((await sync('replace', receipt)).status).toBe('added')
  const other = new AbortController()
  const data = { action: 'preflight', scope: 'user', config }
  const foreign = await applyRemoteSync(false, { kind: 'mcp', name, data }, signal, other.signal)
  other.abort()
  expect(foreign.status).toBe('added')
  expect(foreign).not.toHaveProperty('receipt')
  const now = Date.now.bind(Date)
  let minutes = 14
  const clock = spyOn(Date, 'now').mockImplementation(() => now() + minutes * 60_000)
  try {
    expect(await sync('preflight')).toMatchObject({ status: 'added', receipt })
    minutes = 16
    const expired = await sync('preflight')
    expect(expired.status).toBe('added')
    expect(expired).not.toHaveProperty('receipt')
    expect((await sync('rollback', receipt)).status).toBe('unsupported')
    expect(stored()).toEqual(config)
  } finally {
    clock.mockRestore()
  }
}, 15000)
