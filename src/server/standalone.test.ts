import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { readRemotePairLink } from '../../desktop/src/lib/desktopHost/remoteHosts.js'
import { createOfflineTestEnvironment } from '../../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../../scripts/quality-gate/sandbox.js'
import { getEchoFlowInternalDir } from '../utils/echoFlowConfigRoot.js'

const origin = 'https://standalone.example.test'
const direct = [join(import.meta.dir, 'standalone.ts')]
const cli = [join(import.meta.dir, '../../bin/agentmates'), 'standalone']

function temporaryPort() {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = String(server.port)
  void server.stop(true)
  return port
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
  const port = temporaryPort()
  const gateway = temporaryPort()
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
        if (line.startsWith(origin)) {
          clearTimeout(timer)
          const parsed = readRemotePairLink(line)
          expect(parsed?.baseUrl).toBe(origin)
          expect(errors).not.toContain(parsed!.secret)
          return parsed!.secret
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
    const occupied = Bun.serve({ hostname: '127.0.0.1', port: Number(gateway), fetch: () => new Response() })
    try {
      expect(await invoke(start, 1)).toContain('gateway port')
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
    const headers = { Authorization: 'Bearer ' + device.token }
    expect((await fetch(base + '/api/remote-host', { headers })).status).toBe(426)
    const hostHeaders = { ...headers, Origin: origin, 'Content-Type': 'application/json', 'X-EchoFlow-Protocol': '1' }
    const remote = base + '/api/remote-host'
    const hello = await (await fetch(remote, { headers: hostHeaders })).json()
    expect(hello.capabilities.im).toBe(false)
    const im = (action = '', input = {}) => fetch(remote + '/im' + action, {
      headers: { ...hostHeaders, 'X-EchoFlow-Host': hello.hostId },
      method: action ? 'POST' : 'GET',
      body: action ? JSON.stringify(input) : undefined,
    })
    const select = () => im('/select', { platforms: ['wechat'] })
    expect((await im()).status).toBe(403)
    expect((await select()).status).toBe(403)
    await invoke(['grant-im', device.deviceId])
    expect(await (await fetch(remote, { headers: hostHeaders })).json()).toMatchObject({
      capabilities: { im: true, imControl: true, imSelection: true },
    })
    expect((await select()).status).toBe(400)
    expect(await (await im()).json()).toEqual({ running: [], configured: [], states: {}, busy: false })
    for (const action of ['/restart', '/stop', '/start']) {
      const result = await im(action)
      expect(result.status, action + await result.text()).toBe(200)
    }
    await invoke(['revoke-im', device.deviceId])
    expect((await im('/restart')).status).toBe(403)
    expect((await select()).status).toBe(403)
    const audit = service.diagnostics().split('\n').filter(line => line.startsWith('{"event":"remote-im"')).map(line => JSON.parse(line))
    expect(audit).toEqual(['select', 'status', 'restart', 'stop', 'start'].map(action => ({
      event: 'remote-im', deviceId: device.deviceId, action, confirmed: action !== 'select',
    })))
    expect(service.diagnostics()).not.toContain(device.token)
    expect(await session(device.token)).toMatchObject({ authenticated: true })
    await invoke(['grant-im', device.deviceId])
    expect((await im()).status).toBe(200)
    expect(await service.stop('SIGINT')).toBe(0)
    expect(await invoke(['status'], 1)).toContain('No active')
    service = launch(direct)
    await service.link()
    expect(readFileSync(state, 'utf8').split('\n').at(-1)).not.toBe(originalCredential)
    expect(await session(device.token)).toMatchObject({ authenticated: true })
    expect((await im()).status).toBe(403)
    expect((await select()).status).toBe(403)
    const rotated = readRemotePairLink(await invoke(['rotate', device.deviceId]))!
    expect(await session(device.token)).toEqual({ authenticated: false })
    const second = await approve(rotated.secret)
    await invoke(['revoke', second.deviceId])
    expect(await session(second.token)).toEqual({ authenticated: false })
    await service.stop('SIGKILL')
    expect(await invoke(['status'], 1)).toContain('No active')
    service = launch(direct)
    await service.link()
    expect(await session(second.token)).toEqual({ authenticated: false })
    expect(await service.stop('SIGTERM')).toBe(0)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    await service?.stop('SIGTERM')
    sandbox.cleanup()
  }
}, 45000)
