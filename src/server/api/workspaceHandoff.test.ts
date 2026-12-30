import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ApiClient } from '../../../mobile/src/core/client.js'
import { createWorkspaceBridge } from '../../../mobile/src/core/workspaceBridge.js'
import { Drafts } from '../../../mobile/src/state/storage.js'
import { createQualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import type { WorkspaceEvent } from '../../shared/phoneWorkspace.js'
import { handoffRoute, isHandoffTicket, type HandoffTarget } from '../../shared/workspaceHandoff.js'
import { startServer, stopServerRuntimeForShutdown } from '../serverRuntime.js'
import * as launcher from '../services/desktopCliLauncherService.js'
import { H5AccessService } from '../services/h5AccessService.js'
import { ProviderService } from '../services/providerService.js'

async function sendReviewFromWorkspace(origin: string, gateway: string, credential: string, sessionId: string) {
  const client = new ApiClient({ id: 'fixture', name: 'Desktop', auth: 'remote', url: origin }, credential, {
    fetch: async (url, options) => {
      const address = new URL(url)
      if (address.origin !== origin) throw new Error('Unexpected destination')
      // The test gateway stands in for the public tunnel and forwards the native headers.
      const response = await fetch(gateway + address.pathname + address.search, options)
      return new Response(response.body, { status: response.status, headers: response.headers })
    },
  })
  type Reply = Extract<WorkspaceEvent, { type: 'response' }>
  let reply = Promise.withResolvers<Reply>()
  const bridge = createWorkspaceBridge({
    client, credential, drafts: new Drafts(), canHandoff: () => true,
    post(event) { if (event.type === 'response') reply.resolve(event) },
    socketFactory: () => ({
      readyState: 1, onopen: null, onclose: null, onmessage: null, onerror: null,
      send() { throw new Error('Unexpected chat command') },
      close() { this.readyState = 3 },
    }),
    startup() {}, setBackEnabled() {}, navigate() {}, openExternal() {}, openFiles() {}, openFile() {},
  })
  const receive = (message: unknown) => bridge.receive(JSON.stringify(message))
  try {
    receive({ type: 'hello' })
    receive({ type: 'ready' })
    receive({ type: 'connect', id: 1, sessionId })
    receive({ type: 'request', id: 2, method: 'POST', path: handoffRoute + '/prepare', body: { sessionId, review: true } })
    const { body: ticket } = await reply.promise
    if (!isHandoffTicket(ticket) || !ticket.snapshot) throw new Error('Review preparation failed')
    reply = Promise.withResolvers<Reply>()
    const key = { id: ticket.id, hostId: ticket.hostId }
    const target = { kind: 'review', snapshot: ticket.snapshot }
    receive({ type: 'request', id: 3, method: 'POST', path: handoffRoute, body: { ...key, sessionId, target } })
    expect(await reply.promise).toEqual({ type: 'response', id: 3, status: 200, body: { sent: true } })
    return { key, target }
  } finally { bridge.dispose() }
}

test('paired phone → loopback host → explicit desktop open uses the real listeners, transcript, files and Git revision', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'handoff', seedProviders: false,
    source: { PATH: process.env.PATH, NODE_ENV: 'test' },
    envOverrides: { ECHOFLOW_LOCAL_ACCESS_TOKEN: 'fixture-desktop', ECHOFLOW_SKIP_DOTENV: '1' },
  })
  const previousPort = ProviderService.getServerPort()
  const saved = { ...process.env }
  const install = spyOn(launcher, 'ensureDesktopCliLauncherInstalled').mockResolvedValue({
    supported: false, command: 'fixture', installed: false, launcherPath: '', binDir: '',
    pathConfigured: false, pathInCurrentShell: false, availableInNewTerminals: false,
    needsTerminalRestart: false, configTarget: null, lastError: null,
  })
  let server: ReturnType<typeof startServer> | undefined
  try {
    Object.assign(process.env, sandbox.env, { CLAUDE_APP_ROOT: sandbox.home })
    const sessionId = crypto.randomUUID()
    const messageId = crypto.randomUUID()
    const cwd = join(sandbox.home, 'work')
    const project = join(sandbox.configDir, 'projects', 'fixture')
    const transcriptPath = join(project, sessionId + '.jsonl')
    await mkdir(project, { recursive: true })
    await mkdir(cwd)
    execFileSync('git', ['init', '-b', 'fixture'], { cwd, stdio: 'ignore' })
    await writeFile(join(cwd, 'notes.txt'), 'one\ntwo\n')
    const transcript = JSON.stringify({
      sessionId, uuid: messageId, cwd, type: 'user', parentUuid: null, timestamp: '2026-12-30T01:00:00Z',
      message: { role: 'user', content: 'private prompt' },
    }) + '\n'
    await writeFile(transcriptPath, transcript)
    server = startServer(0, '127.0.0.1')
    const base = 'http://127.0.0.1:' + server.port
    const origin = 'https://paired.example'
    const request = (address: string, path: string, headers: Record<string, string>, input?: unknown) => fetch(address + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
    })
    const desktop = (path: string, input?: unknown) => request(base, path, { Authorization: 'Bearer fixture-desktop' }, input)
    const control = (name: string, input: unknown = {}) => desktop('/api/public-access/' + name, input)
    const { port } = await (await control('enable', { publicUrl: origin })).json() as { port: number }
    const gateway = 'http://127.0.0.1:' + port
    async function pair() {
      const { secret } = await (await control('pairing')).json() as { secret: string }
      const pending = await (await request(gateway, '/api/public-access/pair', { Origin: origin },
        { secret, clientType: 'native', name: 'Fixture' })).json() as { id: string; claimSecret: string }
      await control('approve', { id: pending.id })
      const claim = await request(gateway, '/api/public-access/claim', { Origin: origin }, pending)
      const { token } = await claim.json() as { token: string }
      return {
        token,
        deviceId: pending.id,
        send: (path: string, input?: unknown) => request(gateway, path, { Origin: origin, Authorization: 'Bearer ' + token }, input),
      }
    }
    const phone = await pair()
    const other = await pair()
    const inbox = handoffRoute + '/inbox'
    const prepare = handoffRoute + '/prepare'
    const open = handoffRoute + '/open'
    const intent = { sessionId, review: false }
    expect((await request(base, inbox, { 'X-Device-Id': phone.deviceId })).status).toBe(403)
    expect((await desktop(prepare, intent)).status).toBe(403)
    expect((await phone.send(inbox)).status).toBe(403)
    expect((await phone.send(open, {})).status).toBe(403)
    expect((await phone.send(prepare + '?host=other', intent)).status).toBe(403)
    expect((await phone.send(prepare, { ...intent, deviceId: other.deviceId })).status).toBe(400)
    expect((await phone.send(prepare, { ...intent, text: 'x'.repeat(9000) })).status).toBe(400)
    expect((await phone.send(prepare, { ...intent, sessionId: crypto.randomUUID() })).status).toBe(409)

    async function send(target: HandoffTarget['kind'], transport = phone.send) {
      const prepared = await transport(prepare, { sessionId, review: target === 'review' })
      expect(prepared.status).toBe(200)
      const ticket = await prepared.json()
      if (!isHandoffTicket(ticket)) throw new Error('Missing handoff ticket')
      const key = { id: ticket.id, hostId: ticket.hostId }
      const input = {
        ...key, sessionId, target: target === 'message' ? { kind: target, messageId }
          : target === 'file' ? { kind: target, path: 'notes.txt', line: 2 }
          : target === 'review' ? { kind: target, snapshot: ticket.snapshot } : { kind: target },
      }
      expect((await other.send(handoffRoute, input)).status).toBe(409)
      expect((await transport(handoffRoute, { ...input, command: 'run' })).status).toBe(400)
      expect(await (await transport(handoffRoute, input)).json()).toEqual({ sent: true })
      expect((await transport(handoffRoute, input)).status).toBe(409)
      const pending = { ...input, expiresAt: ticket.expiresAt }
      const result = await desktop(inbox)
      expect(result.headers.get('cache-control')).toBe('no-store')
      expect(await result.json()).toEqual({ pending })
      return { key, pending }
    }

    for (const kind of ['session', 'message', 'file', 'review'] as const) {
      const { key, pending } = await send(kind)
      expect(await (await desktop(open, key)).json()).toEqual(pending)
      expect((await desktop(open, key)).status).toBe(409)
    }
    const review = await sendReviewFromWorkspace(origin, gateway, phone.token, sessionId)
    expect(await (await desktop(inbox)).json()).toMatchObject({ pending: { sessionId, target: review.target } })
    expect(await (await desktop(open, review.key)).json()).toMatchObject({ target: review.target })
    const status = await desktop('/api/sessions/' + sessionId + '/review?source=uncommitted')
    expect(await status.json()).toMatchObject({ state: 'ok', viewRevision: review.target.snapshot })
    const changed = await send('review')
    await writeFile(join(cwd, 'notes.txt'), 'changed\n')
    expect((await desktop(open, changed.key)).status).toBe(409)
    const revoked = await send('message')
    await control('revoke', { id: phone.deviceId })
    expect((await desktop(open, revoked.key)).status).toBe(409)
    expect((await phone.send(prepare, intent)).status).toBe(401)

    const h5 = new H5AccessService()
    const { token } = await h5.enable()
    await h5.updateSettings({ allowedOrigins: [origin] })
    const lan = (path: string, input?: unknown) => request(base, path, { Origin: origin, Authorization: 'Bearer ' + token }, input)
    const paired = await send('session', lan)
    expect((await lan(inbox)).status).toBe(403)
    await h5.regenerateToken()
    expect((await desktop(open, paired.key)).status).toBe(409)
    expect(await (await desktop(inbox)).json()).toEqual({ pending: null })
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcript)
  } finally {
    install.mockRestore()
    await server?.stop(true)
    await stopServerRuntimeForShutdown({ waitForCli: false })
    ProviderService.setServerPort(previousPort)
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    const changes = sandbox.detectUserStateMutations()
    sandbox.cleanup()
    expect(changes).toEqual([])
  }
}, 20_000)
