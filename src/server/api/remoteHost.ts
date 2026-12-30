import { homedir } from 'node:os'
import { z } from 'zod/v4'
import { isLocalAccessAuthorized } from '../localAccessAuth.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'
import { remoteHostDiagnostics, remoteHostIdentity } from '../services/remoteHostDiagnostics.js'
import { remoteImRequest } from '../services/remoteHostIm.js'
import type { StandaloneIm } from '../services/standaloneIm.js'
import {
  REMOTE_HOST_HEADER, REMOTE_HOST_PROTOCOL, REMOTE_PROTOCOL_HEADER, SYNC_CATALOG_HEADER, watchRemoteExpiry,
  type RemoteHostGrant, type RemoteHostHello,
} from '../services/remoteHostProtocol.js'

const prefix = '/api/remote-host'
export type RemoteHostAccess = { signal: AbortSignal }
const imActions = new Map<string, 'start' | 'stop' | 'restart' | 'select' | 'reconnect'>([
  ['/im/start', 'start'], ['/im/stop', 'stop'], ['/im/restart', 'restart'], ['/im/select', 'select'],
  ['/im/reconnect', 'reconnect'],
])
const actions = new Set<string>(['/login/start', '/login/complete', '/login/cancel', ...imActions.keys(), '/sync/preview', '/sync/apply'])
const permission = z.strictObject({
  deviceId: z.string().min(1).max(128), grant: z.enum(['login', 'im', 'extensions']), enabled: z.boolean(),
})

export function isRemoteHostRoute(url: URL, method: string) {
  if (url.search || !url.pathname.startsWith(prefix)) return false
  const path = url.pathname.slice(prefix.length)
  return method === 'GET' ? path === '' || path === '/im' || path === '/workspace' : method === 'POST' && actions.has(path)
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
const denied = () => json({ error: 'Host capability unavailable' }, 403)
const hostVersion = () => process.env.APP_VERSION || '999.0.0-local'
const hostChanged = () => json({ error: 'Host changed' }, 409)

type Device = {
  signal: AbortSignal
  lifetime: AbortController
  expiresAt: number
  grants: Map<RemoteHostGrant, AbortController>
  sync?: { signal: AbortSignal; check: () => boolean }
}

async function body(request: Request, limit = 16 * 1024): Promise<unknown> {
  if (!request.body || Number(request.headers.get('content-length')) > limit) throw new Error()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error()
      }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createRemoteHostApi(deps: {
  identity?: () => string
  diagnostics?: typeof remoteHostDiagnostics
  im?: typeof remoteImRequest
  standaloneIm?: StandaloneIm
  skillRecovery?: () => Promise<void> | undefined
} = {}) {
  const devices = new Map<string, Device>()
  const identity = deps.identity ?? remoteHostIdentity
  let handleLogin: ReturnType<typeof import('../services/remoteHostLogin.js').createRemoteLogin> | undefined
  let diagnostics: { expires: number; result: ReturnType<typeof remoteHostDiagnostics> } | undefined

  function remember(id: string, expiresAt: number, signal: AbortSignal) {
    const before = devices.get(id)
    if (before?.signal === signal && before.expiresAt === expiresAt) return before
    before?.lifetime.abort()
    const lifetime = new AbortController()
    const device: Device = { signal, lifetime, expiresAt, grants: new Map() }
    devices.set(id, device)
    const revoke = () => lifetime.abort()
    signal.addEventListener('abort', revoke, { once: true })
    const stopTimer = watchRemoteExpiry(expiresAt, revoke)
    lifetime.signal.addEventListener('abort', () => {
      stopTimer()
      signal.removeEventListener('abort', revoke)
      if (devices.get(id) === device) devices.delete(id)
      for (const grant of device.grants.values()) grant.abort()
    }, { once: true })
    return device
  }

  async function local(request: Request, path: string) {
    if (!isLocalAccessAuthorized(request)) return denied()
    if (path === '/sync/export' && request.method === 'GET') {
      await deps.skillRecovery?.()
      const { exportRemoteSync, exportSyncPage } = await import('../services/remoteHostSync.js')
      const cursor = request.headers.get(SYNC_CATALOG_HEADER)
      if (cursor === null) return json({ items: await exportRemoteSync(request.signal) })
      return json(await exportSyncPage(cursor, request.signal))
    }
    if (path === '/sync/skill-export' && request.method === 'POST') {
      const selection = z.strictObject({
        name: z.string().min(1).max(100), confirmed: z.literal(true),
        digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      })
      const { name, confirmed, digest } = selection.parse(await body(request))
      await deps.skillRecovery?.()
      const { exportSkillBundle, readSkillDocument } = await import('../services/remoteHostSkillSync.js')
      if (digest) {
        const file = await readSkillDocument(name, request.signal)
        if (file?.digest !== digest) return json({ changed: true })
        return json({ item: { kind: 'skill', name, data: file.text } })
      }
      return json({ items: await exportSkillBundle(name, confirmed, request.signal) })
    }
    if (path !== '/grants' || !['GET', 'PUT'].includes(request.method)) return denied()
    if (request.method === 'PUT') {
      const { deviceId, grant, enabled } = permission.parse(await body(request))
      const device = devices.get(deviceId)
      if (!device || device.signal.aborted || device.expiresAt <= Date.now()) return denied()
      if (enabled) {
        if (!device.grants.has(grant)) device.grants.set(grant, new AbortController())
      } else {
        device.grants.get(grant)?.abort()
        device.grants.delete(grant)
      }
    }
    return json({ devices: [...devices].filter(([, item]) => item.expiresAt > Date.now())
      .map(([id, item]) => ({ id, grants: [...item.grants.keys()] })) })
  }

  return async function handle(request: Request, url: URL, context: ApiRequestContext = {}) {
    try {
      if (!url.pathname.startsWith(prefix) || url.search || request.signal.aborted) return denied()
      const path = url.pathname.slice(prefix.length)
      if (!context.remoteBrowser && !context.remoteDeviceId) return await local(request, path)
      const { remoteDeviceId: id, remoteDeviceExpiresAt: expiresAt, remoteHostAccess: access } = context
      if (!context.remoteBrowser || !id || !expiresAt || expiresAt <= Date.now() || !access || access.signal.aborted ||
          !/^Bearer native_[\w-]{43}$/i.test(request.headers.get('Authorization') ?? '') ||
          !isRemoteHostRoute(url, request.method)) return denied()
      if (request.headers.get(REMOTE_PROTOCOL_HEADER) !== String(REMOTE_HOST_PROTOCOL)) {
        return json({ error: 'Unsupported host protocol', protocol: REMOTE_HOST_PROTOCOL }, 426)
      }
      const hostId = identity()
      const version = hostVersion()
      const requested = request.headers.get(REMOTE_HOST_HEADER)
      if (requested !== hostId && (path || requested !== null)) return hostChanged()
      if (!path) {
        const device = remember(id, expiresAt, access.signal)
        if (!diagnostics || diagnostics.expires < Date.now()) {
          diagnostics = { expires: Date.now() + 60_000, result: (deps.diagnostics ?? remoteHostDiagnostics)() }
        }
        const status = await diagnostics.result
        if (devices.get(id) !== device || expiresAt <= Date.now() || request.signal.aborted) return denied()
        device.sync?.check()
        const extensions = device.grants.has('extensions')
        return json({
          protocol: REMOTE_HOST_PROTOCOL, hostId, deviceId: id, expiresAt,
          version, platform: process.platform, directory: homedir(),
          capabilities: {
            projects: true, git: true, browser: true, settings: true, localRuntimeControl: false,
            login: device.grants.has('login'), extensions,
            ...(extensions && { mcpAddRollback: true, skillVersionBinding: true }),
            im: device.grants.has('im') && Boolean(deps.standaloneIm || deps.im || process.connected && process.send),
            ...(device.grants.has('im') && deps.standaloneIm && { imControl: true, imSelection: true, imReconnect: true }),
          },
          diagnostics: status,
        } satisfies RemoteHostHello)
      }
      const device = devices.get(id)
      if (!device || device.signal !== access.signal || device.expiresAt !== expiresAt) return denied()
      const active = AbortSignal.any([request.signal, device.lifetime.signal])
      if (path === '/workspace') {
        const { sessionService } = await import('../services/sessionService.js')
        const { inspectRemoteWorkspace } = await import('../services/remoteHostWorkspace.js')
        return json(await inspectRemoteWorkspace(sessionService, active))
      }
      if (path.startsWith('/sync/')) {
        // Capture the grant before waiting. Re-approval cannot authorize a stale request.
        const extensions = device.grants.get('extensions')?.signal
        const sameTarget = () => devices.get(id) === device && expiresAt > Date.now() &&
          hostId === identity() && version === hostVersion()
        const input = await body(request, 2 * 1024 * 1024)
        const item = input && typeof input === 'object' && 'kind' in input ? input : undefined
        const mcp = item?.kind === 'mcp'
        if (item?.kind === 'skill') await deps.skillRecovery?.()
        if (mcp) {
          if (!extensions || extensions.aborted || 'scope' in item) return denied()
          const data = 'data' in item ? item.data : undefined
          if (data && typeof data === 'object' && ('action' in data || 'scope' in data) &&
              (!('scope' in data) || data.scope !== 'user')) return denied()
        }
        // Skill chunks and rollback receipts share the MCP grant's target lifetime.
        let sync: Device['sync']
        if ((mcp || item?.kind === 'skill') && extensions && !extensions.aborted) {
          const { createMcpSyncGrant } = await import('../services/remoteHostMcpSync.js')
          if (extensions.aborted || active.aborted || expiresAt <= Date.now()) return denied()
          if (!sameTarget()) return hostChanged()
          if (!device.sync?.check()) device.sync = createMcpSyncGrant(extensions, sameTarget)
          sync = device.sync
        }
        const { applyRemoteSync } = await import('../services/remoteHostSync.js')
        const result = await applyRemoteSync(path === '/sync/apply', input, active, sync?.signal, sync?.check ?? sameTarget)
        return mcp && sync?.signal.aborted ? denied() : json(result)
      }
      const login = path.startsWith('/login/')
      const grant = device.grants.get(login ? 'login' : 'im')
      if (!grant || grant.signal.aborted) return denied()
      const signal = AbortSignal.any([active, grant.signal])
      if (login) {
        const input = await body(request)
        const { createRemoteLogin } = await import('../services/remoteHostLogin.js')
        signal.throwIfAborted()
        handleLogin ??= createRemoteLogin()
        return json(await handleLogin(path, input, id, grant.signal, signal))
      }
      const action = path === '/im' ? 'status' : imActions.get(path)
      if (!action || (!deps.standaloneIm && action !== 'status' && action !== 'restart')) return denied()
      let confirmed = false
      try {
        let target: string | string[] | undefined
        if (action === 'select') {
          target = z.strictObject({ platforms: z.array(z.string()) }).parse(await body(request)).platforms
        } else if (action === 'reconnect') {
          target = z.strictObject({ platform: z.string() }).parse(await body(request)).platform
        } else if (action !== 'status' && (deps.standaloneIm || request.body)) {
          z.strictObject({}).parse(await body(request))
        }
        if (signal.aborted) return denied()
        const result = deps.standaloneIm
          ? await deps.standaloneIm.request(action, signal, target)
          : await (deps.im ?? remoteImRequest)(action === 'status' ? 'status' : 'restart', signal)
        if (signal.aborted) return denied()
        confirmed = true
        return json(result)
      } catch (error) {
        if (signal.aborted) return denied()
        throw error
      } finally {
        console.error(JSON.stringify({ event: 'remote-im', deviceId: id, action, confirmed }))
      }
    } catch {
      return json({ error: 'Host request failed' }, 400)
    }
  }
}
