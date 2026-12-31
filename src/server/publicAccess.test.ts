import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createDecipheriv, createHash } from 'node:crypto'
import { handleMobilePushApi } from './api/mobilePush.js'
import { MobilePushService } from './services/mobilePushService.js'
import { addressNotice, recoverHostAddress } from '../../mobile/src/state/hostAddressRecovery'
import { HostRepository } from '../../mobile/src/state/storage'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionConnection } from './ws/handler.js'
import { createResumableSocketHandler } from './ws/resumableStreams.js'
import type { ApiRequestContext } from './remoteBrowserPolicy.js'
import { REMOTE_HOST_HEADER, REMOTE_PROTOCOL_HEADER } from './services/remoteHostProtocol.js'
import { PublicAccessServer, isPublicBusinessPathAllowed, migratePublicAccessStore } from './publicAccess.js'
import { BrowserSessions } from './services/browserSessions.js'
import { handleBrowserAccess } from './api/sessionWorkspaceBrowser.js'
import { handleVoiceApi } from './api/voice.js'
import { fakeProviderRecord, fakeTargets } from './services/voice/__tests__/fakeCorrection.js'
import { FakeProvider, makeWav, memoryPreferencesStore } from './services/voice/__tests__/fakeProvider.js'
import { VoiceServiceError } from './services/voice/errors.js'
import { VoiceProviderRegistry } from './services/voice/registry.js'
import { VOICE_LIMITS, type SpeechProvider } from './services/voice/types.js'
import { VoiceService } from './services/voice/voiceService.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../shared/brandCompatibility.js'

const BunSocket = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): WebSocket }
const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

function fixture(
  handleApiRequest: (request: Request, url: URL, context?: ApiRequestContext) => Promise<Response> =
    async () => Response.json({ ok: true, env: { API_KEY: 'fake-provider-secret' }, language: 'en' }),
  origin = 'https://fixture.trycloudflare.com',
  connectivity: Pick<ConstructorParameters<typeof PublicAccessServer>[0], 'resolveProxy' | 'verifyGateway' | 'mobilePush' | 'browserSessions'> = {},
  sockets: Partial<Pick<ConstructorParameters<typeof PublicAccessServer>[0], 'websocket' | 'terminateDeviceStreams'>> = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'remote-access-test-'))
  const oldToken = readLegacyProductEnv('LOCAL_ACCESS_TOKEN')
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-process-credential'
  let clock = 1000
  const messages: unknown[] = []
  const storePath = path.join(dir, 'devices.json')
  const service = new PublicAccessServer({
    ...connectivity,
    storePath, now: () => clock, serverPort: () => 3456,
    handleApiRequest,
    handleStatic: async () => new Response('<html>fixture</html>'),
    websocket: sockets.websocket ?? { message: (_ws, payload) => { messages.push(payload) } },
    terminateDeviceStreams: sockets.terminateDeviceStreams,
  })
  service.enable(origin)
  const base = `http://127.0.0.1:${service.status().port}`
  cleanups.push(() => {
    service.disable()
    if (oldToken === undefined) deleteEnvWithLegacy(process.env, 'LOCAL_ACCESS_TOKEN')
    else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = oldToken
    rmSync(dir, { recursive: true, force: true })
  })
  const control = async (route: string, body: unknown = {}, method = 'POST', authorized = true) => service.control(new Request(`http://localhost/api/public-access/${route}`, {
    method, headers: authorized ? { Authorization: 'Bearer fixture-process-credential' } : {}, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }))
  const remote = (route: string, body?: unknown, cookie?: string, requestOrigin = origin) => fetch(`${base}${route}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Origin: requestOrigin, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual',
  })
  const pair = async () => {
    const code = await (await control('pairing')).json() as { secret: string }
    const pending = await (await remote('/api/public-access/pair', { secret: code.secret, name: 'Fixture phone' })).json() as { id: string, claimSecret: string }
    await control('approve', { id: pending.id })
    const response = await remote('/api/public-access/claim', pending)
    return { cookie: response.headers.get('set-cookie')!.split(';')[0]!, response, pending, code }
  }
  const pairNative = async () => {
    const code = await (await control('pairing')).json() as { secret: string }
    const pending = await (await remote('/api/public-access/pair', { secret: code.secret, name: 'Fixture native phone', clientType: 'native' })).json() as { id: string, claimSecret: string }
    await control('approve', { id: pending.id })
    const response = await remote('/api/public-access/claim', pending)
    const claim = await response.json() as { status: string, token: string, tokenType: string, deviceId: string, expiresAt: number }
    return { claim, response, pending, code }
  }
  const native = (route: string, token: string, init: RequestInit = {}) => fetch(`${base}${route}`, {
    ...init, headers: { Origin: origin, Authorization: `Bearer ${token}`, ...init.headers }, redirect: 'manual',
  })
  return { service, storePath, base, control, remote, pair, pairNative, native, messages, advance: (ms: number) => { clock += ms } }
}

function placeholderRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paired-placeholder-'))
  const oldConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  cleanups.push(() => {
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

test('paired session creation and a concurrent recovery both stop on device revocation', async () => {
  const { handleApiRequest } = await import('./router.js')
  const { DesktopUiPreferencesService } = await import('./services/desktopUiPreferencesService.js')
  const { isWithinRegisteredFilesystemRoot } = await import('./services/filesystemAccessRoots.js')
  const workDir = placeholderRoot()
  const body = JSON.stringify({ workDir, requestId: crypto.randomUUID() })
  const recovering = Promise.withResolvers<void>()
  const requests: ApiRequestContext[] = []
  const host = fixture((request, url, context) => {
    requests.push(context!)
    if (url.pathname === '/api/sessions/recover-create') recovering.resolve()
    return handleApiRequest(request, url, context)
  })
  const { claim } = await host.pairNative()
  const post = (path: string) => host.native(path, claim.token, { method: 'POST', body })
  const preferences = new DesktopUiPreferencesService()
  const read = preferences.getProjectDirectories.bind(preferences)
  let recovery: Promise<Response> | undefined
  // The first POST owns the request key but has not written a transcript.
  const preparing = spyOn(DesktopUiPreferencesService.prototype, 'getProjectDirectories').mockImplementationOnce(async directory => {
    const result = await read(directory)
    recovery = post('/api/sessions/recover-create')
    await Promise.race([recovering.promise, recovery])
    await host.control('revoke', { id: claim.deviceId })
    return result
  })
  try {
    const created = await post('/api/sessions')
    const recovered = await recovery
    expect([created.status, recovered?.status]).toEqual([401, 401])
    expect(requests).toHaveLength(2)
    expect(requests[0]?.deviceSignal?.aborted).toBe(true)
    expect(requests[1]?.deviceSignal).toBe(requests[0]?.deviceSignal)
    expect(isWithinRegisteredFilesystemRoot(workDir)).toBe(false)
    expect(existsSync(path.join(workDir, 'projects'))).toBe(false)
  } finally {
    preparing.mockRestore()
  }
}, 20_000)

test('paired session creation without a key stops before registering a root if the device expires during preparation', async () => {
  const { handleApiRequest } = await import('./router.js')
  const { DesktopUiPreferencesService } = await import('./services/desktopUiPreferencesService.js')
  const { isWithinRegisteredFilesystemRoot } = await import('./services/filesystemAccessRoots.js')
  const workDir = placeholderRoot()
  const host = fixture(handleApiRequest)
  const { cookie } = await host.pair()
  const preferences = new DesktopUiPreferencesService()
  const read = preferences.getProjectDirectories.bind(preferences)
  const preparing = spyOn(DesktopUiPreferencesService.prototype, 'getProjectDirectories').mockImplementationOnce(async directory => {
    const result = await read(directory)
    host.advance(31 * 24 * 60 * 60_000)
    return result
  })
  try {
    const response = await host.remote('/api/sessions', { workDir }, cookie)
    expect(response.status).toBe(401)
    expect(isWithinRegisteredFilesystemRoot(workDir)).toBe(false)
    expect(existsSync(path.join(workDir, 'projects'))).toBe(false)
  } finally {
    preparing.mockRestore()
  }
}, 20_000)

test('paired session creation recovery rechecks expiry under the placeholder lock before pruning', async () => {
  const { handleApiRequest } = await import('./router.js')
  const { sessionService } = await import('./services/sessionService.js')
  const input = { workDir: placeholderRoot(), requestId: crypto.randomUUID() }
  const host = fixture(handleApiRequest)
  const { cookie } = await host.pair()
  const route = '/api/sessions/recover-create'
  const created = await host.remote('/api/sessions', input, cookie)
  expect(created.status).toBe(201)
  const result = await created.json() as { sessionId: string }
  const archive = sessionService.isSessionArchived.bind(sessionService)
  const expiring = spyOn(sessionService, 'isSessionArchived').mockImplementationOnce((id, legacy) => {
    host.advance(31 * 24 * 60 * 60_000)
    return archive(id, legacy)
  })
  try {
    const recovery = await host.remote(route, input, cookie)
    expect(expiring).toHaveBeenCalledWith(result.sessionId, false)
    expect(recovery.status).toBe(401)
    expect(await recovery.json()).toMatchObject({ error: 'UNAUTHORIZED' })
    expect(await sessionService.findSessionFile(result.sessionId)).not.toBeNull()
  } finally {
    expiring.mockRestore()
  }
}, 20_000)

test.each(['unkeyed', 'keyed', 'recovery'] as const)(
  'paired session creation withholds the %s response if revoked after commit', async mode => {
    const { handleApiRequest } = await import('./router.js')
    const { sessionService } = await import('./services/sessionService.js')
    const input = { workDir: placeholderRoot(), ...(mode !== 'unkeyed' && { requestId: crypto.randomUUID() }) }
    const route = mode === 'recovery' ? '/api/sessions/recover-create' : '/api/sessions'
    let committed: string | undefined
    const host = fixture(async (request, url, context) => {
      const response = await handleApiRequest(request, url, context)
      if (url.pathname === route && response.ok) {
        committed = (await response.clone().json() as { sessionId: string }).sessionId
        await host.control('revoke', { id: context!.remoteDeviceId })
      }
      return response
    })
    const { cookie } = await host.pair()
    if (mode === 'recovery') expect((await host.remote('/api/sessions', input, cookie)).status).toBe(201)
    const response = await host.remote(route, input, cookie)
    expect(committed).toBeString()
    expect(response.status).toBe(401)
    expect(await response.json()).not.toHaveProperty('sessionId')
    expect(await sessionService.findSessionFile(committed!)).not.toBeNull()
  }, 20_000,
)

test('paired session creation receipts belong to one device and give no other remote grants', async () => {
  const { handleApiRequest } = await import('./router.js')
  const contexts: ApiRequestContext[] = []
  const host = fixture((request, url, context) => {
    contexts.push(context!)
    return handleApiRequest(request, url, context)
  })
  const owner = (await host.pairNative()).claim
  const other = (await host.pairNative()).claim
  const input = { workDir: placeholderRoot(), requestId: crypto.randomUUID() }
  const post = { method: 'POST', body: JSON.stringify(input) }
  const recover = '/api/sessions/recover-create'
  expect((await host.remote('/api/sessions', input)).status).toBe(401)
  expect((await host.remote(recover, input)).status).toBe(401)
  expect((await host.native(recover, owner.token)).status).toBe(403)
  expect((await host.native(recover + '/extra', owner.token, post)).status).toBe(403)
  expect((await host.native('/api/workflows/save', owner.token, post)).status).toBe(403)
  expect(contexts).toHaveLength(0)
  const created = await host.native('/api/sessions', owner.token, post)
  expect(created.status).toBe(201)
  const receipt = await created.json()
  expect((await host.native(recover, other.token, post)).status).toBe(409)
  await host.control('revoke', { id: other.deviceId })
  const recovered = await host.native(recover, owner.token, post)
  expect(recovered.status).toBe(200)
  expect(await recovered.json()).toEqual(receipt)
  expect(contexts[1]?.deviceSignal?.aborted).toBe(true)
  expect(contexts[0]?.deviceSignal?.aborted).toBe(false)
  expect(contexts[2]?.deviceSignal).toBe(contexts[0]?.deviceSignal)
  expect(contexts[2]?.remoteHostAccess).toBeUndefined()
  expect(contexts[2]?.browserAccess).toBeUndefined()
  expect(contexts[2]?.localRuntime).toBeUndefined()
  expect(contexts[2]?.localTrustedRequest).toBeUndefined()

  // Restarting the tunnel replaces the in-flight signal but keeps pairing.
  const port = host.service.status().port!
  host.service.disable()
  expect((await host.control('enable', { port, publicUrl: 'https://fixture.trycloudflare.com' })).status).toBe(200)
  const resumed = await host.native(recover, owner.token, post)
  expect(resumed.status).toBe(200)
  expect(await resumed.json()).toEqual(receipt)
  expect(contexts[0]?.deviceSignal?.aborted).toBe(true)
  expect(contexts[3]?.deviceSignal?.aborted).toBe(false)
  const withExpertise = { ...post, body: JSON.stringify({ ...input, expertise: { version: 1, ids: ['writing'] } }) }
  expect((await host.native(recover, owner.token, withExpertise)).status).toBe(403)
  expect((await host.native('/api/sessions', owner.token, withExpertise)).status).toBe(403)
  expect(await (await host.native(recover, owner.token, post)).json()).toEqual(receipt)
}, 20_000)

test.each(['paired', 'revoked', 'expired'] as const)('checks a %s device again before discarding a project placeholder', async state => {
  const { handleApiRequest } = await import('./router.js')
  const { sessionService } = await import('./services/sessionService.js')
  const { conversationService } = await import('./services/conversationService.js')
  const root = placeholderRoot()
  const { sessionId } = await sessionService.createSession(root)
  cleanups.push(() => conversationService.unmarkSessionDeleted(sessionId))
  const host = fixture(async (request, url, context) => {
    if (state === 'revoked') await host.control('revoke', { id: context!.remoteDeviceId })
    if (state === 'expired') host.advance(31 * 24 * 60 * 60_000)
    return handleApiRequest(request, url, context)
  })
  const route = `/api/sessions/${sessionId}/discard-placeholder`
  const response = state === 'revoked'
    ? await host.remote(route, {}, (await host.pair()).cookie)
    : await host.native(route, (await host.pairNative()).claim.token, { method: 'POST' })
  expect(response.status).toBe(state === 'paired' ? 200 : 401)
  expect(Boolean(await sessionService.findSessionFile(sessionId))).toBe(state !== 'paired')
}, 20_000)

for (const state of ['revoked', 'expired'] as const) {
  test.each(['branch', 'side-chats', 'rewind'] as const)(
    'paired session %s stops when the device is ' + state + ' during the parent read', async action => {
      const { handleApiRequest } = await import('./router.js')
      const { sessionService } = await import('./services/sessionService.js')
      const { closeSideChat, getSideChat, SIDE_CHAT_PREFIX } = await import('./services/sideChatRegistry.js')
      const root = mkdtempSync(path.join(os.tmpdir(), 'paired-session-'))
      const previous = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = root
      cleanups.push(() => {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = previous
        rmSync(root, { recursive: true, force: true })
      })
      const sessionId = crypto.randomUUID()
      const uuid = crypto.randomUUID()
      const sideChatId = crypto.randomUUID()
      const project = path.join(root, 'projects', 'fixture')
      mkdirSync(project, { recursive: true })
      const file = path.join(project, sessionId + '.jsonl')
      const transcript = JSON.stringify({
        sessionId, uuid, cwd: root, type: 'user', parentUuid: null, timestamp: '2026-10-01T08:00:00Z',
        message: { role: 'user', content: 'Keep this prompt' },
      }) + '\n'
      writeFileSync(file, transcript)
      const route = '/api/sessions/' + sessionId + '/' + action
      const body = action === 'branch' ? { targetMessageId: uuid }
        : action === 'side-chats' ? { sideChatId } : { targetUserMessageId: uuid, mode: 'conversation' }
      let access: ApiRequestContext | undefined
      const host = fixture((request, url, context) => {
        access = context
        return handleApiRequest(request, url, context)
      })
      const read = sessionService.getSessionLaunchInfo.bind(sessionService)
      const parent = spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async id => {
        const info = await read(id)
        if (state === 'revoked') await host.control('revoke', { id: access?.remoteDeviceId })
        else host.advance(31 * 24 * 60 * 60_000)
        return info
      })
      try {
        const response = state === 'revoked'
          ? await host.remote(route, body, (await host.pair()).cookie)
          : await host.native(route, (await host.pairNative()).claim.token, { method: 'POST', body: JSON.stringify(body) })
        const result = await response.json()
        expect(parent).toHaveBeenCalledWith(sessionId)
        expect(response.status).toBe(401)
        expect(result).toMatchObject({ error: 'UNAUTHORIZED' })
        if (state === 'revoked') expect(access?.deviceSignal?.aborted).toBe(true)
        expect(readFileSync(file, 'utf8')).toBe(transcript)
        expect(readdirSync(project)).toEqual([path.basename(file)])
        expect(getSideChat(SIDE_CHAT_PREFIX + sideChatId)).toBeUndefined()
      } finally {
        parent.mockRestore()
        const side = getSideChat(SIDE_CHAT_PREFIX + sideChatId)
        if (side && !side.closed) await closeSideChat(side)
      }
    }, 20_000,
  )
}

test('failed revocation closes access immediately and keeps the device available for a durable retry', async () => {
  const signals = new Map<string, AbortSignal>()
  const ended: string[] = []
  const host = fixture(async (_request, _url, context) => {
    signals.set(context!.remoteDeviceId!, context!.remoteHostAccess!.signal)
    return Response.json({ ok: true })
  }, undefined, {}, { terminateDeviceStreams: id => ended.push(id) })
  const { claim } = await host.pairNative()
  const other = (await host.pairNative()).claim
  const connect = (token: string) => host.native('/api/remote-host', token)
  for (const device of [claim, other]) expect((await connect(device.token)).ok).toBe(true)
  const revoke = () => host.control('revoke', { id: claim.deviceId })
  const backup = host.storePath + '.backup'
  renameSync(host.storePath, backup)
  mkdirSync(host.storePath)
  try {
    expect((await revoke()).ok).toBe(false)
    expect(signals.get(claim.deviceId)?.aborted).toBe(true)
    expect(ended).toEqual([claim.deviceId])
    expect(host.service.isDeviceActive(claim.deviceId)).toBe(false)
    expect(host.service.isDevicePaired(claim.deviceId)).toBe(false)
    expect((await connect(claim.token)).status).toBe(401)
    expect(signals.get(other.deviceId)?.aborted).toBe(false)
    expect((await connect(other.token)).ok).toBe(true)
    expect((await revoke()).ok).toBe(false)
    expect(host.service.status().devices).toContainEqual(expect.objectContaining({ id: claim.deviceId, revocationPending: true }))
  } finally {
    rmdirSync(host.storePath)
    renameSync(backup, host.storePath)
  }
  expect(readdirSync(path.dirname(host.storePath))).toEqual(['devices.json'])
  expect((await revoke()).ok).toBe(true)
  expect(host.service.status().devices.map(device => device.id)).toEqual([other.deviceId])
  expect(JSON.parse(readFileSync(host.storePath, 'utf8')).devices).toEqual([expect.objectContaining({ id: other.deviceId })])
})

test('only the gateway limiting a native sync apply before dispatch confirms the matching attempt', async () => {
  let submitted = 0
  const host = fixture(async (_request, url) => {
    if (url.pathname.endsWith('/apply')) {
      submitted++
      return Response.json({ error: 'Too many requests' }, { status: 429 })
    }
    return new Response(null)
  })
  const { token } = (await host.pairNative()).claim
  const attempt = 'ab3d15bd-c52f-409c-83fc-6366845f2056'
  const receipt = 'X-EchoFlow-Sync-Not-Executed'
  const send = (step: string, id = attempt) => host.native('/api/remote-host/sync/' + step, token, {
    method: 'POST', headers: { 'X-EchoFlow-Sync-Attempt': id }, body: '{}',
  })
  const downstream = await send('apply')
  expect(downstream.status).toBe(429)
  expect(downstream.headers.has(receipt)).toBe(false)
  const read = new Request(host.base + '/api/remote-host', { headers: { Authorization: 'Bearer ' + token } })
  for (let count = 1; count < 1200; count++) await host.service.fetch(read, { upgrade: () => false })
  const limited = await send('apply')
  expect(limited.status).toBe(429)
  expect(submitted).toBe(1)
  expect(limited.headers.get(receipt)).toBe(attempt)
  expect((await send('preview')).headers.has(receipt)).toBe(false)
  expect((await send('apply', 'invalid')).headers.has(receipt)).toBe(false)
  host.advance(60_000)
  expect((await send('apply')).headers.has(receipt)).toBe(false)
  expect(submitted).toBe(2)
})

test('only an explicitly granted device can toggle the locally selected browser until revocation', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'browser-grants-'))
  const original = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const sessions = new BrowserSessions(() => {}, { builtin: async () => { throw new Error('Unexpected browser') } })
  try {
    const host = fixture((request, url, context) => handleBrowserAccess(request, url, context?.browserAccess),
      undefined, { browserSessions: sessions })
    const { claim } = await host.pairNative()
    const other = await host.pair()
    const settings = '/api/browser-use'
    const grant = { id: claim.deviceId, enabled: true, revision: 1 }
    const update = (body: object) => host.native(settings, claim.token, { method: 'PUT', body: JSON.stringify(body) })
    expect((await host.native(settings, claim.token)).status).toBe(403)
    expect((await host.control('browser-settings', grant, 'PUT')).status).toBe(409)
    await sessions.configure({ enabled: true, driver: 'builtin', revision: 0, confirmed: true })
    expect((await host.control('browser-settings', grant, 'PUT', false)).status).toBe(403)
    expect((await host.control('browser-settings', grant, 'PUT')).status).toBe(200)
    expect((await host.remote(settings, undefined, other.cookie)).status).toBe(403)
    expect(await (await host.native(settings, claim.token)).json()).toEqual({ driver: 'builtin', enabled: true, revision: 1 })
    expect((await host.native(settings + '?test=1', claim.token)).status).toBe(403)
    expect((await host.native('/api/computer-use/input', claim.token, { method: 'POST' })).status).toBe(403)
    for (const extra of [{ driver: 'system' }, { endpoint: 'ws://127.0.0.1:9222' }, { action: 'connect' }, { local: true }]) {
      expect((await update({ enabled: false, revision: 1, ...extra })).status).toBe(403)
    }
    expect((await update({ enabled: false, revision: 1 })).status).toBe(200)
    expect((await update({ enabled: true, revision: 1, confirmed: true })).status).toBe(409)
    expect((await update({ enabled: true, revision: 2 })).status).toBe(403)
    expect((await update({ enabled: true, revision: 2, confirmed: true })).status).toBe(200)
    expect((await host.control('browser-settings', { ...grant, enabled: false }, 'PUT')).status).toBe(200)
    expect((await update({ enabled: false, revision: 3 })).status).toBe(403)
    await host.control('browser-settings', { ...grant, revision: 3 }, 'PUT')
    await sessions.configure({ enabled: false, driver: 'builtin', revision: 3 })
    expect((await host.native(settings, claim.token)).status).toBe(403)
    await sessions.configure({ enabled: true, driver: 'builtin', revision: 4, confirmed: true })
    const paired = host.service.status().devices.find(device => device.name === 'Fixture phone')!
    expect((await host.control('browser-settings', { ...grant, revision: 5, id: paired.id }, 'PUT')).status).toBe(200)
    expect((await host.remote(settings, undefined, other.cookie)).status).toBe(200)
    expect((await host.control('revoke', { id: paired.id })).status).toBe(200)
    expect((await host.remote(settings, undefined, other.cookie)).status).toBe(401)
    expect((await host.control('browser-settings', { ...grant, revision: 5, id: paired.id }, 'PUT')).status).toBe(403)
  } finally {
    await sessions.close()
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = original
    rmSync(directory, { recursive: true, force: true })
  }
})

test('only a current verified gateway sends device-bound address proofs through the paired notification route', async () => {
  const packets: Record<string, unknown>[] = []
  let verify = async () => true
  const now = Date.now()
  const host = fixture((request, url, context) =>
    handleMobilePushApi(request, url.pathname.split('/').filter(Boolean), context!, push),
    undefined, { verifyGateway: () => verify(), mobilePush: () => push })
  const push = new MobilePushService({
    directory: path.dirname(host.storePath), now: () => now, activities: () => [], summary: async () => null,
    transport: { configured: () => true, send: async delivery => {
      packets.push(delivery.payload.data as Record<string, unknown>)
      return 'sent'
    } },
  })
  host.advance(now)
  push.start(id => host.service.isDeviceActive(id))
  cleanups.push(() => { void push.stop() })
  const { claim } = await host.pairNative()
  const registration = await host.native('/api/sessions/mobile-push', claim.token, {
    method: 'PUT', body: JSON.stringify({
      platform: 'android', provider: 'expo', token: 'ExpoPushToken[fixture]', hostId: 'work',
      preferences: { decisions: true, completed: true, errors: true },
      quietHours: { enabled: false, start: '22:00', end: '08:00' }, timeZone: 'UTC',
    }),
  })
  expect(registration.status).toBe(200)
  const origin = (publicUrl: string) => host.control('origin', { publicUrl }, 'PUT')
  const check = async () => (await host.control('verify')).json()
  verify = async () => false
  await check()
  const pending = Promise.withResolvers<boolean>()
  const started = Promise.withResolvers<void>()
  verify = () => { started.resolve(); return pending.promise }
  const stale = check()
  await started.promise
  await origin('https://new.example.test')
  await origin('https://fixture.trycloudflare.com')
  pending.resolve(true)
  expect(await stale).toEqual({ ok: false })
  expect(packets).toHaveLength(0)
  verify = async () => true
  const addresses = ['https://first.example.test', 'https://second.example.test']
  for (const url of addresses) {
    await origin(url)
    expect(await check()).toEqual({ ok: true })
    await check()
  }
  expect(packets).toHaveLength(2)
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const open = async (proof: string, credential: string) => {
    const key = Buffer.from(sha('EchoFlow/mobile/host_address/v1:' + sha(credential)), 'hex')
    const bytes = Buffer.from(proof, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decipher.setAuthTag(bytes.subarray(-16))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString())
  }
  expect(JSON.stringify(packets)).not.toContain('example.test')
  const first = addressNotice(packets[0]!)!
  const latest = addressNotice(packets[1]!)!
  await expect(open(latest.addressProof, 'native_wrong')).rejects.toThrow()
  const original = await open(first.addressProof, claim.token)
  expect(original).toEqual({ hostId: 'work', url: addresses[0], issuedAt: now })
  const values = new Map<string, string>()
  const storage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value) },
    removeItem: async (key: string) => { values.delete(key) },
  }
  const repository = new HostRepository(storage, storage)
  const saved = { id: 'work', name: 'Work', auth: 'remote' as const, url: 'https://old.example.test' }
  await repository.add(saved, claim.token)
  const recover = (notice: typeof latest) => recoverHostAddress(saved, notice, repository, async (url, init) => {
    expect(url).toBe(addresses[1] + '/api/public-access/session')
    const response = await fetch(host.base + new URL(url).pathname, init)
    return { url, ok: response.ok, status: response.status, redirected: response.redirected, text: () => response.text() }
  }, { open, now: () => now })
  expect((await recover(latest))?.hosts[0]).toMatchObject({ url: addresses[1], addressUpdatedAt: now + 1 })
  expect(await recover(first)).toBeUndefined()
  await host.control('revoke', { id: claim.deviceId })
  await origin('https://third.example.test')
  await check()
  expect(packets).toHaveLength(2)
})

test('remote desktop grants belong to the paired native device and end with its connection', async () => {
  const { handleApiRequest } = await import('./router.js')
  const { createRemoteHostApi } = await import('./api/remoteHost.js')
  const remoteHostApi = createRemoteHostApi({
    identity: () => 'host-a',
    diagnostics: async () => ({ systemBrowser: false, headless: true, chineseFonts: 'missing' }),
    im: async () => ({ running: ['wechat'] }),
  })
  const route = (req: Request, url: URL, context?: ApiRequestContext) =>
    handleApiRequest(req, url, { ...context, remoteHostApi })
  const f = fixture(route)
  f.advance(Date.now())
  const { claim } = await f.pairNative()
  const { cookie } = await f.pair()
  const local = (body?: object) => {
    const url = new URL('http://127.0.0.1/api/remote-host/grants')
    return route(new Request(url, {
      method: body ? 'PUT' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer fixture-process-credential' },
    }), url)
  }
  const headers = { [REMOTE_HOST_HEADER]: 'host-a', [REMOTE_PROTOCOL_HEADER]: '1' }
  const get = (path: string) => f.native('/api/remote-host' + path, claim.token, { headers })
  expect((await f.remote('/api/remote-host', undefined, cookie)).status).toBe(403)
  expect((await get('/grants')).status).toBe(403)
  expect((await get('/sync/export')).status).toBe(403)
  expect((await get('?path=im')).status).toBe(403)
  expect((await get('')).status).toBe(200)
  expect((await get('/im')).status).toBe(403)
  expect((await local({ deviceId: claim.deviceId, grant: 'im', enabled: true })).status).toBe(200)
  expect(await (await get('/im')).json()).toEqual({ running: ['wechat'] })
  const isolated = createRemoteHostApi()
  const url = new URL('http://127.0.0.1/api/remote-host/grants')
  const other = await handleApiRequest(new Request(url, { headers: { Authorization: 'Bearer fixture-process-credential' } }), url, { remoteHostApi: isolated })
  expect(await other.json()).toEqual({ devices: [] })
  await f.control('revoke', { id: claim.deviceId })
  expect(await (await local()).json()).toEqual({ devices: [] })
  expect((await get('/im')).status).toBe(401)
}, 20_000)

describe('device store writes', () => {
  const phone = { id: 'phone', name: 'Fixture', createdAt: 1, expiresAt: 5000, tokenHash: 'a'.repeat(64) }
  const other = { ...phone, id: 'other', tokenHash: 'b'.repeat(64) }
  const saved = { version: 1, devices: [phone, other], extra: true }
  const future = JSON.stringify({ ...saved, version: 8 }, null, 2)

  function storeFixture(original = JSON.stringify(saved), terminateDeviceStreams?: (id: string) => void) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'device-store-'))
    const previous = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-device-store'
    cleanups.push(() => {
      if (previous === undefined) delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
      else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = previous
      rmSync(directory, { recursive: true, force: true })
    })
    const file = path.join(directory, 'devices.json')
    writeFileSync(file, original)
    const service = new PublicAccessServer({
      storePath: file, now: () => 1000, serverPort: () => 3456, terminateDeviceStreams,
      handleApiRequest: async () => new Response(), handleStatic: async () => null, websocket: { message() {} },
    })
    cleanups.push(() => { service.disable() })
    const control = (route: 'status' | 'revoke' | 'pairing' | 'approve', id = phone.id) => service.control(new Request(`http://localhost/api/public-access/${route}`, {
      headers: { Authorization: 'Bearer fixture-device-store' },
      ...(route === 'status' ? {} : { method: 'POST', body: JSON.stringify({ id }) }),
    }))
    return { directory, file, service, control }
  }

  test('keeps device-store bytes intact when an extension contains invalid UTF-8', async () => {
    const f = storeFixture()
    const raw = Buffer.concat([Buffer.from('{"version":1,"devices":[],"extra":"'), Buffer.from([0xff]), Buffer.from('"}')])
    writeFileSync(f.file, raw)
    expect(f.service.isDevicePaired('unknown')).toBe(true)
    expect((await f.control('status')).ok).toBe(false)
    expect(readFileSync(f.file)).toEqual(raw)
  })

  test('a hard-linked device store cannot prove a device is absent or be rewritten', async () => {
    const f = storeFixture()
    const alias = path.join(f.directory, 'linked.json')
    fs.linkSync(f.file, alias)
    expect(f.service.isDevicePaired('unknown')).toBe(true)
    expect((await f.control('status')).status).toBe(400)
    expect(readFileSync(f.file, 'utf8')).toBe(JSON.stringify(saved))
    expect(fs.statSync(f.file).nlink).toBe(2)
  })

  test.each([
    '{"version":8,"version":1,"devices":[]}',
    '{"version":1.0000000000000001,"devices":[]}',
    '{"version":1,"devices":[],"extension":{"id":1,"id":2}}',
  ])('keeps ambiguous device-store JSON untouched on cold status: %s', async raw => {
    const f = storeFixture(raw)
    expect(f.service.isDevicePaired('unknown')).toBe(true)
    expect((await f.control('status')).status).toBe(400)
    expect(readFileSync(f.file, 'utf8')).toBe(raw)
  })

  test('preserves exact extension numbers across initial load and removal of the first device', async () => {
    const left = JSON.stringify(phone).replace('{', '{"externalId":9007199254740992,')
    const right = JSON.stringify(other).replace('{', '{"externalId":9007199254740993,')
    const f = storeFixture(`{"version":1,"devices":[${left},${right}],"ratio":1.0000000000000001}`)
    expect((await f.control('status')).ok).toBe(true)
    expect(readFileSync(f.file, 'utf8')).toContain('9007199254740993')
    expect((await f.control('revoke')).ok).toBe(true)
    const raw = readFileSync(f.file, 'utf8')
    expect(raw).toContain('1.0000000000000001')
    expect(raw).toContain('9007199254740993')
    expect(raw).not.toContain('9007199254740992')
    expect(JSON.parse(raw).devices).toEqual([expect.objectContaining(other)])
  })

  test.each([8, '8', null, false, -1, 0.5])('refuse an unsupported version %j before migration', async version => {
    const raw = JSON.stringify({ version, devices: [], future: true }, null, 2)
    const f = storeFixture(raw)
    expect((await f.control('status')).status).toBe(400)
    expect(readFileSync(f.file, 'utf8')).toBe(raw)
    expect(f.service.isDevicePaired('unknown')).toBe(true)
  })

  test.each(['[]', 'null', '{"version":1,"devices":{}}', '{"schemaVersion":8,"devices":[]}', '{"version":1,"devices":[{"id":"unknown"}]}'])(
    'keep an unreadable device collection intact: %s', async raw => {
      const f = storeFixture(raw)
      expect((await f.control('status')).status).toBe(400)
      expect(readFileSync(f.file, 'utf8')).toBe(raw)
    },
  )

  test.each([future, '{"version":"8"}', '{broken', null])('keep revoked access closed and retryable after replacement: %s', async replacement => {
    const f = storeFixture()
    expect((await f.control('status')).ok).toBe(true)
    const original = readFileSync(f.file, 'utf8')
    if (replacement === null) rmSync(f.file)
    else writeFileSync(f.file, replacement)
    expect((await f.control('revoke')).status).toBe(503)
    expect(f.service.isDevicePaired(phone.id)).toBe(false)
    expect(f.service.status().devices).toContainEqual(expect.objectContaining({ id: phone.id, revocationPending: true }))
    if (replacement === null) expect(existsSync(f.file)).toBe(false)
    else expect(readFileSync(f.file, 'utf8')).toBe(replacement)
    writeFileSync(f.file, original)
    expect((await f.control('revoke')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({ ...saved, devices: [other] })
    expect(readdirSync(f.directory)).toEqual(['devices.json'])
  })

  test('apply a revocation to the latest devices without restoring a cleared entry', async () => {
    const f = storeFixture()
    expect((await f.control('status')).ok).toBe(true)
    const latest = { ...other, id: 'new', tokenHash: 'c'.repeat(64), extra: { keep: true } }
    writeFileSync(f.file, JSON.stringify({ version: 1, devices: [phone, latest], extension: [1] }))
    expect((await f.control('revoke')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({ version: 1, devices: [latest], extension: [1] })
    expect(f.service.isDevicePaired(other.id)).toBe(false)
  })

  test('revoke a device written by a second host after the first read', async () => {
    const f = storeFixture(JSON.stringify({ ...saved, devices: [other] }))
    expect((await f.control('status')).ok).toBe(true)
    writeFileSync(f.file, JSON.stringify(saved))
    expect((await f.control('revoke')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({ ...saved, devices: [other] })
    expect(f.service.isDevicePaired(phone.id)).toBe(false)
  })

  test('keep a pending revocation on read failure and release the writer for retry', async () => {
    const f = storeFixture()
    expect((await f.control('status')).ok).toBe(true)
    const original = readFileSync(f.file, 'utf8')
    let failNextRead = true
    const read = new Proxy(fs.readFileSync, {
      apply(target, receiver, args) {
        if (failNextRead && args[0] === f.file) {
          failNextRead = false
          throw Object.assign(new Error('fixture read failed'), { code: 'EIO' })
        }
        return Reflect.apply(target, receiver, args)
      },
    })
    const failure = spyOn(fs, 'readFileSync').mockImplementation(read)
    try {
      expect((await f.control('revoke')).status).toBe(503)
    } finally { failure.mockRestore() }
    expect(readFileSync(f.file, 'utf8')).toBe(original)
    expect(f.service.isDevicePaired(phone.id)).toBe(false)
    expect(readdirSync(f.directory)).toEqual(['devices.json'])
    expect((await f.control('revoke')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8')).devices).toEqual([other])
  })

  test('stop if the destination changes during publication', async () => {
    const f = storeFixture()
    expect((await f.control('status')).ok).toBe(true)
    const write = fs.writeFileSync
    const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      write(f.file, future)
    })
    try {
      expect((await f.control('revoke')).status).toBe(503)
    } finally { staged.mockRestore() }
    expect(readFileSync(f.file, 'utf8')).toBe(future)
    expect(readdirSync(f.directory)).toEqual(['devices.json'])
  })

  test.each(['encoding', 'file', 'lock'])('does not publish after a device-store %s replacement', async change => {
    const f = storeFixture()
    expect((await f.control('status')).ok).toBe(true)
    const original = readFileSync(f.file)
    const replacement = change === 'encoding' ? Buffer.concat([Buffer.from('\uFEFF'), original]) : original
    const lock = f.file + '.lock'
    const write = fs.writeFileSync
    const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      if (change === 'lock') {
        renameSync(lock, lock + '.previous')
        mkdirSync(lock)
      } else if (change === 'file') {
        write(f.file + '.next', replacement)
        renameSync(f.file + '.next', f.file)
      } else write(f.file, replacement)
    })
    try {
      expect((await f.control('revoke')).status).toBe(503)
    } finally { staged.mockRestore() }
    expect(readFileSync(f.file)).toEqual(replacement)
    expect(existsSync(lock)).toBe(change === 'lock')
    expect(f.service.isDevicePaired(phone.id)).toBe(false)
    expect(f.service.status().devices).toContainEqual(expect.objectContaining({ id: phone.id, revocationPending: true }))
    if (change === 'lock') rmdirSync(lock)
    expect((await f.control('revoke')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8')).devices).toEqual([other])
  })

  async function approvePairing(f: ReturnType<typeof storeFixture>) {
    const origin = 'https://fixture.example.test'
    const listener = spyOn(Bun, 'serve').mockReturnValue({ stop() {}, port: 3456 } as never)
    try { f.service.enable(origin) } finally { listener.mockRestore() }
    const remote = (route: string, body: unknown) => f.service.fetch(new Request(`${origin}/api/public-access/${route}`, {
      method: 'POST', headers: { Origin: origin }, body: JSON.stringify(body),
    }), {} as never)
    const pairing = await (await f.control('pairing')).json() as { secret: string }
    const pending = await (await remote('pair', { secret: pairing.secret, name: 'Fixture' }))!.json() as { id: string, claimSecret: string }
    expect((await f.control('approve', pending.id)).ok).toBe(true)
    return { id: pending.id, claim: () => remote('claim', pending) }
  }

  test('publish a new pairing only once after the device store becomes writable again', async () => {
    const f = storeFixture()
    const { id, claim } = await approvePairing(f)
    const original = readFileSync(f.file, 'utf8')
    writeFileSync(f.file, future)
    expect((await claim())?.ok).toBe(false)
    expect(f.service.isDevicePaired(id)).toBe(false)
    expect(readFileSync(f.file, 'utf8')).toBe(future)
    writeFileSync(f.file, original)
    expect((await claim())?.ok).toBe(true)
    expect((await claim())?.ok).toBe(false)
    expect(f.service.status().devices.map(device => device.id)).toEqual([phone.id, other.id, id])
  })

  test('a published pairing stays consumed if stream cleanup fails after rename', async () => {
    const f = storeFixture(JSON.stringify(saved), deviceId => {
      if (deviceId === other.id) throw new Error('fixture: stream cleanup failed')
    })
    const { id, claim } = await approvePairing(f)
    writeFileSync(f.file, JSON.stringify({ ...saved, devices: [phone] }))
    await claim()
    expect(JSON.parse(readFileSync(f.file, 'utf8')).devices).toContainEqual(expect.objectContaining({ id }))
    expect((await f.control('revoke', id)).ok).toBe(true)
    expect((await claim())?.status).toBe(401)
    expect(JSON.parse(readFileSync(f.file, 'utf8')).devices).toEqual([phone])
  })

  test('preserve legacy settings on disk through the first control request', async () => {
    const f = storeFixture('{"version":0,"extra":true}')
    expect((await f.control('status')).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({ version: 1, devices: [], extra: true })
  })
})

describe('pairing outlives the listener', () => {
  test('a stopped listener makes a device inactive but still paired; revoking or expiry ends the pairing', async () => {
    const remote = fixture()
    const { claim } = await remote.pairNative()
    // Paired up front: a new listener after enable() has a port the fixture does not know.
    const second = await remote.pairNative()
    expect([remote.service.isDeviceActive(claim.deviceId), remote.service.isDevicePaired(claim.deviceId)]).toEqual([true, true])
    // cloudflared restarts: the desktop stops the listener until the tunnel is back.
    remote.service.disable()
    expect([remote.service.isDeviceActive(claim.deviceId), remote.service.isDevicePaired(claim.deviceId)]).toEqual([false, true])
    remote.service.enable('https://fixture.trycloudflare.com')
    expect(remote.service.isDeviceActive(claim.deviceId)).toBe(true)
    await remote.control('revoke', { id: claim.deviceId })
    expect(remote.service.isDevicePaired(claim.deviceId)).toBe(false)
    expect(remote.service.isDevicePaired(second.claim.deviceId)).toBe(true)
    remote.advance(31 * 24 * 60 * 60_000)
    expect(remote.service.isDevicePaired(second.claim.deviceId)).toBe(false)
  })

  test('before the listener ever starts, pairing is read from disk without creating the store', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'remote-access-paired-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const storePath = path.join(dir, 'devices.json')
    const service = (now = 1000) => new PublicAccessServer({ storePath, now: () => now, serverPort: () => 3456, handleApiRequest: async () => new Response(), handleStatic: async () => null, websocket: { message() {} } })
    expect(service().isDevicePaired('phone')).toBe(false)
    expect(existsSync(storePath)).toBe(false)
    writeFileSync(storePath, JSON.stringify({ version: 1, devices: [{ id: 'phone', name: 'Phone', createdAt: 1, expiresAt: 5000, tokenHash: 'a'.repeat(64) }] }))
    expect(service().isDevicePaired('phone')).toBe(true)
    expect(service(6000).isDevicePaired('phone')).toBe(false)
    // A store from a newer version is not evidence that the pairing is gone.
    writeFileSync(storePath, JSON.stringify({ version: 9, devices: [] }))
    expect(service().isDevicePaired('phone')).toBe(true)
  })
})

describe('public transport boundary', () => {
  test('Cloudflare origin retains application pairing, revocation and origin checks behind loopback proxy', async () => {
    const origin = 'https://workstation.trycloudflare.com'
    const f = fixture(undefined, origin)
    // Cloudflare forwarding headers are not application device credentials.
    const headers = { Origin: origin, 'CF-Connecting-IP': '192.0.2.25', 'CF-Access-Authenticated-User-Email': 'fixture@example.test' }
    expect((await fetch(`${f.base}/api/sessions`, { headers })).status).toBe(401)
    const { claim } = await f.pairNative()
    expect((await f.native('/api/sessions', claim.token)).status).toBe(200)
    expect((await f.native('/api/sessions', claim.token, { headers: { Origin: 'https://other.trycloudflare.com' } })).status).toBe(403)
    await f.control('revoke', { id: claim.deviceId })
    expect((await f.native('/api/sessions', claim.token)).status).toBe(401)
  })

  test('public readiness identifies this gateway and rotates on a new listener', async () => {
    const f = fixture()
    const before = f.service.status().gatewayId
    expect(before).toBeString()
    expect(await (await f.remote('/health')).json()).toEqual({ status: 'ok', gatewayId: before })
    f.service.disable()
    expect(f.service.status().gatewayId).toBeNull()
    f.service.enable('https://fixture.trycloudflare.com')
    expect(f.service.status().gatewayId).not.toBe(before)
  })

  test('proxy credentials and public verification remain authenticated desktop-only controls', async () => {
    const calls: unknown[] = []
    const f = fixture(undefined, 'https://fixture.trycloudflare.com', {
      resolveProxy: async () => ({ proxyUrl: 'http://fixture:fake-private-password@127.0.0.1:8888' }),
      verifyGateway: async (origin, gatewayId) => { calls.push([origin, gatewayId]); return true },
    })
    expect((await f.control('network', {}, 'GET', false)).status).toBe(403)
    expect((await f.control('verify', {}, 'POST', false)).status).toBe(403)
    expect(await (await f.control('network', {}, 'GET')).json()).toEqual({ proxyUrl: 'http://fixture:fake-private-password@127.0.0.1:8888' })
    expect(await (await f.control('verify')).json()).toEqual({ ok: true })
    expect(calls).toEqual([['https://fixture.trycloudflare.com', f.service.status().gatewayId]])
    const { claim } = await f.pairNative()
    for (const route of ['/api/public-access/network', '/api/public-access/verify']) {
      const response = await f.native(route, claim.token)
      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain('fake-private-password')
    }
  })

  test('classifies unavailable system proxy routing without exposing its diagnostic', async () => {
    const f = fixture(undefined, 'https://fixture.trycloudflare.com', {
      resolveProxy: async () => { throw new Error('fake-user:fake-secret@broken-system-proxy') },
    })
    const response = await f.control('network', {}, 'GET')
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Network proxy unavailable', code: 'proxy' })
  })
  test('custom tunnels use the requested fixed port across restarts without changing device credentials', async () => {
    const f = fixture()
    const { claim } = await f.pairNative()
    const port = f.service.status().port!
    f.service.disable()
    const enabled = await f.control('enable', { port, publicUrl: 'https://fixture.trycloudflare.com' })
    expect(enabled.status).toBe(200)
    expect(await enabled.json()).toMatchObject({ enabled: true, port, publicUrl: 'https://fixture.trycloudflare.com' })
    expect((await f.native('/api/sessions', claim.token)).status).toBe(200)
    f.service.disable()
    expect((await f.control('enable', { port, publicUrl: 'https://fixture.trycloudflare.com' })).status).toBe(200)
    expect((await f.native('/api/sessions', claim.token)).status).toBe(200)
  })

  test.each([null, '17463', 0, 1023, 65536, 17463.5, true, {}, []].map(port => [port]))('rejects invalid explicit custom port %j without changing the running gateway', async port => {
    const f = fixture()
    const before = f.service.status()
    const response = await f.control('enable', { port, publicUrl: 'https://other.example' })
    expect(response.status).toBe(400)
    expect(f.service.status()).toEqual(before)
  })

  test('a running gateway refuses a different port before changing its origin', async () => {
    const f = fixture()
    const before = f.service.status()
    const port = before.port === 17463 ? 17464 : 17463
    expect((await f.control('enable', { port, publicUrl: 'https://other.example' })).status).toBe(400)
    expect(f.service.status()).toEqual(before)
  })

  test('an occupied fixed port fails closed instead of silently picking another port', async () => {
    const f = fixture()
    f.service.disable()
    const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('other service') })
    cleanups.push(() => { occupied.stop(true) })
    const response = await f.control('enable', { port: occupied.port, publicUrl: 'https://fixture.trycloudflare.com' })
    expect(response.status).toBe(400)
    expect(f.service.status()).toMatchObject({ enabled: false, port: null })
    expect(await (await fetch(`http://127.0.0.1:${occupied.port}`)).text()).toBe('other service')
  })

  test('custom tunnel setup never accepts a non-HTTPS origin or a path prefix', async () => {
    const f = fixture()
    f.service.disable()
    for (const publicUrl of ['http://example.test', 'https://example.test/desktop/a', 'https://example.test?token=secret', 42, null]) {
      expect((await f.control('enable', { publicUrl })).status).toBe(400)
      expect(f.service.status().enabled).toBe(false)
    }
  })

  test('loopback Host and local bearer cannot bypass cookie authentication on remote listener', async () => {
    const f = fixture()
    const response = await f.service.fetch(new Request('http://localhost/api/sessions', { headers: { Host: 'localhost', Authorization: 'Bearer fixture-process-credential' } }), {} as never)
    expect(response?.status).toBe(401)
    expect((await f.control('status', {}, 'GET', false)).status).toBe(403)
    expect((await f.remote('/api/public-access/enable', {})).status).toBe(404)
  })

  test('pairing is single use, requires approval, stores hash, and issues protected host-only cookie', async () => {
    const f = fixture()
    const code = await (await f.control('pairing')).json()
    const pending = await (await f.remote('/api/public-access/pair', { secret: code.secret, name: 'Phone' })).json()
    expect((await f.remote('/api/public-access/pair', { secret: code.secret })).status).toBe(401)
    expect(await (await f.remote('/api/public-access/claim', pending)).json()).toEqual({ status: 'pending' })
    await f.control('approve', { id: pending.id })
    const claimed = await f.remote('/api/public-access/claim', pending)
    const cookie = claimed.headers.get('set-cookie')!
    expect(cookie).toContain('Secure; HttpOnly; SameSite=Strict')
    expect(cookie).not.toContain('Domain=')
    expect(cookie).toContain('Max-Age=2592000')
    expect(readFileSync(f.storePath, 'utf8')).not.toContain(cookie.split(';')[0]!.split('=')[1]!)
    expect(JSON.stringify(f.service.status())).not.toContain('tokenHash')
    expect((await f.remote('/api/public-access/claim', pending)).status).toBe(401)
    expect((await f.remote('/api/sessions', undefined, cookie)).status).toBe(200)
    expect((await f.remote('/api/settings/user', undefined, cookie)).status).toBe(200)
    expect(await (await f.remote('/api/settings/user', undefined, cookie)).json()).toEqual({ language: 'en' })
    expect(await (await f.remote('/api/providers/auth-status', undefined, cookie)).json()).toEqual({ hasAuth: false, source: 'none' })
  })

  test('a provider-scoped auth-status passes the policy with its query and returns only status fields', async () => {
    const requested: string[] = []
    const f = fixture(async (_request, url) => {
      requested.push(`${url.pathname}${url.search}`)
      return Response.json({
        hasAuth: true, source: 'agentmates-provider', activeProvider: 'Fixture provider',
        apiKey: 'fake-provider-secret', env: { ANTHROPIC_API_KEY: 'fake-provider-secret' },
      })
    })
    const { cookie } = await f.pair()
    const response = await f.remote('/api/providers/auth-status?providerId=fixture-provider', undefined, cookie)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ hasAuth: true, source: 'agentmates-provider', activeProvider: 'Fixture provider' })
    expect(text).not.toContain('fake-provider-secret')
    expect(requested).toEqual(['/api/providers/auth-status?providerId=fixture-provider'])
  })

  test('expired and rejected pairings cannot become a device', async () => {
    const f = fixture()
    const code = await (await f.control('pairing')).json()
    f.advance(300_001)
    expect((await f.remote('/api/public-access/pair', { secret: code.secret })).status).toBe(401)
    const next = await (await f.control('pairing')).json()
    const pending = await (await f.remote('/api/public-access/pair', { secret: next.secret })).json()
    await f.control('reject', { id: pending.id })
    expect(await (await f.remote('/api/public-access/claim', pending)).json()).toEqual({ status: 'rejected' })
    expect(f.service.status().devices).toHaveLength(0)
  })

  test('cross-site requests and privileged routes remain forbidden after pairing', async () => {
    const f = fixture()
    const { cookie } = await f.pair()
    expect((await f.remote('/api/sessions', {}, cookie, 'https://attacker.example')).status).toBe(403)
    expect((await f.remote('/api/sessions', {}, cookie, '')).status).toBe(403)
    for (const route of ['/api/providers/auth-status/extra', '/sdk/session', '/proxy/v1/messages', '/api/providers/settings', '/api/settings', '/api//settings/session-cleanup/', '/api/diagnostics', '/api/h5-access']) {
      expect((await f.remote(route, undefined, cookie)).status).toBe(403)
    }
    expect((await f.remote('/')).headers.get('location')).toBe('/remote')
  })

  test('revocation rejects subsequent requests and closes an existing WebSocket', async () => {
    const f = fixture()
    const { cookie, pending } = await f.pair()
    const ws = new BunSocket(f.base.replace('http:', 'ws:') + '/ws/fixture', { headers: { Origin: 'https://fixture.trycloudflare.com', Cookie: cookie } })
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject })
    ws.send('fixture-message')
    await Bun.sleep(10)
    expect(f.messages).toEqual(['fixture-message'])
    const closed = new Promise<void>(resolve => { ws.onclose = () => resolve() })
    await f.control('revoke', { id: pending.id })
    await closed
    expect((await f.remote('/api/sessions', undefined, cookie)).status).toBe(401)
  })

  test('every WebSocket message rechecks expiry without waiting for the cleanup timer', async () => {
    const f = fixture()
    const { cookie } = await f.pair()
    const ws = new BunSocket(f.base.replace('http:', 'ws:') + '/ws/fixture', { headers: { Origin: 'https://fixture.trycloudflare.com', Cookie: cookie } })
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject })
    f.advance(30 * 24 * 60 * 60_000 + 1)
    const closed = new Promise<void>(resolve => { ws.onclose = () => resolve() })
    ws.send('must-not-reach-agent')
    await closed
    expect(f.messages).toEqual([])
  })

  test('session expiry, disable, and restart preserve only valid device hashes', async () => {
    const f = fixture()
    const { cookie } = await f.pair()
    const firstPort = f.service.status().port
    expect(f.service.enable().port).toBe(firstPort)
    f.service.disable()
    expect(f.service.status().enabled).toBe(false)
    f.service.enable('https://fixture.trycloudflare.com')
    const restored = await fetch(`http://127.0.0.1:${f.service.status().port}/api/public-access/session`, { headers: { Cookie: cookie } })
    expect(await restored.json()).toEqual({ authenticated: true, expiresAt: 1000 + 30 * 24 * 60 * 60_000 })
    f.advance(30 * 24 * 60 * 60_000 + 1)
    expect(f.service.status().devices).toHaveLength(0)
  })

  test('pairing attempts are bounded', async () => {
    const f = fixture()
    let status = 0
    for (let i = 0; i < 21; i++) status = (await f.remote('/api/public-access/pair', { secret: 'invalid' })).status
    expect(status).toBe(429)
  })

  test('native pairing requires approval and issues a one-time bearer claim without a browser cookie', async () => {
    const f = fixture()
    const code = await (await f.control('pairing')).json()
    const pending = await (await f.remote('/api/public-access/pair', { secret: code.secret, name: 'Native phone', clientType: 'native' })).json()
    expect((await f.remote('/api/public-access/pair', { secret: code.secret, clientType: 'native' })).status).toBe(401)
    expect(await (await f.remote('/api/public-access/claim', pending)).json()).toEqual({ status: 'pending' })
    expect((await f.remote('/api/public-access/claim', { ...pending, claimSecret: 'incorrect' })).status).toBe(401)
    await f.control('approve', { id: pending.id })
    const response = await f.remote('/api/public-access/claim', pending)
    const claim = await response.json()
    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(claim).toEqual({ status: 'approved', token: expect.stringMatching(/^native_[A-Za-z0-9_-]{43}$/), tokenType: 'Bearer', deviceId: pending.id, expiresAt: 1000 + 30 * 24 * 60 * 60_000 })
    expect(readFileSync(f.storePath, 'utf8')).not.toContain(claim.token)
    expect(JSON.stringify(f.service.status())).not.toContain(claim.token)
    expect((await f.remote('/api/public-access/claim', pending)).status).toBe(401)
    expect(await (await f.native('/api/public-access/session', claim.token)).json()).toEqual({ authenticated: true, expiresAt: 1000 + 30 * 24 * 60 * 60_000 })
    expect((await f.native('/api/sessions', claim.token)).status).toBe(200)
    expect((await f.native('/api/sessions', claim.token, { method: 'POST', body: '{}' })).status).toBe(200)
    expect(await (await f.native('/api/settings/user', claim.token)).json()).toEqual({ language: 'en' })
  })

  test('pairing fixes the credential kind and rejects unsupported kinds without consuming the pairing secret', async () => {
    const f = fixture()
    const code = await (await f.control('pairing')).json()
    expect((await f.remote('/api/public-access/pair', { secret: code.secret, clientType: 'unknown' })).status).toBe(400)
    const pending = await (await f.remote('/api/public-access/pair', { secret: code.secret })).json()
    await f.control('approve', { id: pending.id })
    const response = await f.remote('/api/public-access/claim', { ...pending, clientType: 'native' })
    expect(response.headers.get('set-cookie')).toContain('Secure; HttpOnly; SameSite=Strict')
    expect(await response.json()).toEqual({ status: 'approved' })
  })

  test('native and cookie credentials do not substitute for each other or for local credentials', async () => {
    const f = fixture()
    const { claim } = await f.pairNative()
    const { cookie } = await f.pair()
    const cookieToken = cookie.slice(cookie.indexOf('=') + 1)
    for (const token of [cookieToken, 'fixture-process-credential', 'fake-lan-token', 'native_wrong', claim.token + 'extra']) {
      expect((await f.native('/api/sessions', token)).status).toBe(401)
      const socketResponse = await f.service.fetch(new Request(`${f.base}/ws/fixture`, { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${token}` } }), { upgrade: () => { throw new Error('Must not upgrade') } } as never)
      expect(socketResponse?.status).toBe(401)
    }
    expect((await f.remote('/api/sessions', undefined, `__Host-haha-remote=${claim.token}`)).status).toBe(401)
    expect((await f.remote(`/api/sessions?token=${encodeURIComponent(claim.token)}`)).status).toBe(401)
    expect((await f.native('/api/sessions', 'invalid', { headers: { Cookie: cookie } })).status).toBe(401)
    expect((await f.remote('/api/sessions', undefined, cookie)).status).toBe(200)
  })

  test('native bearer preserves origin checks and the remote business allowlist', async () => {
    const f = fixture()
    const { claim } = await f.pairNative()
    expect((await f.native('/api/sessions', claim.token, { headers: { Origin: 'https://attacker.example' } })).status).toBe(403)
    expect((await f.native('/api/sessions', claim.token, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
    expect((await f.native('/api/sessions', claim.token, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status).toBe(403)
    expect((await f.native('/api/sessions', claim.token, { method: 'POST', headers: { Origin: '' }, body: '{}' })).status).toBe(403)
    for (const route of ['/sdk/session', '/proxy/v1/messages', '/api/providers/settings', '/api/settings', '/api/diagnostics', '/api/h5-access', '/local-file/private', '/preview-fs/private']) {
      expect((await f.native(route, claim.token)).status).toBe(403)
    }
    expect((await f.native('/api/permissions/mode', claim.token, { method: 'PUT', body: '{}' })).status).toBe(403)
    expect((await f.native('/api/public-access/approve', claim.token, { method: 'POST', body: '{}' })).status).toBe(404)
    // A valid token must not reach the upgrade function without a valid origin.
    for (const origin of ['', 'https://attacker.example']) {
      const response = await f.service.fetch(new Request(`${f.base}/ws/fixture`, { headers: { Origin: origin, Authorization: `Bearer ${claim.token}` } }), { upgrade: () => { throw new Error('Must not upgrade') } } as never)
      expect(response?.status).toBe(403)
    }
  })

  test('native sockets opt into tool image references and image reads stay on the session surface', async () => {
    const f = fixture()
    const { claim } = await f.pairNative()
    const upgrades: Array<{ mediaRefs?: boolean }> = []
    const server = { upgrade: (_request: Request, options: { data: { mediaRefs?: boolean } }) => { upgrades.push(options.data); return true } }
    const headers = { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${claim.token}` }
    await f.service.fetch(new Request(`${f.base}/ws/fixture?media=ref`, { headers }), server as never)
    await f.service.fetch(new Request(`${f.base}/ws/fixture`, { headers }), server as never)
    expect(upgrades.map(data => data.mediaRefs)).toEqual([true, false])
    expect(isPublicBusinessPathAllowed(new URL('https://x/api/sessions/s/tool-images/toolu_1/0?variant=full'), 'GET')).toBe(true)
  })

  test('rejected or expired native pairings never issue a bearer token', async () => {
    const f = fixture()
    const code = await (await f.control('pairing')).json()
    const pending = await (await f.remote('/api/public-access/pair', { secret: code.secret, clientType: 'native' })).json()
    await f.control('reject', { id: pending.id })
    expect(await (await f.remote('/api/public-access/claim', pending)).json()).toEqual({ status: 'rejected' })
    const nextCode = await (await f.control('pairing')).json()
    const next = await (await f.remote('/api/public-access/pair', { secret: nextCode.secret, clientType: 'native' })).json()
    await f.control('approve', { id: next.id })
    f.advance(300_001)
    expect((await f.remote('/api/public-access/claim', next)).status).toBe(401)
    expect(f.service.status().devices).toHaveLength(0)
  })

  test.each(['revoke', 'expire', 'disable'] as const)('native WebSocket authentication and %s stop access', async (action) => {
    const f = fixture()
    const { claim, pending } = await f.pairNative()
    const ws = new BunSocket(f.base.replace('http:', 'ws:') + '/ws/fixture', { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${claim.token}` } })
    cleanups.push(() => ws.close())
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject })
    ws.send('native-message')
    await Bun.sleep(10)
    expect(f.messages).toEqual(['native-message'])
    const closed = new Promise<number>(resolve => { ws.onclose = event => resolve(event.code) })
    if (action === 'revoke') await f.control('revoke', { id: pending.id })
    if (action === 'expire') {
      f.advance(30 * 24 * 60 * 60_000 + 1)
      ws.send('must-not-reach-agent')
    }
    if (action === 'disable') f.service.disable()
    expect(await closed).toBe(action === 'disable' ? 1012 : 1008)
    expect(f.messages).toEqual(['native-message'])
    const response = await f.service.fetch(new Request(`${f.base}/api/sessions`, { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${claim.token}` } }), {} as never)
    expect(response?.status).toBe(action === 'disable' ? 503 : 401)
  })

  test('native credentials reload from the existing hash-only device store and expire normally', async () => {
    const f = fixture()
    const { claim } = await f.pairNative()
    f.service.disable()
    let clock = 1000
    const restored = new PublicAccessServer({
      storePath: f.storePath, now: () => clock, serverPort: () => 3456,
      handleApiRequest: async () => Response.json({ ok: true }), handleStatic: async () => null, websocket: { message() {} },
    })
    cleanups.push(() => restored.disable())
    restored.enable('https://fixture.trycloudflare.com')
    const request = () => restored.fetch(new Request('https://fixture.trycloudflare.com/api/sessions', { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${claim.token}` } }), {} as never)
    expect((await request())?.status).toBe(200)
    clock = claim.expiresAt
    expect((await request())?.status).toBe(401)
    const stored = JSON.parse(readFileSync(f.storePath, 'utf8'))
    expect(stored.version).toBe(1)
    expect(Object.keys(stored.devices[0]).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'name', 'tokenHash'])
  })

  test('old store migration preserves unknown fields and never upgrades LAN token to remote access', () => {
    expect(migratePublicAccessStore({ version: 0, legacyToken: 'fake-lan-token', futureField: 42 })).toEqual({ version: 1, devices: [], legacyToken: 'fake-lan-token', futureField: 42 })
    expect(() => migratePublicAccessStore({ version: 2 })).toThrow('Unsupported')
    const f = fixture()
    f.service.disable()
    writeFileSync(f.storePath, JSON.stringify({ version: 0, futureField: { kept: true } }))
    const next = new PublicAccessServer({ storePath: f.storePath, handleApiRequest: async () => new Response(), handleStatic: async () => null, websocket: { message() {} }, serverPort: () => 3456 })
    try {
      next.enable()
      expect(JSON.parse(readFileSync(f.storePath, 'utf8'))).toEqual({ version: 1, devices: [], futureField: { kept: true } })
    } finally { next.disable() }
  })

  test('business allowlist normalizes routes like the router', () => {
    expect(isPublicBusinessPathAllowed(new URL('https://example.test/api//settings/user/'), 'GET')).toBe(true)
    expect(isPublicBusinessPathAllowed(new URL('https://example.test/api//settings/user/'), 'PUT')).toBe(true)
    expect(isPublicBusinessPathAllowed(new URL('https://example.test/api/permissions/mode'), 'PUT')).toBe(false)
    expect(isPublicBusinessPathAllowed(new URL('https://example.test/api/models/current'), 'PUT')).toBe(true)
    expect(isPublicBusinessPathAllowed(new URL('https://example.test/api/effort'), 'PUT')).toBe(true)
  })
})


test('remote scheduled task routes stay restricted to the scheduler contract', () => {
  const allowed = (path: string, method: string) => isPublicBusinessPathAllowed(new URL(path, 'https://fixture.test'), method)
  for (const [path, method] of [['/api/scheduled-tasks', 'GET'], ['/api/scheduled-tasks', 'POST'], ['/api/scheduled-tasks/id', 'PUT'], ['/api/scheduled-tasks/id', 'DELETE'], ['/api/scheduled-tasks/id/run', 'POST'], ['/api/scheduled-tasks/id/runs', 'GET'], ['/api/scheduled-tasks/runs', 'GET'], ['/api/scheduled-tasks/runs/run-id', 'GET']]) expect(allowed(path!, method!)).toBe(true)
  for (const [path, method] of [['/api/scheduled-tasks', 'DELETE'], ['/api/scheduled-tasks/runs', 'POST'], ['/api/scheduled-tasks/id/run', 'PUT'], ['/api/scheduled-tasks/id/runs/extra', 'GET'], ['/api/scheduled-tasks/id/unknown', 'POST']]) expect(allowed(path!, method!)).toBe(false)
})

test('remote notification readiness is an exact read-only scheduler resource', () => {
  const endpoint = '/api/scheduled-tasks/notification-capabilities'
  const allowed = (path: string, method = 'GET') => isPublicBusinessPathAllowed(new URL(path, 'https://fixture.test'), method)
  expect(allowed(endpoint)).toBe(true)
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(allowed(endpoint, method)).toBe(false)
  for (const path of [endpoint + '/extra', endpoint + '/', endpoint + '?include=secrets', '/api/adapters']) expect(allowed(path)).toBe(false)
})

test('session status exposes only the authenticated device expiry', async () => {
  const f = fixture()
  const { claim } = await f.pairNative()
  expect(await (await f.remote('/api/public-access/session')).json()).toEqual({ authenticated: false })
  expect(await (await f.native('/api/public-access/session', claim.token)).json()).toEqual({ authenticated: true, expiresAt: claim.expiresAt })
  f.advance(30 * 24 * 60 * 60_000 + 1)
  expect(await (await f.native('/api/public-access/session', claim.token)).json()).toEqual({ authenticated: false })
})

test('remote settings retain normalized auto-question settings through the second projection', async () => {
  const f = fixture(async () => Response.json({ autoQuestion: { enabled: true, timeoutMinutes: 5, secret: 'never' }, env: { SECRET: 'never' } }))
  const { claim } = await f.pairNative()
  expect(await (await f.native('/api/settings/user', claim.token)).json()).toEqual({ autoQuestion: { enabled: true, timeoutMinutes: 5 } })
})

test('profile projection is authenticated and the only desktop preference route available remotely', async () => {
  const calls: string[] = []
  const f = fixture(async (request, url) => {
    calls.push(`${request.method} ${url.pathname}`)
    return Response.json({ profile: { displayName: 'Fixture', subtitle: '', avatarDataUrl: null } })
  })
  const route = '/api/desktop-ui/preferences/profile'
  expect((await f.remote(route)).status).toBe(401)
  const { claim } = await f.pairNative()
  expect((await f.native(route, claim.token)).status).toBe(200)
  for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
    expect((await f.native(route, claim.token, { method })).status).toBe(403)
  }
  for (const blocked of [
    '/api/desktop-ui/preferences',
    '/api/desktop-ui/preferences/sidebar',
    '/api/desktop-ui/preferences/profile/avatar',
    '/api/desktop-ui/preferences/profile/extra',
    '/api/desktop-ui/preferences/profile?include=sidebar',
    '/api//desktop-ui/preferences/profile',
    '/api/desktop-ui/preferences/profile/',
  ]) expect((await f.native(blocked, claim.token)).status).toBe(403)
  expect(calls).toEqual([`GET ${route}`])
})

test('push route allowlist refuses extra segments and unsupported methods', () => {
  const allowed = (path: string, method: string) => isPublicBusinessPathAllowed(new URL(path, 'https://fixture.test'), method)
  expect(allowed('/api/sessions/mobile-push', 'GET')).toBe(true)
  expect(allowed('/api/sessions/mobile-push', 'PUT')).toBe(true)
  expect(allowed('/api/sessions/mobile-push/id', 'DELETE')).toBe(true)
  expect(allowed('/api/sessions/mobile-push/id', 'GET')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/id/extra', 'DELETE')).toBe(false)
  expect(allowed('/api/sessions/mobile-push', 'POST')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/test', 'POST')).toBe(true)
  expect(allowed('/api/sessions/mobile-push/test', 'GET')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/test', 'PUT')).toBe(false)
  // The Android foreground service's long poll for alerts held by this computer.
  expect(allowed('/api/sessions/mobile-push/pull', 'POST')).toBe(true)
  expect(allowed('/api/sessions/mobile-push/pull', 'GET')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/pull/extra', 'POST')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/id', 'POST')).toBe(false)
  expect(allowed('/api/sessions/mobile-push/test/extra', 'POST')).toBe(false)
})

test('paired phones can search session messages without enabling workspace search', async () => {
  const calls: unknown[] = []
  const f = fixture(async (request, url) => {
    calls.push({ path: url.pathname, body: await request.json() })
    return Response.json({ results: [], total: 0, truncated: false })
  })
  const path = '/api/search/sessions'
  const body = { query: '周六早上', matchesPerSession: 1 }
  const input = { method: 'POST', body: JSON.stringify(body) }
  expect((await f.remote(path, body)).status).toBe(401)
  const { claim } = await f.pairNative()
  expect((await f.native(path, claim.token, input)).status).toBe(200)
  for (const route of ['/api/search', '/api/search/sessions/other', '/api/search/sessions?cwd=other']) {
    expect((await f.native(route, claim.token, input)).status).toBe(403)
  }
  expect(calls).toEqual([{ path, body }])
})

test('paired phones can browse directories without gaining file/search/write routes', async () => {
  const calls: string[] = []
  const f = fixture(async (_request, url) => {
    calls.push(url.pathname + url.search)
    return Response.json({ currentPath: '/fixture/project', parentPath: '/fixture', entries: [] })
  })
  const route = '/api/filesystem/browse?path=%2Ffixture%2F%E9%A1%B9%E7%9B%AE%20%26%20app'
  expect((await f.remote(route)).status).toBe(401)
  const { claim } = await f.pairNative()
  expect((await f.native(route, claim.token)).status).toBe(200)
  expect(calls).toEqual([route])
  for (const route of [
    '/api/filesystem/file?path=/fixture/secret',
    '/api/filesystem/browse/extra',
    '/api//filesystem/browse',
    '/api/filesystem/browse?includeFiles=true',
    '/api/filesystem/browse?includeFiles=false&includeFiles=true',
    '/api/filesystem/browse?search=secret',
  ]) expect((await f.native(route, claim.token)).status).toBe(403)
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    expect((await f.native('/api/filesystem/browse', claim.token, { method })).status).toBe(403)
  }
  expect(calls).toHaveLength(1)
})

test('paired phones can configure global computer-use consent and read composer mentions only', async () => {
  const calls: { path: string, method: string, body?: unknown }[] = []
  const f = fixture(async (request, url) => {
    calls.push({ path: url.pathname + url.search, method: request.method,
      ...(request.method === 'PUT' ? { body: await request.json() } : {}) })
    return Response.json({ ok: true })
  })
  const allowed = [
    ['/api/skills/mentions?cwd=%2Ffixture&providerId=fixture&agentProfile=lean', 'GET'],
    ['/api/skills/commands?cwd=%2Ffixture&agentProfile=lean', 'GET'],
    ['/api/computer-use/status', 'GET'],
    ['/api/computer-use/authorized-apps', 'GET'],
    ['/api/computer-use/authorized-apps', 'PUT'],
    ['/api/computer-use/open-permission-card', 'POST'],
  ] as const
  const consent = { enabled: true, grantFlags: { clipboardRead: true, clipboardWrite: true, systemKeyCombos: true } }
  for (const [route] of allowed) expect((await f.remote(route)).status).toBe(401)
  const { claim } = await f.pairNative()
  for (const [route, method] of allowed) {
    expect((await f.native(route, claim.token, { method,
      ...(method === 'PUT' ? { body: JSON.stringify(consent), headers: { 'Content-Type': 'application/json' } } : {}),
    })).status).toBe(200)
  }
  expect(calls.find(call => call.method === 'PUT')?.body).toEqual(consent)
  for (const body of [
    { pythonPath: '/fixture/python' }, { enabled: true, authorizedApps: [] }, { grantFlags: { unknown: true } },
    { enabled: 'yes' }, { grantFlags: { clipboardRead: 1 } }, { grantFlags: [] },
  ]) {
    expect((await f.native('/api/computer-use/authorized-apps', claim.token, {
      method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    })).status).toBe(403)
  }
  for (const [route, method] of [
    ['/api/skills', 'GET'], ['/api/skills/detail', 'GET'], ['/api/skills/mentions', 'POST'],
    ['/api/skills/mentions/extra', 'GET'], ['/api/computer-use/status', 'POST'],
    ['/api/skills/commands', 'POST'], ['/api/skills/commands/extra', 'GET'],
    ['/api/computer-use/authorized-apps', 'DELETE'], ['/api/computer-use/authorized-apps/extra', 'PUT'],
    ['/api/computer-use/setup', 'POST'], ['/api/computer-use/apps', 'GET'],
    ['/api/computer-use/open-settings', 'POST'], ['/api/computer-use/open-permission-card', 'GET'],
    ['/api/computer-use/execute', 'POST'],
  ]) expect((await f.native(route!, claim.token, { method })).status).toBe(403)
  expect(calls).toHaveLength(allowed.length)
})

const fixtureConnector = {
  id: 'feishu', displayName: 'Feishu', description: 'Docs and calendar', category: 'office', transport: 'cli',
  collection: 'services', pluginId: 'office-feishu@haha-connectors', supported: true, installed: true, enabled: true,
  connection: 'needs-auth', status: 'needs-auth', accountLabel: 'fixture-user',
  packageName: '@larksuite/cli', version: '1.0.95', homepage: 'https://example.test/feishu', credentialMode: 'shared', platforms: ['darwin-arm64'],
  setupFields: [{ key: 'appSecret', label: 'Secret', secret: true }], runtime: 'ready',
  error: 'spawn /Users/fixture/.claude/connectors/feishu/bin failed: EACCES', failedPhase: 'authenticate',
  operation: { id: 'op-1', kind: 'authenticate', phase: 'waiting-for-browser', startedAt: '2026-01-01T00:00:00Z', authUrl: 'https://accounts.example.test/oauth?state=fixture-secret' },
}

test('remote phones read the connector and workflow lists only', () => {
  const allowed = (path: string, method: string) => isPublicBusinessPathAllowed(new URL(path, 'https://fixture.test'), method)
  expect(allowed('/api/connectors', 'GET')).toBe(true)
  expect(allowed('/api//connectors/', 'GET')).toBe(true)
  expect(allowed('/api/workflows?cwd=%2Ffixture', 'GET')).toBe(true)
  expect(allowed('/api/agents', 'GET')).toBe(true)
  expect(allowed('/api/agents/reviewer', 'GET')).toBe(true)
  for (const [path, method] of [
    ['/api/connectors/feishu', 'GET'], ['/api/connectors', 'POST'], ['/api/connectors', 'DELETE'],
    ['/api/connectors/feishu/authenticate', 'POST'], ['/api/connectors/feishu/prepare', 'POST'], ['/api/connectors/feishu/remove', 'POST'],
    ['/api/workflows', 'PUT'], ['/api/workflows', 'POST'], ['/api/workflows/save', 'POST'], ['/api/workflows/validate', 'POST'],
    ['/api/workflows/runs', 'GET'], ['/api/workflows/session-runs/s1', 'GET'], ['/api/workflows/my-flow', 'GET'], ['/api/workflows/my-flow', 'DELETE'],
    ['/api/mcp', 'GET'], ['/api/mcp/servers', 'POST'], ['/api/plugins', 'GET'],
    // 路由器会忽略单项 Agent 名字后面多出来的段，放行它们等于绕过对手机的裁剪。
    ['/api/agents/reviewer/override', 'GET'], ['/api/agents/reviewer/zzz', 'GET'], ['/api/agents/reviewer', 'DELETE'],
  ]) expect(allowed(path!, method!)).toBe(false)
})

test('remote phones can review a submitted team plan but not drive its members', () => {
  const allowed = (path: string, method: string) => isPublicBusinessPathAllowed(new URL(path, 'https://fixture.test'), method)
  expect(allowed('/api/teams/session/s1/plan', 'GET')).toBe(true)
  expect(allowed('/api/teams/taskboard/plan', 'PATCH')).toBe(true)
  expect(allowed('/api/teams/%E4%BB%BB%E5%8A%A1/plan', 'PATCH')).toBe(true)
  for (const action of ['approve', 'return', 'cancel', 'retry', 'end'])
    expect(allowed(`/api/teams/taskboard/plan/${action}`, 'POST')).toBe(true)
  for (const [path, method] of [
    ['/api/teams/taskboard/plan', 'POST'], ['/api/teams/taskboard/plan', 'PUT'], ['/api/teams/taskboard/plan', 'DELETE'],
    ['/api/teams/taskboard/plan/approve', 'PATCH'], ['/api/teams/taskboard/plan/launch', 'POST'],
    // 路由器只看第 5 段动作名，多出来的段会被当成同一个动作，不能借此绕过。
    ['/api/teams/taskboard/plan/approve/extra', 'POST'],
    ['/api/teams/taskboard', 'DELETE'], ['/api/teams/taskboard/members/m1/messages', 'POST'],
  ]) expect(allowed(path!, method!)).toBe(false)
})

test('paired phones get connector, workflow and agent lists without credentials, errors or local paths', async () => {
  const f = fixture(async (_request, url) => {
    if (url.pathname === '/api/connectors') return Response.json({ items: [fixtureConnector] })
    if (url.pathname === '/api/workflows') return Response.json({ workflows: [
      { name: 'ship', description: 'Ship it', whenToUse: 'release', source: 'user', phases: [{ title: 'Build' }], filePath: '/Users/fixture/.claude/workflows/ship.js' },
    ] })
    const agent = { agentType: 'reviewer', description: 'Reviews code', model: 'sonnet', modelDisplay: 'Sonnet', tools: ['Bash'], systemPrompt: 'fixture-secret-prompt', color: 'blue', source: 'userSettings', baseDir: '/Users/fixture/.claude', target: '/Users/fixture/.claude/agents/reviewer.md', isActive: true, editable: true }
    if (url.pathname === '/api/agents/reviewer') return Response.json({ agent })
    return Response.json({ availableTools: ['Bash'], activeAgents: [agent], allAgents: [{ ...agent, overriddenBy: 'projectSettings' }] })
  })
  const { claim } = await f.pairNative()
  const read = async (route: string) => (await f.native(route, claim.token)).json()
  expect(await read('/api/connectors')).toEqual({ items: [{
    id: 'feishu', displayName: 'Feishu', description: 'Docs and calendar', category: 'office', transport: 'cli',
    collection: 'services', pluginId: 'office-feishu@haha-connectors', supported: true, installed: true, enabled: true,
    connection: 'needs-auth', status: 'needs-auth', accountLabel: 'fixture-user',
    operation: { kind: 'authenticate', phase: 'waiting-for-browser' },
  }] })
  expect(await read('/api/workflows')).toEqual({ workflows: [{ name: 'ship', description: 'Ship it', whenToUse: 'release', source: 'user' }] })
  const agents = await read('/api/agents?cwd=%2Ffixture')
  expect(agents).toEqual({
    activeAgents: [{ agentType: 'reviewer', description: 'Reviews code', modelDisplay: 'Sonnet', color: 'blue', source: 'userSettings', isActive: true }],
    allAgents: [{ agentType: 'reviewer', description: 'Reviews code', modelDisplay: 'Sonnet', color: 'blue', source: 'userSettings', isActive: true, overriddenBy: 'projectSettings' }],
  })
  expect(await read('/api/agents/reviewer')).toEqual({ agent: { agentType: 'reviewer', description: 'Reviews code', modelDisplay: 'Sonnet', color: 'blue', source: 'userSettings', isActive: true } })
  const text = JSON.stringify([await read('/api/connectors'), await read('/api/workflows'), agents])
  for (const secret of ['authUrl', 'fixture-secret', 'EACCES', '/Users/fixture', 'setupFields', 'homepage', 'packageName', 'systemPrompt', 'filePath', 'availableTools']) expect(text).not.toContain(secret)
})

test('connector actions and details never reach the desktop handler from a phone', async () => {
  const calls: string[] = []
  const f = fixture(async (request, url) => { calls.push(`${request.method} ${url.pathname}`); return Response.json({ items: [] }) })
  const { claim } = await f.pairNative()
  for (const [route, method] of [
    ['/api/connectors/feishu', 'GET'], ['/api/connectors/feishu/authenticate', 'POST'],
    ['/api/workflows/runs', 'GET'], ['/api/workflows/save', 'POST'], ['/api/workflows', 'PUT'], ['/api/mcp', 'GET'],
    ['/api/agents/reviewer/zzz', 'GET'],
  ]) expect((await f.native(route!, claim.token, { method })).status).toBe(403)
  expect((await f.remote('/api/connectors')).status).toBe(401)
  expect(calls).toEqual([])
})

test('paired browsers keep the full agent view while connectors stay projected', async () => {
  const full = { agentType: 'reviewer', systemPrompt: 'visible-to-browser', isActive: true }
  const f = fixture(async (_request, url) => url.pathname === '/api/connectors'
    ? Response.json({ items: [fixtureConnector] })
    : Response.json({ activeAgents: [full], allAgents: [full] }))
  const { cookie } = await f.pair()
  expect(await (await f.remote('/api/agents', undefined, cookie)).json()).toEqual({ activeAgents: [full], allAgents: [full] })
  expect(JSON.stringify(await (await f.remote('/api/connectors', undefined, cookie)).json())).not.toContain('authUrl')
})

describe('paired phone voice input', () => {
  const DESKTOP_ONLY_VOICE_ROUTES: Array<[string, string]> = [
    ['/api/voice/correct', 'POST'],
    ['/api/voice/correct', 'GET'],
    ['/api/voice/vocabulary', 'GET'],
    ['/api/voice/vocabulary/terms', 'POST'],
    ['/api/voice/vocabulary/terms', 'PUT'],
    ['/api/voice/vocabulary/terms?term=Codex', 'DELETE'],
    ['/api/voice/vocabulary/suggestions/dismiss', 'POST'],
    ['/api/voice/vocabulary/history/sources', 'GET'],
    ['/api/voice/vocabulary/history/suggest', 'POST'],
  ]

  function voiceFixture(provider: SpeechProvider) {
    const preferences = memoryPreferencesStore({ language: 'zh' })
    const service = new VoiceService({
      registry: new VoiceProviderRegistry().register(provider),
      preferences,
      // The catalog resolves correction targets; keep it off the real provider index.
      correctionTargets: fakeTargets({ defaultProvider: fakeProviderRecord('fixture-provider') }),
      completeText: async () => ({ ok: true, text: 'never reached from a phone' }),
    })
    const calls: string[] = []
    const f = fixture(async (request, url) => {
      calls.push(`${request.method} ${url.pathname}`)
      return handleVoiceApi(request, url, url.pathname.split('/').filter(Boolean), service)
    })
    return { ...f, preferences, calls }
  }

  test('exposes only exact voice catalog, provider status and transcription routes', () => {
    const allowed = (route: string, method: string) =>
      isPublicBusinessPathAllowed(new URL(route, 'https://fixture.example'), method)
    for (const [route, method] of [
      ['/api/voice/catalog', 'GET'],
      ['/api/voice/providers/sensevoice-local/status', 'GET'],
      ['/api/voice/transcribe', 'POST'],
      ['/api/voice/transcribe?provider=sensevoice-local&language=zh', 'POST'],
    ]) expect(allowed(route!, method!)).toBe(true)
    for (const [route, method] of [
      ['/api/voice/catalog', 'POST'],
      ['/api/voice/catalog/extra', 'GET'],
      ['/api/voice/catalog?extra=true', 'GET'],
      ['/api//voice/catalog', 'GET'],
      ['/api/voice/providers/sensevoice-local/status', 'PUT'],
      ['/api/voice/providers/sensevoice-local/status/extra', 'GET'],
      ['/api/voice/providers/sensevoice-local/status?extra=true', 'GET'],
      ['/api/voice/providers/sensevoice-local/prepare', 'POST'],
      ['/api/voice/providers/sensevoice-local/cancel', 'POST'],
      ['/api/voice/providers/sensevoice-local/assets', 'DELETE'],
      ['/api/voice/preferences', 'GET'],
      ['/api/voice/preferences', 'PUT'],
      ['/api/voice/transcribe', 'GET'],
      ['/api/voice/transcribe/extra', 'POST'],
      ['/api/voice/transcribe?downloadSource=mirror', 'POST'],
      ['/api/voice/transcribe?provider=one&provider=two', 'POST'],
      ['/api/voice/transcribe?language=zh&language=en', 'POST'],
      // AI correction, the vocabulary and history scanning are desktop-only.
      ...DESKTOP_ONLY_VOICE_ROUTES,
    ]) expect(allowed(route!, method!)).toBe(false)
  })

  test('a native bearer reaches the real voice service with unchanged WAV bytes and loses access after revocation', async () => {
    const provider = new FakeProvider({ id: 'sensevoice-local', text: '手机语音结果' })
    const transcribe = spyOn(provider, 'transcribe')
    cleanups.push(() => transcribe.mockRestore())
    const f = voiceFixture(provider)
    const wav = makeWav(0.25)
    wav.set([0, 255, 128, 65], 44)
    const upload = { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav as BodyInit }
    const route = '/api/voice/transcribe?provider=sensevoice-local&language=en'

    expect((await fetch(`${f.base}/api/voice/catalog`)).status).toBe(401)
    expect((await f.native(route, 'native_invalid', upload)).status).toBe(401)
    const { claim } = await f.pairNative()
    expect((await f.native(route, claim.token, {
      ...upload, headers: { ...upload.headers, Origin: 'https://other.example' },
    })).status).toBe(403)
    expect(f.calls).toEqual([])

    const catalog = await f.native('/api/voice/catalog', claim.token)
    expect(catalog.status).toBe(200)
    expect(await catalog.json()).toMatchObject({
      supported: true,
      preferences: { providerId: 'sensevoice-local', language: 'zh' },
      limits: VOICE_LIMITS,
    })
    const status = '/api/voice/providers/sensevoice-local/status'
    expect(await (await f.native(status, claim.token)).json()).toMatchObject({ preparation: { phase: 'unprepared' } })
    provider.installed = true
    expect(await (await f.native(status, claim.token)).json()).toMatchObject({ preparation: { phase: 'ready' } })
    const response = await f.native(route, claim.token, upload)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ text: '手机语音结果', audioSeconds: 0.25, inferenceSeconds: 0.25 })
    expect(transcribe.mock.calls[0]?.[0]).toEqual(wav)
    expect(provider.transcribeCalls).toEqual([{ bytes: wav.byteLength, language: 'en' }])
    expect(f.preferences.current.language).toBe('zh')

    const beforeBlocked = f.calls.length
    for (const [route, method] of [
      ['/api/voice/preferences', 'PUT'],
      ['/api/voice/providers/sensevoice-local/prepare', 'POST'],
      ['/api/voice/providers/sensevoice-local/cancel', 'POST'],
      ['/api/voice/providers/sensevoice-local/assets', 'DELETE'],
      ...DESKTOP_ONLY_VOICE_ROUTES,
    ]) expect((await f.native(route!, claim.token, { method })).status).toBe(403)
    expect(f.calls).toHaveLength(beforeBlocked)
    expect(provider.prepareCalls).toBe(0)
    expect(provider.removeCalls).toBe(0)
    await f.control('revoke', { id: claim.deviceId })
    expect((await f.native('/api/voice/catalog', claim.token)).status).toBe(401)
    expect((await f.native(route, claim.token, upload)).status).toBe(401)
    expect(f.calls).toHaveLength(beforeBlocked)
  })

  test('preserves voice readiness, format, size, language and provider error responses', async () => {
    const provider = new FakeProvider({ id: 'sensevoice-local' })
    const f = voiceFixture(provider)
    const { claim } = await f.pairNative()
    // Early size rejections leave upload bytes unread; isolate each socket so
    // it cannot affect the next error-response assertion.
    const upload = (body: Uint8Array, query = '') => f.native(`/api/voice/transcribe${query}`, claim.token, {
      method: 'POST', headers: { 'Content-Type': 'audio/wav', Connection: 'close' }, body: body as BodyInit,
    })
    const notReady = await upload(makeWav(0.25))
    expect(notReady.status).toBe(409)
    expect(await notReady.json()).toMatchObject({ error: 'voice/not-ready' })
    provider.installed = true
    for (const bytes of [new TextEncoder().encode('compressed audio is not WAV'), new Uint8Array(VOICE_LIMITS.maxAudioBytes + 1)]) {
      const invalid = await upload(bytes)
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ error: 'voice/invalid-audio' })
    }
    expect((await upload(makeWav(0.25), '?language=fr')).status).toBe(400)
    const unknown = await upload(makeWav(0.25), '?provider=missing')
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ error: 'voice/unknown-provider' })
    expect(provider.transcribeCalls).toEqual([])
    provider.transcribeError = new Error('fixture recognizer failed')
    const failed = await upload(makeWav(0.25))
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({ error: 'voice/failed' })
  })

  test('passes cancellation from the authenticated gateway Request to the transcription provider', async () => {
    const entered = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    let providerSignal: AbortSignal | undefined
    const provider: SpeechProvider = {
      info: { id: 'sensevoice-local', name: 'Fixture', location: 'local', languages: ['auto', 'zh'] },
      transcribe: async (_wav, _options, signal) => {
        providerSignal = signal
        entered.resolve()
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            cancelled.resolve()
            reject(signal.reason)
          }, { once: true })
        })
      },
    }
    const f = voiceFixture(provider)
    const { claim } = await f.pairNative()
    const controller = new AbortController()
    const request = new Request(`${f.base}/api/voice/transcribe`, {
      method: 'POST',
      headers: {
        Origin: 'https://fixture.trycloudflare.com',
        Authorization: `Bearer ${claim.token}`,
        'Content-Type': 'audio/wav',
      },
      body: makeWav(0.25) as BodyInit,
      signal: controller.signal,
    })
    // Pin Request.signal forwarding separately from the binary HTTP round-trip.
    const response = f.service.fetch(request, {} as never)
    try {
      await entered.promise
      controller.abort(new VoiceServiceError('voice/failed', 'Fixture transcription cancelled'))
      await cancelled.promise
      expect(providerSignal).toBe(request.signal)
      expect(providerSignal?.aborted).toBe(true)
      expect((await response)?.status).toBe(500)
    } finally {
      controller.abort()
    }
  }, 5000)
})

describe('resumable session streams through the gateway', () => {
  const STREAM = 'GGGGGGGGGGGGGGGGGGGGGG'
  function streamFixture() {
    const opened: SessionConnection[] = []
    const closed: number[] = []
    const handler = createResumableSocketHandler({
      open(ws) { opened.push(ws); ws.send('{"type":"connected"}') },
      message() {},
      close(_ws, code) { closed.push(code) },
    }, { epoch: 'gateway-epoch' })
    const f = fixture(undefined, undefined, undefined, {
      websocket: handler,
      terminateDeviceStreams: id => handler.terminateIdentity(id),
    })
    return { f, opened, closed, handler }
  }
  async function connect(base: string, token: string, query: string) {
    const ws = new BunSocket(base.replace('http:', 'ws:') + `/ws/fixture?${query}`, { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${token}` } })
    cleanups.push(() => ws.close())
    const frames: Record<string, unknown>[] = []
    ws.onmessage = event => frames.push(JSON.parse(String(event.data)))
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject })
    await Bun.sleep(10)
    return { ws, frames }
  }
  const closedCode = (ws: WebSocket) => new Promise<number>(resolve => {
    if (ws.readyState === WebSocket.CLOSED) resolve(-1)
    ws.onclose = event => resolve(event.code)
  })

  test('revoking a device ends its streams, including one whose socket is already gone', async () => {
    const { f, closed, handler } = streamFixture()
    const { claim, pending } = await f.pairNative()
    const { ws, frames } = await connect(f.base, claim.token, `stream=${STREAM}`)
    expect(frames[0]).toMatchObject({ type: 'stream_attached', resumed: false })
    const gone = closedCode(ws)
    ws.close()
    await gone
    await Bun.sleep(10)
    expect(closed).toEqual([])
    expect(handler.streamCount).toBe(1)
    await f.control('revoke', { id: pending.id })
    expect(closed).toEqual([1008])
    expect(handler.streamCount).toBe(0)
  })

  test('a resume the server cannot honor is refused on that socket, without opening a session', async () => {
    const { f, opened, handler } = streamFixture()
    const { claim } = await f.pairNative()
    const ws = new BunSocket(f.base.replace('http:', 'ws:') + `/ws/fixture?stream=${STREAM}&ack=3&epoch=gateway-epoch`, { headers: { Origin: 'https://fixture.trycloudflare.com', Authorization: `Bearer ${claim.token}` } })
    cleanups.push(() => ws.close())
    const frames: Record<string, unknown>[] = []
    ws.onmessage = event => frames.push(JSON.parse(String(event.data)))
    const closed = await new Promise<{ code: number; reason: string }>(resolve => { ws.onclose = event => resolve({ code: event.code, reason: event.reason }) })
    expect(closed).toEqual({ code: 4001, reason: 'Stream not resumable' })
    expect(frames).toEqual([{ type: 'stream_attached', v: 1, stream: STREAM, epoch: 'gateway-epoch', resumed: false, reason: 'expired', cack: 0, next: 1, last: 0 }])
    expect(opened).toHaveLength(0)
    expect(handler.streamCount).toBe(0)
  })

  test('a tunnel restart keeps the stream resumable; a user disable ends it', async () => {
    const { f, opened, closed, handler } = streamFixture()
    const { claim } = await f.pairNative()
    const first = await connect(f.base, claim.token, `stream=${STREAM}`)
    const port = f.service.status().port!
    const restarted = closedCode(first.ws)
    await f.control('disable', { reason: 'restart' })
    expect(await restarted).toBe(1012)
    await Bun.sleep(10)
    expect(closed).toEqual([])
    f.service.enable('https://fixture.trycloudflare.com', port)
    const second = await connect(f.base, claim.token, `stream=${STREAM}&ack=1&epoch=gateway-epoch`)
    expect(second.frames[0]).toMatchObject({ type: 'stream_attached', resumed: true, next: 2 })
    expect(opened).toHaveLength(1)
    const ended = closedCode(second.ws)
    await f.control('disable')
    expect(await ended).toBe(1012)
    await Bun.sleep(10)
    expect(closed).toEqual([1012])
    expect(handler.streamCount).toBe(0)
  })
})
