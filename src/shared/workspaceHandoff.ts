import { isPhoneWorkspaceFile, isPhoneWorkspaceSession } from './phoneWorkspace'

export const handoffRoute = '/api/workspace-handoff'
export const maxHandoffLine = 1_000_000
export const maxHandoffHistoryPages = 32

/** Count source lines without allocating an array of every line in the preview. */
export function handoffLineCount(content: string) {
  let count = 0
  let start = 0
  while (start < content.length && count < maxHandoffLine) {
    count++
    const end = content.indexOf('\n', start)
    if (end < 0) break
    start = end + 1
  }
  return count
}

/** Only older clipped previews need the prefix-and-size fallback. */
export async function handoffFileVersion(content: string, size?: number, version?: string) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(content)
  if (size !== undefined && size > bytes.length && version !== undefined) return version
  const input = size !== undefined && size !== bytes.length ? encoder.encode(size + '\0' + content) : bytes
  const digest = await crypto.subtle.digest('SHA-256', input)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** A navigation reference only. The computer owns the session, review and file. */
export type HandoffTarget =
  | { kind: 'session' }
  | { kind: 'message'; messageId: string }
  | { kind: 'file'; path: string; line: number; version?: string }
  | { kind: 'review'; snapshot: string }

export type PrepareHandoff = { sessionId: string; review: boolean }
export type HandoffKey = { hostId: string; id: string }
export type HandoffTicket = HandoffKey & { sessionId: string; expiresAt: number; snapshot?: string }
export type HandoffSubmission = HandoffKey & { sessionId: string; target: HandoffTarget }
export type WorkspaceHandoff = HandoffSubmission & { expiresAt: number }

export function isPhoneHandoffRoute(method: string, path: string) {
  return method === 'POST' && (path === handoffRoute || path === handoffRoute + '/prepare')
}

function fields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function snapshot(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{64})(?::[a-f0-9]{64})?$/.test(value)
}

export function isHandoffTarget(sessionId: string, value: unknown): value is HandoffTarget {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false
  switch (value.kind) {
    case 'session':
      return fields(value, 'kind')
    case 'message':
      return fields(value, 'kind', 'messageId') && isPhoneWorkspaceSession(value.messageId)
    case 'file':
      return (fields(value, 'kind', 'path', 'line') ||
        (fields(value, 'kind', 'path', 'line', 'version') && typeof value.version === 'string' &&
          /^[a-f0-9]{64}$/.test(value.version))) && typeof value.path === 'string' &&
        isPhoneWorkspaceFile(sessionId, value.path) && value.path.length <= 1024 &&
        !/[\u202a-\u202e\u2066-\u2069]/.test(value.path) &&
        typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 1 && value.line <= maxHandoffLine
    case 'review':
      return fields(value, 'kind', 'snapshot') && snapshot(value.snapshot)
    default:
      return false
  }
}

export function isPrepareHandoff(value: unknown): value is PrepareHandoff {
  return fields(value, 'sessionId', 'review') && isPhoneWorkspaceSession(value.sessionId) && typeof value.review === 'boolean'
}

function validKey(value: Record<string, unknown>) {
  return isPhoneWorkspaceSession(value.id) && isPhoneWorkspaceSession(value.hostId)
}

export function isHandoffKey(value: unknown): value is HandoffKey {
  return fields(value, 'hostId', 'id') && validKey(value)
}

export function isHandoffTicket(value: unknown): value is HandoffTicket {
  return (fields(value, 'hostId', 'id', 'sessionId', 'expiresAt') ||
    (fields(value, 'hostId', 'id', 'sessionId', 'expiresAt', 'snapshot') && snapshot(value.snapshot))) &&
    validKey(value) && isPhoneWorkspaceSession(value.sessionId) && Number.isSafeInteger(value.expiresAt)
}

function validSubmission(value: Record<string, unknown>) {
  return validKey(value) && isPhoneWorkspaceSession(value.sessionId) && isHandoffTarget(value.sessionId, value.target)
}

export function isHandoffSubmission(value: unknown): value is HandoffSubmission {
  return fields(value, 'hostId', 'id', 'sessionId', 'target') && validSubmission(value)
}

export function isWorkspaceHandoff(value: unknown): value is WorkspaceHandoff {
  return fields(value, 'hostId', 'id', 'sessionId', 'target', 'expiresAt') &&
    validSubmission(value) && Number.isSafeInteger(value.expiresAt)
}

export function matchesTicket(ticket: HandoffTicket, request: HandoffSubmission) {
  return ticket.id === request.id && ticket.hostId === request.hostId && ticket.sessionId === request.sessionId &&
    ticket.snapshot === (request.target.kind === 'review' ? request.target.snapshot : undefined)
}
