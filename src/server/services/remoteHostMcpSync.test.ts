import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import dns from 'node:dns/promises'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { RemoteHostManager } from '../../../desktop/electron/services/remoteHostManager.js'
import { RemoteHostProfiles } from '../../../desktop/electron/services/remoteHostProfiles.js'
import { enableConfigs, getGlobalConfig, getGlobalConfigWriteCount, saveGlobalConfig } from '../../utils/config.js'
import { handleMcpApi } from '../api/mcp.js'
import { createRemoteHostApi } from '../api/remoteHost.js'
import { PublicAccessServer } from '../publicAccess.js'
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

function remoteClient(identity = () => 'host', deviceId = 'device', api?: ReturnType<typeof createRemoteHostApi>) {
  const handler = api ?? createRemoteHostApi({
    identity, diagnostics: async () => ({ headless: true, systemBrowser: false, chineseFonts: 'missing' }),
  })
  const context = {
    remoteBrowser: true, remoteDeviceId: deviceId, remoteDeviceExpiresAt: Date.now() + 60 * 60_000,
    remoteHostAccess: { signal: grant.signal },
  }
  const call = (path: string, body?: unknown) => {
    const url = new URL('https://fixture.test/api/remote-host' + path)
    const local = path === '/grants'
    return handler(new Request(url, {
      method: local ? 'PUT' : body ? 'POST' : 'GET', body: body instanceof ReadableStream ? body : JSON.stringify(body),
      headers: { [REMOTE_PROTOCOL_HEADER]: '1', [REMOTE_HOST_HEADER]: identity(),
        Authorization: local ? 'Bearer fixture-local' : 'Bearer native_' + 'x'.repeat(43) },
    }), url, local ? {} : context)
  }
  const preview = (scope: string) => call('/sync/preview', { kind: 'mcp', name, data: { action: 'preflight', scope, config } })
  const recover = (input: unknown = config) => call('/sync/preview', {
    kind: 'mcp', name, data: { action: 'preflight', scope: 'user', config: input, recoverAddition: true },
  })
  const submit = (receipt: string, action = 'apply', target = name) => call('/sync/apply', {
    kind: 'mcp', name: target, data: { action, scope: 'user', receipt },
  })
  const allow = (enabled: boolean) => call('/grants', { deviceId, grant: 'extensions', enabled })
  return { call, preview, allow, recover, submit, handler }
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

for (const transport of ['http', 'sse', 'stdio'] as const) {
  test.each(['reapproval', 'host'] as const)(`legacy ${transport} MCP import respects %s during validation`, async change => {
    let host = 'initial'
    const client = await authorizedClient(() => host)
    const data = transport === 'stdio'
      ? { command: config.command, args: config.args }
      : { type: transport, url: 'https://fixture.example/mcp' }
    const input = { kind: 'mcp', name, data }
    expect(await (await client.call('/sync/preview', input)).json()).toEqual({ status: 'ready' })
    const policy = await import('../../services/mcp/config.js')
    const validate = policy.validateMcpConfigForWrite
    const checking = spyOn(policy, 'validateMcpConfigForWrite').mockImplementationOnce(async (...args) => {
      const result = await validate(...args)
      if (change === 'reapproval') {
        await client.allow(false)
        await client.allow(true)
      } else {
        host = 'other'
      }
      return result
    })
    try {
      const stale = await client.call('/sync/apply', input)
      expect(checking).toHaveBeenCalled()
      expect(stored()).toBeUndefined()
      if (change === 'reapproval') expect(stale.status).toBe(403)
      else expect(await stale.json()).not.toMatchObject({ status: 'added' })
    } finally {
      checking.mockRestore()
    }
    // A fresh explicit action is still supported on the original host.
    host = 'initial'
    expect(await (await client.call('/sync/apply', input)).json()).toEqual({ status: 'added' })
    expect(stored()).toEqual(data)
    expect(await (await client.call('/sync/apply', input)).json()).toEqual({ status: 'conflict' })
  })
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

async function authorizedClient(identity?: () => string) {
  const client = remoteClient(identity)
  await client.call('')
  expect((await client.allow(true)).ok).toBe(true)
  return client
}

test('a legacy addition does not become recoverable and its original receipt cannot delete a recreated entry', async () => {
  const client = await authorizedClient()
  const first = await (await client.preview('user')).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })
  expect(await (await client.recover()).json()).not.toHaveProperty('receipt')
  saveGlobalConfig(current => ({ ...current, mcpServers: { ...current.mcpServers, [name]: structuredClone(config) } }))
  expect(await (await client.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'conflict' })
  expect(stored()).toEqual(config)
})

test('a legacy receipt cannot bypass a later restriction on the added MCP', async () => {
  const client = await authorizedClient()
  const first = await (await client.preview('user')).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })
  const policy = await import('../../services/mcp/config.js')
  const disabled = spyOn(policy, 'isMcpServerDisabledForExecution').mockReturnValue(true)
  try {
    expect(await (await client.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'unsupported' })
    expect(stored()).toEqual(config)
  } finally {
    disabled.mockRestore()
  }
})

function delayedRollback(client: ReturnType<typeof remoteClient>, receipt: string) {
  let finish!: () => void
  const pending = client.call('/sync/apply', new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          kind: 'mcp', name, data: { action: 'rollback', scope: 'user', receipt },
        })))
        controller.close()
      }
    },
  }))
  return { pending, finish }
}

test('a rollback waiting for its body rechecks the target before committing', async () => {
  let host = 'host'
  const client = await authorizedClient(() => host)
  const first = await (await client.recover()).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })
  const { pending, finish } = delayedRollback(client, first.receipt)
  host = 'new-host'
  finish()
  expect((await pending).status).toBe(409)
  expect(stored()).toEqual(config)
})

// The stdio fixture exits before the handshake unless LOG_LEVEL is warn.
const failedHandshake = { ...config, env: { LOG_LEVEL: 'error' } }

test('a failed preflight on the same host preserves the original rollback receipt', async () => {
  const client = await authorizedClient()
  const first = await (await client.recover()).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })
  expect(await (await client.recover(failedHandshake)).json()).toMatchObject({
    status: 'failed', checks: { connection: 'failed' },
  })
  expect(await (await client.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'restored' })
  expect(stored()).toBeUndefined()
})

test.each(['policy', 'connection'] as const)('a host change during a failed %s preflight retires old rollback receipts', async failure => {
  let host = 'host'
  const client = await authorizedClient(() => host)
  const first = await (await client.recover()).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })

  const policy = await import('../../services/mcp/config.js')
  const disabled = spyOn(policy, 'isMcpServerDisabledForExecution').mockImplementationOnce(() => {
    host = 'another-host'
    return failure === 'policy'
  })
  let failed: Response
  try {
    failed = await client.recover(failedHandshake)
  } finally {
    disabled.mockRestore()
  }

  host = 'host'
  expect(await (await client.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'unsupported' })
  expect(stored()).toEqual(config)
  expect(failed.status).toBe(403)
  expect(await (await client.recover()).json()).not.toHaveProperty('receipt')
})

test('a host change during write validation cancels the rollback before it edits the new target', async () => {
  let host = 'host'
  const client = await authorizedClient(() => host)
  const first = await (await client.recover()).json()
  expect(await (await client.submit(first.receipt)).json()).toEqual({ status: 'added' })
  const policy = await import('../../services/mcp/config.js')
  const validate = policy.validateMcpConfigForWrite
  const checking = spyOn(policy, 'validateMcpConfigForWrite').mockImplementationOnce(async (...args) => {
    const result = await validate(...args)
    host = 'another-host'
    return result
  })
  try {
    expect((await client.submit(first.receipt, 'rollback')).ok).toBe(false)
    expect(stored()).toEqual(config)
  } finally {
    checking.mockRestore()
  }
})

test('only an opted-in, matching addition can be recovered by its original grant within 15 minutes', async () => {
  const owner = await authorizedClient()
  const other = await authorizedClient()
  const first = await (await owner.recover()).json()
  expect(first.status).toBe('ready')
  expect(await (await owner.submit(first.receipt)).json()).toEqual({ status: 'added' })
  expect(await (await owner.preview('user')).json()).not.toHaveProperty('receipt')
  expect(await (await other.recover()).json()).not.toHaveProperty('receipt')
  expect(await (await other.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'unsupported' })
  expect(await (await owner.submit(first.receipt, 'rollback', 'other')).json()).toEqual({ status: 'unsupported' })
  const changed = await (await owner.recover({ ...config, args: [] })).json()
  expect(changed.status).toBe('conflict')
  expect(changed.receipt).not.toBe(first.receipt)
  const now = Date.now.bind(Date)
  let minutes = 14
  const clock = spyOn(Date, 'now').mockImplementation(() => now() + minutes * 60_000)
  try {
    expect(await (await owner.recover()).json()).toMatchObject({ status: 'added', receipt: first.receipt })
    minutes = 16
    expect(await (await owner.recover()).json()).not.toHaveProperty('receipt')
    expect(await (await owner.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'unsupported' })
  } finally {
    clock.mockRestore()
  }
  expect(stored()).toEqual(config)
}, 15_000)

for (const change of ['host', 'version', 'grant'] as const) {
  test(`an addition cannot be recovered or removed after a change of ${change}`, async () => {
    const version = process.env.APP_VERSION
    let host = 'host'
    try {
      const client = await authorizedClient(() => host)
      const first = await (await client.recover()).json()
      expect((await (await client.submit(first.receipt)).json()).status).toBe('added')
      if (change === 'host') host = 'new-host'
      if (change === 'version') process.env.APP_VERSION = 'updated-fixture'
      if (change === 'grant') {
        await client.allow(false)
        await client.allow(true)
      }
      await client.call('')
      expect(await (await client.recover()).json()).not.toHaveProperty('receipt')
      expect(await (await client.submit(first.receipt, 'rollback')).json()).toEqual({ status: 'unsupported' })
      expect(stored()).toEqual(config)
    } finally {
      if (version === undefined) delete process.env.APP_VERSION
      else process.env.APP_VERSION = version
    }
  })
}

test('a later same-name write cannot be undone by the original addition, even after restoring identical data', async () => {
  const client = await authorizedClient()
  const first = await (await client.recover()).json()
  expect((await (await client.submit(first.receipt)).json()).status).toBe('added')
  seedOldConfig()
  saveGlobalConfig(current => ({ ...current, mcpServers: { ...current.mcpServers, [name]: structuredClone(config) } }))
  expect((await (await client.submit(first.receipt, 'rollback')).json()).status).toBe('conflict')
  expect(await (await client.recover()).json()).not.toHaveProperty('receipt')
  expect(stored()).toEqual(config)
})

test('a replacement cannot undo an identical addition by another device after local deletion', async () => {
  seedOldConfig()
  const first = await authorizedClient()
  const second = remoteClient(undefined, 'second', first.handler)
  await second.call('')
  expect((await second.allow(true)).ok).toBe(true)
  const replacement = await (await first.recover()).json()
  expect(replacement.status).toBe('conflict')
  expect((await (await first.submit(replacement.receipt, 'replace')).json()).status).toBe('added')
  const url = new URL('http://localhost/api/mcp/' + name + '?scope=user')
  const removed = await handleMcpApi(new Request(url, { method: 'DELETE' }), url, ['api', 'mcp', name])
  expect(removed.status).toBe(200)
  expect(stored()).toBeUndefined()
  const addition = await (await second.recover()).json()
  expect(addition.status).toBe('ready')
  expect((await (await second.submit(addition.receipt)).json()).status).toBe('added')

  expect((await (await first.submit(replacement.receipt, 'rollback')).json()).status).toBe('conflict')
  expect(stored()).toEqual(config)
  expect(await (await first.recover()).json()).not.toHaveProperty('receipt')
  expect((await (await second.recover()).json()).receipt).toBe(addition.receipt)
  expect((await (await second.submit(addition.receipt, 'rollback')).json()).status).toBe('restored')
  expect(stored()).toBeUndefined()
})

test('a local edit during rollback validation invalidates the replacement even with identical fields', async () => {
  seedOldConfig()
  const owner = await authorizedClient()
  const first = await (await owner.recover()).json()
  expect((await (await owner.submit(first.receipt, 'replace')).json()).status).toBe('added')
  const policy = await import('../../services/mcp/config.js')
  const validate = policy.validateMcpConfigForWrite
  const checking = spyOn(policy, 'validateMcpConfigForWrite').mockImplementationOnce(async (...args) => {
    const result = await validate(...args)
    saveGlobalConfig(current => ({ ...current, mcpServers: { ...current.mcpServers, [name]: structuredClone(config) } }))
    return result
  })
  try {
    expect((await (await owner.submit(first.receipt, 'rollback')).json()).status).toBe('conflict')
    expect(stored()).toEqual(config)
    expect(await (await owner.recover()).json()).not.toHaveProperty('receipt')
  } finally {
    checking.mockRestore()
  }
})

test('a rollback waiting for validation cannot undo a different grant after the receipt was consumed', async () => {
  seedOldConfig()
  const other = await authorizedClient()
  const preview = await sync('preflight')
  const receipt = 'receipt' in preview ? preview.receipt : undefined
  expect((await sync('replace', receipt)).status).toBe('added')
  const { syncRemoteMcp } = await import('./remoteHostMcpSync.js')
  const policy = await import('../../services/mcp/config.js')
  const validate = policy.validateMcpConfigForWrite
  let nextReceipt: string | undefined
  const checking = spyOn(policy, 'validateMcpConfigForWrite').mockImplementationOnce(async (...args) => {
    expect((await sync('rollback', receipt)).status).toBe('restored')
    const next = await (await other.recover()).json()
    nextReceipt = next.receipt
    expect((await (await other.submit(next.receipt, 'replace')).json()).status).toBe('added')
    return validate(...args)
  })
  try {
    // Drive the delayed operation below the API's serial write queue so
    // the second rollback can consume this receipt during validation.
    const input = { action: 'rollback', scope: 'user', receipt }
    const delayed = await syncRemoteMcp(true, name, input, signal, grant.signal)
    expect(delayed.status).toBe('conflict')
    expect(stored()).toEqual(config)
    expect(nextReceipt).toBeString()
    expect((await (await other.recover()).json()).receipt).toBe(nextReceipt)
  } finally {
    checking.mockRestore()
  }
}, 15_000)

test('a late rollback cannot undo a different grant after the receipt was consumed', async () => {
  seedOldConfig()
  const owner = await authorizedClient()
  const other = await authorizedClient()
  const first = await (await owner.recover()).json()
  expect((await (await owner.submit(first.receipt, 'replace')).json()).status).toBe('added')
  // The host serializes writes after decoding the request. Let the first
  // request finish arriving only after a second device made its own change.
  const { pending, finish } = delayedRollback(owner, first.receipt)
  let nextReceipt: string
  try {
    expect((await (await owner.submit(first.receipt, 'rollback')).json()).status).toBe('restored')
    const next = await (await other.recover()).json()
    nextReceipt = next.receipt
    expect((await (await other.submit(nextReceipt, 'replace')).json()).status).toBe('added')
  } finally {
    finish()
    await pending
  }
  expect((await (await pending).json()).status).toBe('conflict')
  expect(stored()).toEqual(config)
  expect((await (await other.recover()).json()).receipt).toBe(nextReceipt)
}, 15_000)

test('concurrent same-name additions give rollback only to the writer and never replay a stale apply', async () => {
  const a = await authorizedClient()
  const b = await authorizedClient()
  const first = await (await a.recover()).json()
  const second = await (await b.recover()).json()
  const results = await Promise.all([a.submit(first.receipt), b.submit(second.receipt)])
  const outcomes = await Promise.all(results.map(result => result.json()))
  expect(outcomes.map(result => result.status).sort()).toEqual(['added', 'conflict'])
  const [winner, loser, receipt, stale] = outcomes[0].status === 'added'
    ? [a, b, first.receipt, second.receipt] as const : [b, a, second.receipt, first.receipt] as const
  expect(await (await loser.submit(stale)).json()).toEqual({ status: 'unsupported' })
  expect(await (await loser.recover()).json()).not.toHaveProperty('receipt')
  expect(await (await winner.recover()).json()).toMatchObject({ status: 'added', receipt })
  expect(await (await winner.submit(receipt, 'rollback')).json()).toEqual({ status: 'restored' })
  expect(await (await winner.submit(receipt, 'rollback')).json()).toEqual({ status: 'restored' })
  expect(await (await loser.submit(stale)).json()).toEqual({ status: 'unsupported' })
  expect(await (await winner.submit(receipt)).json()).toEqual({ status: 'unsupported' })
  expect(stored()).toBeUndefined()
})

test('disk-backed additions remain independently reversible and reject an identical external recreation', async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', `
    import assert from 'node:assert/strict'
    import { readFileSync, renameSync, writeFileSync } from 'node:fs'
    globalThis.fetch = async () => { throw Error('Unexpected fixture request') }
    const { applyRemoteSync } = await import(${JSON.stringify(new URL('./remoteHostSync.ts', import.meta.url).href)})
    const { getGlobalClaudeFile } = await import(${JSON.stringify(new URL('../../utils/env.ts', import.meta.url).href)})
    const { getGlobalConfigWriteCount } = await import(${JSON.stringify(new URL('../../utils/config.ts', import.meta.url).href)})
    const signal = new AbortController().signal
    const config = ${JSON.stringify(config)}
    const file = getGlobalClaudeFile()
    const read = () => JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ extra: 'preserved', mcpServers: { other: { command: 'existing' } } }))
    const run = (name, action, receipt) => applyRemoteSync(action !== 'preflight', {
      kind: 'mcp', name, data: { action, scope: 'user', ...(receipt ? { receipt } : { config, recoverAddition: true }) },
    }, signal, signal)
    const add = async name => {
      const preview = await run(name, 'preflight')
      assert.equal(preview.status, 'ready')
      assert.equal((await run(name, 'apply', preview.receipt)).status, 'added')
      return preview.receipt
    }
    const a = await add('first')
    const b = await add('second')
    const writes = getGlobalConfigWriteCount()
    assert.equal((await run('first', 'apply', a)).status, 'added')
    assert.equal((await run('first', 'preflight')).receipt, a)
    assert.equal(getGlobalConfigWriteCount(), writes)
    assert.equal((await run('first', 'rollback', a)).status, 'restored')
    assert.equal((await run('first', 'rollback', a)).status, 'restored')
    assert.equal((await run('second', 'preflight')).receipt, b)
    assert.deepEqual(read().mcpServers, { second: config, other: { command: 'existing' } })
    const replacement = readFileSync(file)
    writeFileSync(file + '.new', replacement)
    renameSync(file + '.new', file)
    assert.equal((await run('second', 'rollback', b)).status, 'conflict')
    assert.equal((await run('second', 'preflight')).receipt, undefined)
    assert.equal(getGlobalConfigWriteCount(), writes + 1)
    assert.equal(read().extra, 'preserved')
    assert.deepEqual(readFileSync(file), replacement)
    const overwrite = await run('other', 'preflight')
    assert.equal(overwrite.status, 'conflict')
    assert.equal((await run('other', 'replace', overwrite.receipt)).status, 'added')
    await add('another')
    assert.equal((await run('other', 'preflight')).receipt, overwrite.receipt)
    const afterReplace = readFileSync(file)
    const withoutOther = read()
    delete withoutOther.mcpServers.other
    writeFileSync(file, JSON.stringify(withoutOther))
    writeFileSync(file + '.new', afterReplace)
    renameSync(file + '.new', file)
    const beforeRetry = getGlobalConfigWriteCount()
    assert.equal((await run('other', 'replace', overwrite.receipt)).status, 'conflict')
    assert.equal((await run('other', 'preflight')).receipt, undefined)
    assert.equal((await run('other', 'rollback', overwrite.receipt)).status, 'unsupported')
    assert.equal(getGlobalConfigWriteCount(), beforeRetry)
    assert.deepEqual(readFileSync(file), afterReplace)
    const c = await add('third')
    const manual = read()
    manual.mcpServers.third.env = { TOKEN: 'private-fixture' }
    writeFileSync(file, JSON.stringify(manual))
    const review = await run('third', 'preflight')
    assert.equal(review.status, 'unsupported')
    assert.ok(!JSON.stringify(review).includes('private-fixture'))
    assert.equal((await run('third', 'rollback', c)).status, 'unsupported')
    assert.deepEqual(read(), manual)
    const next = await run('new_entry', 'preflight')
    assert.equal(next.status, 'ready')
    const malformed = { ...manual, mcpServers: [config] }
    writeFileSync(file, JSON.stringify(malformed))
    assert.equal((await run('new_entry', 'apply', next.receipt)).status, 'conflict')
    assert.equal((await run('new_entry', 'preflight')).status, 'unsupported')
    assert.deepEqual(read(), malformed)
  `], {
    cwd: home, stdout: 'ignore', stderr: 'pipe', timeout: 15_000,
    env: createSandboxedTestEnvironment(home, { NODE_ENV: 'production', CLAUDE_CONFIG_DIR: home, PATH: process.env.PATH! }),
  })
  const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, errors).toBe(0)
}, 20_000)

test('a paired desktop recovers a new MCP after a lost apply response and reconnect, then explicitly undoes it once', async () => {
  const origin = 'https://fixture.test'
  const api = createRemoteHostApi({
    identity: () => 'host', diagnostics: async () => ({ headless: true, systemBrowser: false, chineseFonts: 'missing' }),
  })
  const gateway = new PublicAccessServer({
    handleApiRequest: api, storePath: join(home, 'devices.json'), serverPort: () => 3456,
    handleStatic: async () => null, websocket: { message() {} },
  })
  const store = new RemoteHostProfiles(home, {
    isEncryptionAvailable: () => false, encryptString: () => { throw Error() }, decryptString: () => { throw Error() },
  })
  const writes: string[] = []
  const local = 'http://127.0.0.1:8321'
  const { port } = gateway.enable(origin)
  const manager = new RemoteHostManager({
    store: () => store, local: async () => ({ baseUrl: local, token: 'fixture-local' }),
    view: () => { throw Error() }, open: async () => {}, changed: () => {},
    transport: async (address, init) => {
      if (address === local + '/api/remote-host/sync/export') {
        return Response.json({ items: [{ kind: 'mcp', name, data: config }] })
      }
      const url = new URL(address)
      if (url.origin !== origin) throw Error('Unexpected request')
      const result = await fetch('http://127.0.0.1:' + port + url.pathname, init)
      if (url.pathname.endsWith('/sync/apply')) {
        writes.push(JSON.parse(String(init.body)).data.action)
        if (writes.length === 1) {
          await result.body?.cancel()
          throw Error('Lost response after the host wrote the configuration')
        }
      }
      return result
    },
  })
  const control = (action: string, input = {}) => gateway.control(new Request('http://localhost/api/public-access/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer fixture-local' }, body: JSON.stringify(input),
  }))
  try {
    const { secret } = await (await control('pairing')).json() as { secret: string }
    const pair = await manager.request({ action: 'pair', attempt: 'fixture', link: origin + '/remote#pair=' + secret, name: 'Fixture' })
    expect(pair.pairing).toBe('pending')
    await control('approve', { id: gateway.status().pending[0]!.id })
    expect((await manager.request({ action: 'claim', attempt: 'fixture' })).pairing).toBe('approved')
    const id = store.list()[0]!.id
    const target = () => ({ id, generation: manager.status().generation })
    const selected = await manager.request({ ...target(), action: 'switch' })
    const deviceId = selected.connection.hello!.deviceId
    const grants = new URL(local + '/api/remote-host/grants')
    expect((await api(new Request(grants, {
      method: 'PUT', headers: { Authorization: 'Bearer fixture-local' },
      body: JSON.stringify({ deviceId, grant: 'extensions', enabled: true }),
    }), grants)).ok).toBe(true)
    const reconnect = async () => {
      await manager.request({ ...target(), action: 'reconnect' })
      const list = await manager.request({ ...target(), action: 'preview' })
      expect(JSON.stringify(list)).not.toMatch(/warn|mcp-fixture|receipt|native_/)
      return list.mcpChoices![0]!.id
    }
    const run = (candidate: string, operation: 'apply' | 'preflight' | 'rollback') =>
      manager.request({ ...target(), action: 'syncMcp', candidate, operation })
    const original = await reconnect()
    expect((await run(original, 'preflight')).mcpChoice?.operation).toBe('apply')
    const lost = await run(original, 'apply')
    expect(lost.mcpChoice?.status).toBe('failed')
    expect(lost.mcpChoice).toMatchObject({ unconfirmed: true, operation: 'preflight' })
    expect(stored()).toEqual(config)
    const candidate = await reconnect()
    expect((await run(original, 'rollback')).error).toBe('failed')
    const recovered = await run(candidate, 'preflight')
    expect(recovered.mcpChoice).toMatchObject({ status: 'added', operation: 'rollback' })
    expect(JSON.stringify(recovered)).not.toMatch(/warn|mcp-fixture|receipt|native_/)
    expect(writes).toEqual(['apply'])
    expect((await run(candidate, 'apply')).error).toBe('failed')
    expect((await run(candidate, 'rollback')).mcpChoice?.status).toBe('restored')
    expect((await run(candidate, 'rollback')).error).toBe('failed')
    expect(writes).toEqual(['apply', 'rollback'])
    expect(stored()).toBeUndefined()
  } finally {
    manager.reset()
    gateway.disable()
  }
}, 15_000)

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
