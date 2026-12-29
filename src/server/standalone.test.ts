import { expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { readRemotePairLink } from '../../desktop/src/lib/desktopHost/remoteHosts.js'
import { createOfflineTestEnvironment } from '../../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../../scripts/quality-gate/sandbox.js'
import { getEchoFlowInternalDir } from '../utils/echoFlowConfigRoot.js'
import { runStandalone } from './standalone.js'

const origin = 'https://standalone.example.test'
const direct = [join(import.meta.dir, 'standalone.ts')]
const cli = [join(import.meta.dir, '../../bin/agentmates'), 'standalone']

async function reserveStandalonePorts() {
  const listen = () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const main = listen()
  try {
    // Hold both sockets at once so the OS cannot reuse the main port for the gateway.
    return { port: String(main.port), occupied: listen() }
  } finally {
    await main.stop(true)
  }
}

test('standalone CLI and direct entry share the authenticated gateway and device lifecycle', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'standalone', seedProviders: false,
    source: createOfflineTestEnvironment({}), sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
    envOverrides: {
      NODE_ENV: 'test', ANTHROPIC_API_KEY: 'fixture-key', ECHOFLOW_SKIP_DOTENV: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  })
  const directory = join(sandbox.home, 'standalone')
  const data = ['--data-dir', directory]
  const state = join(getEchoFlowInternalDir(directory), 'standalone.run')
  const { port, occupied } = await reserveStandalonePorts()
  const gateway = String(occupied.port)
  const start = ['start', '--im', '--public-url', origin, '--port', port, '--gateway-port', gateway]
  const base = 'http://127.0.0.1:' + gateway
  const options = {
    cwd: sandbox.home,
    env: { ...sandbox.env, CLAUDE_CONFIG_DIR: join(sandbox.home, 'cli-profile') },
  }
  const command = (entry: string[], args: string[]) => ['--no-env-file', '--no-install', ...entry, ...args, ...data]
  async function invoke(args: string[], expected = 0, entry = direct) {
    const child = Bun.spawn([process.execPath, ...command(entry, args)], {
      ...options, stdout: 'pipe', stderr: 'pipe', timeout: 10000,
    })
    const [code, output, errors] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(code, errors).toBe(expected)
    if (expected) expect(output + errors).not.toContain('#pair=')
    return expected ? errors : output.trim()
  }
  function launch(entry: string[]) {
    const child = spawn(process.execPath, command(entry, start), options)
    const exited = once(child, 'exit')
    let errors = ''
    child.stderr.on('data', chunk => { errors += chunk })
    const lines = createInterface({ input: child.stdout })
    const timer = setTimeout(() => child.kill('SIGTERM'), 15000)
    async function link() {
      for await (const line of lines) {
        const parsed = readRemotePairLink(line)
        if (parsed) {
          clearTimeout(timer)
          expect(parsed.baseUrl).toBe(origin)
          expect(errors).not.toContain(parsed.secret)
          return parsed.secret
        }
      }
      throw new Error('Server stopped before pairing: ' + errors)
    }
    async function stop(signal: NodeJS.Signals) {
      clearTimeout(timer)
      child.kill(signal)
      return (await exited)[0]
    }
    return { link, stop, diagnostics: () => errors }
  }
  const post = (action: string, body: object) => fetch(base + '/api/public-access/' + action, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  async function approve(secret: string) {
    const request = { secret, name: 'Test desktop', clientType: 'native' }
    const pending = await (await post('pair', request)).json() as { id: string; claimSecret: string }
    expect((await post('pair', request)).status).toBe(401)
    expect(await (await post('claim', pending)).json()).toEqual({ status: 'pending' })
    const status = JSON.parse(await invoke(['status'], 0, cli))
    expect(status.pending).toEqual([{ id: pending.id, name: request.name }])
    expect(JSON.stringify(status)).not.toContain(pending.claimSecret)
    await invoke(['approve', pending.id])
    const claim = await (await post('claim', pending)).json() as { token: string; deviceId: string }
    expect(claim.token).toStartWith('native_')
    return claim
  }
  const session = async (token: string) => (await fetch(base + '/api/public-access/session', {
    headers: { Authorization: 'Bearer ' + token },
  })).json()
  let service: ReturnType<typeof launch> | undefined
  try {
    try {
      expect(port).not.toBe(gateway)
      expect(await invoke(start, 1)).toContain('Check gateway port and device store.')
    } finally {
      await occupied.stop(true)
    }
    service = launch(cli)
    const first = await service.link()
    const originalCredential = readFileSync(state, 'utf8').split('\n').at(-1)
    expect(statSync(state).mode & 0o777).toBe(0o600)
    expect((await fetch('http://127.0.0.1:' + port + '/api/public-access/status')).status).toBe(403)
    expect(await invoke(start, 1)).toContain('already running')
    const refused = readRemotePairLink(await invoke(['pair']))!
    expect((await post('pair', { secret: first })).status).toBe(401)
    const request = await (await post('pair', { secret: refused.secret })).json() as { id: string; claimSecret: string }
    await invoke(['reject', request.id])
    expect(await (await post('claim', request)).json()).toEqual({ status: 'rejected' })
    const replacement = readRemotePairLink(await invoke(['pair']))!
    const device = await approve(replacement.secret)
    const grants = async () => JSON.parse(await invoke(['grants']))
    expect(await grants()).toEqual({ devices: [] })
    expect(await invoke(['grant-login', device.deviceId], 1)).toContain('connect')
    expect(await invoke(['grant-extensions', 'missing'], 1)).toContain('Unknown device ID')
    const headers = { Authorization: 'Bearer ' + device.token }
    expect((await fetch(base + '/api/remote-host', { headers })).status).toBe(426)
    const hostHeaders = { ...headers, Origin: origin, 'Content-Type': 'application/json', 'X-EchoFlow-Protocol': '1' }
    const remote = base + '/api/remote-host'
    const hello = await (await fetch(remote, { headers: hostHeaders })).json()
    expect(hello.capabilities).toMatchObject({ im: false, login: false, extensions: false })
    const other = await approve(readRemotePairLink(await invoke(['pair']))!.secret)
    const otherHeaders = { ...hostHeaders, Authorization: 'Bearer ' + other.token }
    const capabilities = async (auth: typeof hostHeaders) => (await (await fetch(remote, { headers: auth })).json()).capabilities
    expect(await capabilities(otherHeaders)).toMatchObject({ login: false, extensions: false })
    await Promise.all([
      invoke(['grant-login', device.deviceId], 0, cli),
      invoke(['grant-extensions', device.deviceId]),
    ])
    await invoke(['grant-login', device.deviceId])
    expect(await capabilities(hostHeaders)).toMatchObject({ login: true, extensions: true, im: false })
    expect(await capabilities(otherHeaders)).toMatchObject({ login: false, extensions: false, im: false })
    await invoke(['revoke-login', device.deviceId])
    expect(await grants()).toEqual({ devices: [
      { id: device.deviceId, grants: ['extensions'] },
      { id: other.deviceId, grants: [] },
    ] })
    await invoke(['revoke-extensions', device.deviceId])
    await invoke(['revoke-extensions', device.deviceId])
    await invoke(['revoke', other.deviceId])
    expect(await grants()).toEqual({ devices: [{ id: device.deviceId, grants: [] }] })
    expect(await invoke(['grant-extensions', other.deviceId], 1)).toContain('Unknown device ID')
    const im = (action = '', input = {}) => fetch(remote + '/im' + action, {
      headers: { ...hostHeaders, 'X-EchoFlow-Host': hello.hostId },
      method: action ? 'POST' : 'GET',
      body: action ? JSON.stringify(input) : undefined,
    })
    const select = () => im('/select', { platforms: ['wechat'] })
    const reconnect = () => im('/reconnect', { platform: 'wechat' })
    expect((await im()).status).toBe(403)
    expect((await select()).status).toBe(403)
    expect((await reconnect()).status).toBe(403)
    await invoke(['grant-im', device.deviceId])
    expect(await (await fetch(remote, { headers: hostHeaders })).json()).toMatchObject({
      capabilities: { im: true, imControl: true, imSelection: true, imReconnect: true },
    })
    expect((await select()).status).toBe(400)
    expect((await reconnect()).status).toBe(400)
    expect(await (await im()).json()).toEqual({ running: [], configured: [], states: {}, busy: false })
    for (const action of ['/restart', '/stop', '/start']) {
      const result = await im(action)
      expect(result.status, action + await result.text()).toBe(200)
    }
    await invoke(['revoke-im', device.deviceId])
    expect((await im('/restart')).status).toBe(403)
    expect((await select()).status).toBe(403)
    expect((await reconnect()).status).toBe(403)
    const audit = service.diagnostics().split('\n').filter(line => line.startsWith('{"event":"remote-im"')).map(line => JSON.parse(line))
    expect(audit).toEqual(['select', 'reconnect', 'status', 'restart', 'stop', 'start'].map(action => ({
      event: 'remote-im', deviceId: device.deviceId, action, confirmed: !['select', 'reconnect'].includes(action),
    })))
    expect(service.diagnostics()).not.toContain(device.token)
    expect(await session(device.token)).toMatchObject({ authenticated: true })
    await invoke(['grant-im', device.deviceId])
    expect((await im()).status).toBe(200)
    await invoke(['grant-login', device.deviceId])
    await invoke(['grant-extensions', device.deviceId])
    expect(await grants()).toEqual({ devices: [{ id: device.deviceId, grants: ['im', 'login', 'extensions'] }] })
    expect(await service.stop('SIGINT')).toBe(0)
    expect(await invoke(['status'], 1)).toContain('No active')
    service = launch(direct)
    await service.link()
    expect(readFileSync(state, 'utf8').split('\n').at(-1)).not.toBe(originalCredential)
    expect(await session(device.token)).toMatchObject({ authenticated: true })
    expect(await grants()).toEqual({ devices: [] })
    expect(await capabilities(hostHeaders)).toMatchObject({ login: false, extensions: false, im: false })
    expect((await im()).status).toBe(403)
    expect((await select()).status).toBe(403)
    expect((await reconnect()).status).toBe(403)
    const devices = join(getEchoFlowInternalDir(directory), 'public-access-devices.json')
    renameSync(devices, devices + '.backup')
    mkdirSync(devices)
    try {
      const failure = await invoke(['rotate', device.deviceId], 1)
      expect(failure).toContain('retry before restarting')
      expect(await session(device.token)).toEqual({ authenticated: false })
      expect(await grants()).toEqual({ devices: [] })
      expect(JSON.parse(await invoke(['status'])).devices).toMatchObject([{ id: device.deviceId, revocationPending: true }])
    } finally {
      rmdirSync(devices)
      renameSync(devices + '.backup', devices)
    }
    const rotated = readRemotePairLink(await invoke(['rotate', device.deviceId]))!
    expect(await session(device.token)).toEqual({ authenticated: false })
    const second = await approve(rotated.secret)
    await invoke(['revoke', second.deviceId])
    expect(await session(second.token)).toEqual({ authenticated: false })
    await service.stop('SIGKILL')
    expect(await invoke(['status'], 1)).toContain('No active')
    service = launch(direct)
    const retained = await approve(await service.link())
    expect(await session(device.token)).toEqual({ authenticated: false })
    expect(await session(second.token)).toEqual({ authenticated: false })
    const previousCredential = readFileSync(state, 'utf8').split('\n').at(-1)
    await service.stop('SIGKILL')
    const restartWithReusedPid = ['-e', `
      import { readFileSync, writeFileSync } from 'node:fs'
      process.env.CLAUDE_CONFIG_DIR = ${JSON.stringify(directory)}
      const file = ${JSON.stringify(state)}
      const fields = readFileSync(file, 'utf8').split('\\n')
      fields[0] = String(process.pid)
      writeFileSync(file, fields.join('\\n'))
      const { runStandalone } = await import(${JSON.stringify(new URL('./standalone.ts', import.meta.url).href)})
      await runStandalone(process.argv.slice(1))
    `, '--']
    service = launch(restartWithReusedPid)
    await service.link()
    expect(readFileSync(state, 'utf8').split('\n').at(-1)).not.toBe(previousCredential)
    expect(JSON.parse(await invoke(['status'])).devices).toMatchObject([{ id: retained.deviceId }])
    expect(await session(retained.token)).toMatchObject({ authenticated: true })
    expect(await service.stop('SIGTERM')).toBe(0)
    expect(existsSync(state)).toBe(false)
    expect(existsSync(state + '.lock')).toBe(false)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    await service?.stop('SIGTERM')
    sandbox.cleanup()
  }
}, 45000)

test('standalone treats leading dashes in pairing and device IDs as data, not command options', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'standalone-ids', seedProviders: false,
    source: createOfflineTestEnvironment({}), sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
  })
  const directory = getEchoFlowInternalDir(sandbox.home)
  const pending = '-' + 'a'.repeat(42)
  const device = '--' + 'b'.repeat(41)
  const token = 'z'.repeat(43)
  const writes: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.headers.get('Authorization') !== 'Bearer ' + token) return new Response(null, { status: 403 })
      if (request.method !== 'GET') writes.push([new URL(request.url).pathname, await request.json()])
      return Response.json({ devices: [{ id: device, grants: ['login'] }] })
    },
  })
  const invoke = async (entry: string[], ...args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', ...entry, ...args], {
      cwd: sandbox.home, env: sandbox.env, stdout: 'ignore', stderr: 'pipe', timeout: 9000,
    })
    const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(errors).not.toContain(token)
    return { code, errors }
  }
  try {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'standalone.run'), [process.pid, '127.0.0.1', server.port, token].join('\n'))
    const data = ['--data-dir', sandbox.home]
    const approved = await invoke(direct, 'approve', pending, ...data)
    expect(approved.code, approved.errors).toBe(0)
    const granted = await invoke(cli, ...data, 'grant-login', device)
    expect(granted.code, granted.errors).toBe(0)
    expect((await invoke(direct, 'revoke', ...data, '--', device)).code).toBe(0)
    expect((await invoke(direct, 'approve', '--unknown', ...data)).code).toBe(1)
    expect((await invoke(direct, pending, 'approve', ...data)).code).toBe(1)
    expect((await invoke(direct, 'approve', '--data-dir', pending, 'other', ...data)).code).toBe(1)
    expect((await invoke(direct, 'approve', pending, '--unknown', ...data)).code).toBe(1)
    expect((await invoke(direct, 'approve', pending, device, ...data)).code).toBe(1)
    expect(writes).toEqual([
      ['/api/public-access/approve', { id: pending }],
      ['/api/remote-host/grants', { deviceId: device, grant: 'login', enabled: true }],
      ['/api/public-access/revoke', { id: device }],
    ])
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    await server.stop(true)
    sandbox.cleanup()
  }
}, 20000)

test('local permission commands request only the selected grant and print no private server fields', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'standalone-grants-output', seedProviders: false,
    source: createOfflineTestEnvironment({}), sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
  })
  const profile = join(sandbox.home, 'isolated-server')
  const credential = 'z'.repeat(43)
  const updates: unknown[] = []
  const grants = new Set(['im'])
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.headers.get('authorization') !== 'Bearer ' + credential) return new Response(null, { status: 403 })
      if (path === '/api/public-access/status') return Response.json({ devices: [{ id: 'phone' }] })
      if (path !== '/api/remote-host/grants') return new Response(null, { status: 404 })
      if (request.method === 'PUT') {
        const change = await request.json() as { grant: string; enabled: boolean }
        updates.push(change)
        if (change.enabled) grants.add(change.grant)
        else grants.delete(change.grant)
      }
      return Response.json({ devices: [{ id: 'phone', grants: [...grants], token: credential }], private: credential })
    },
  })
  let output = ''
  let diagnostics = ''
  const stdout = spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output += String(chunk)
    return true
  })
  const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => {
    diagnostics += String(chunk)
    return true
  })
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('Unexpected command exit') })
  try {
    const directory = getEchoFlowInternalDir(profile)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'standalone.run'), [process.pid, '127.0.0.1', server.port, credential].join('\n'))
    const data = ['--data-dir', profile]
    await runStandalone(['grant-extensions', 'phone', ...data])
    await runStandalone(['revoke-im', 'phone', ...data])
    await runStandalone(['grants', ...data])
    expect(updates).toEqual([
      { deviceId: 'phone', grant: 'extensions', enabled: true },
      { deviceId: 'phone', grant: 'im', enabled: false },
    ])
    expect(JSON.parse(output)).toEqual({ devices: [{ id: 'phone', grants: ['extensions'] }] })
    expect(diagnostics).not.toContain(credential)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    exit.mockRestore()
    stderr.mockRestore()
    stdout.mockRestore()
    await server.stop(true)
    sandbox.cleanup()
  }
})

test('a lost permission acknowledgement is not replayed and the operator can check the result', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'standalone-grants', seedProviders: false,
    source: createOfflineTestEnvironment({}), sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
  })
  const directory = getEchoFlowInternalDir(sandbox.home)
  const fixture = 'x'.repeat(43)
  let writes = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === '/api/public-access/status') {
        return Response.json({ devices: [{ id: 'phone' }] })
      }
      if (request.method === 'PUT') {
        writes++
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      return Response.json({ devices: [{ id: 'phone', grants: ['login'] }] })
    },
  })
  const invoke = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', ...direct, ...args, '--data-dir', sandbox.home], {
      cwd: sandbox.home, env: sandbox.env, stdout: 'pipe', stderr: 'pipe', timeout: 9000,
    })
    return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  }
  try {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'standalone.run'), [process.pid, '127.0.0.1', server.port, fixture].join('\n'))
    const [code, output, errors] = await invoke('grant-login', 'phone')
    expect(code).toBe(1)
    expect(output).toBe('')
    expect(errors).toContain('standalone grants')
    expect(errors).not.toContain(fixture)
    const [checked, state] = await invoke('grants')
    expect(checked).toBe(0)
    expect(JSON.parse(state)).toEqual({ devices: [{ id: 'phone', grants: ['login'] }] })
    expect(writes).toBe(1)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    await server.stop(true)
    sandbox.cleanup()
  }
}, 15000)
