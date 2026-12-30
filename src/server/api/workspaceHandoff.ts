import {
  handoffRoute, isHandoffKey, isHandoffSubmission, isPhoneHandoffRoute, isPrepareHandoff,
} from '../../shared/workspaceHandoff.js'
import { isLocalAccessAuthorized } from '../localAccessAuth.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'
import type { HandoffOwner } from '../services/workspaceHandoff.js'

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const invalid = () => json({ error: 'INVALID_HANDOFF' }, 400)
const denied = () => json({ error: 'HANDOFF_FORBIDDEN' }, 403)
const stale = () => json({ error: 'HANDOFF_STALE' }, 409)

async function readBody(req: Request): Promise<unknown> {
  const limit = 8192
  if (!req.body || Number(req.headers.get('content-length')) > limit) return
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        return
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return
  } finally {
    reader.releaseLock()
  }
}

export async function handleWorkspaceHandoffApi(req: Request, url: URL, context: ApiRequestContext) {
  const service = context.workspaceHandoff
  if (!service || url.search || req.signal.aborted) return denied()
  const path = url.pathname
  try {
    if (isPhoneHandoffRoute(req.method, path)) {
      // Only the authenticating listener can furnish a revocable authorization generation.
      const { deviceSignal, remoteDeviceId, remoteDeviceExpiresAt } = context
      if (!context.remoteBrowser || context.localTrustedRequest || !deviceSignal || deviceSignal.aborted ||
          (remoteDeviceId && !(remoteDeviceExpiresAt && remoteDeviceExpiresAt > Date.now()))) return denied()
      const owner: HandoffOwner = { signal: deviceSignal, deviceId: remoteDeviceId, expiresAt: remoteDeviceExpiresAt }
      const body = await readBody(req)
      if (req.signal.aborted || deviceSignal.aborted) return denied()
      if (path === handoffRoute + '/prepare') {
        if (!isPrepareHandoff(body)) return invalid()
        const ticket = await service.prepare(body, owner, req.signal)
        return ticket ? json(ticket) : stale()
      }
      if (!isHandoffSubmission(body)) return invalid()
      return await service.submit(body, owner, req.signal) ? json({ sent: true }) : stale()
    }

    if (!context.localTrustedRequest || context.remoteBrowser || context.remoteDeviceId ||
        !isLocalAccessAuthorized(req)) return denied()
    if (path === handoffRoute + '/inbox' && req.method === 'GET') return json({ pending: service.peek() })
    if (req.method !== 'POST' || ![handoffRoute + '/open', handoffRoute + '/dismiss'].includes(path)) return invalid()
    const key = await readBody(req)
    if (!isHandoffKey(key)) return invalid()
    const result = await service.take(key, path === handoffRoute + '/open', req.signal)
    return result ? json(result) : stale()
  } catch {
    // Paths, Git errors and transcript metadata stay on the computer.
    return stale()
  }
}
