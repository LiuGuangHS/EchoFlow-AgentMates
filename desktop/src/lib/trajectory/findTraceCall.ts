import type { TraceCallRecord } from '../../types/trace'
import type { TraceCallsNear, TrajectoryRow } from '../../types/trajectory'

export type TraceCallsNearLoader = (from: string, to: string) => Promise<TraceCallsNear>
type TraceScope = { agentId?: string; sessionId?: string }
type ScopedTraceCall = TraceCallRecord & TraceScope & { requestId?: string }

export type TraceCallLookup =
  | { status: 'matched'; call: TraceCallRecord; exact: boolean; revisionKey?: string; at?: string }
  /** Captures exist for the session, but none explains this response. */
  | { status: 'unmatched' }
  /** The session has no capture at all (capture was off while it ran). */
  | { status: 'uncaptured' }

function timeOf(value: string | undefined | null): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** Slack for clock skew between the capture writer and the transcript writer. */
const START_SLACK_MS = 2_000
const END_SLACK_MS = 30_000
/** How far before the first response block a request may have started when its start is unknown. */
const UNKNOWN_START_LOOKBACK_MS = 10 * 60_000

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value && !/redacted/i.test(value) ? value : undefined
}

function identityOf(call: ScopedTraceCall) {
  const owners = [call.agentId, call.metadata?.agentId].map(value => identifier(value)?.replace(/^agent-/, ''))
  const ids = [identifier(call.requestId), identifier(call.metadata?.requestId)]
  for (const [name, value] of Object.entries(call.response?.headers ?? {})) {
    if (/^(x-)?request-id$/i.test(name)) ids.push(identifier(value))
  }
  const requestId = ids.find(Boolean)
  const owner = owners.find(Boolean)
  if (ids.some(id => id && id !== requestId) || owners.some(id => id && id !== owner)) return null
  return { requestId, owner }
}

function candidateFor(call: ScopedTraceCall, row: TrajectoryRow, scope: TraceScope) {
  if (scope.sessionId && call.sessionId !== scope.sessionId) return null
  const identity = identityOf(call)
  if (!identity) return null
  const { owner, requestId } = identity
  const agentId = scope.agentId?.replace(/^agent-/, '')
  const agentSource = call.querySource?.startsWith('agent:') || call.querySource === 'workflow_agent'
  if (owner && owner !== agentId) return null
  if (call.querySource && Boolean(agentId) !== agentSource) return null
  if (!agentSource && call.querySource && call.querySource !== 'sdk' && !/^repl_main_thread(:|$)/.test(call.querySource)) return null
  // A transcript-local id is generated when the SDK received no request-id.
  // It cannot be compared to a gateway's independent upstream x-request-id.
  const expected = identifier(row.requestId)
  const exact = !!expected && expected === requestId
  if (expected && requestId && !exact) {
    if (call.source !== 'proxy' || !expected.startsWith('local:') || requestId.startsWith('local:')) return null
  }
  const responseStart = timeOf(row.ts)
  const responseEnd = timeOf(row.endTs ?? row.ts)
  const requestStart = timeOf(row.startTs) ?? (responseStart === null ? null : responseStart - UNKNOWN_START_LOOKBACK_MS)
  const startedAt = timeOf(call.startedAt)
  if (responseStart === null || responseEnd === null || requestStart === null || startedAt === null) return null
  if (startedAt < requestStart - START_SLACK_MS || startedAt > responseStart + START_SLACK_MS) return null
  const completedAt = timeOf(call.completedAt) ?? (call.durationMs == null ? null : startedAt + call.durationMs)
  if (completedAt !== null) {
    if (completedAt > responseEnd + END_SLACK_MS) return null
    if (!exact && completedAt < responseStart - START_SLACK_MS) return null
  }
  return { call, ...identity, exact, agentSource, distance: Math.abs((completedAt ?? startedAt) - responseEnd) }
}

/** Relative timing is useful for comparison, but cannot resolve an identity tie. */
export function scoreTraceCall(call: ScopedTraceCall, row: TrajectoryRow, scope: TraceScope = {}): number | null {
  const candidate = candidateFor(call, row, scope)
  if (!candidate) return null
  let score = candidate.distance
  if (row.model && call.model && row.model !== call.model) score += 60_000
  if (call.status === 'error') score += 30_000
  let rank = row.requestId && !candidate.exact ? 3 : 0
  if (scope.agentId && !candidate.owner) rank += candidate.agentSource ? 1 : 2
  return rank + score / (score + 1)
}

/** A stale byte locator may resolve to a different revision of the same id. */
export function matchesTraceDetail(shell: TraceCallRecord, full: TraceCallRecord, row: TrajectoryRow, scope: TraceScope): boolean {
  const identity = identityOf(shell)
  const candidate = candidateFor(full, row, scope)
  if (!identity || !candidate) return false
  return full.id === shell.id && full.sessionId === shell.sessionId &&
    full.source === shell.source && full.startedAt === shell.startedAt &&
    (!shell.completedAt || full.completedAt === shell.completedAt) &&
    (!shell.model || full.model === shell.model) &&
    (!shell.querySource || full.querySource === shell.querySource) &&
    (!identity.requestId || candidate.requestId === identity.requestId) &&
    (!identity.owner || candidate.owner === identity.owner)
}

/**
 * Find the captured call behind an assistant row. The capture is located by
 * time on the server (through its index), so this costs one request however
 * large the capture file is.
 */
export async function findTraceCallForRow(row: TrajectoryRow, loadNear: TraceCallsNearLoader, scope: TraceScope = {}): Promise<TraceCallLookup> {
  const responseStart = timeOf(row.ts)
  if (responseStart === null) return { status: 'unmatched' }
  const requestStart = timeOf(row.startTs) ?? responseStart - UNKNOWN_START_LOOKBACK_MS
  const from = new Date(requestStart - START_SLACK_MS).toISOString()
  const to = new Date(responseStart + START_SLACK_MS).toISOString()
  const near = await loadNear(from, to)
  if (!near.captured) return { status: 'uncaptured' }
  const candidates = near.calls.map(call => candidateFor(call, row, scope)).filter(candidate => candidate !== null)
  const exact = candidates.filter(candidate => candidate.exact)
  if (near.limited && !exact.length) return { status: 'unmatched' }
  // Overlapping rounds can finish in either order. Only a unique request id,
  // a unique owner, or a single remaining legacy candidate can identify one.
  const owned = candidates.filter(candidate => candidate.owner)
  const matches = exact.length ? exact : owned.length ? owned : candidates
  if (matches.length !== 1) return { status: 'unmatched' }
  const match = matches[0]!
  // A window containing request ids but missing this one cannot establish
  // that its anonymous neighbor is the requested exchange.
  if (!match.requestId && identifier(row.requestId) && near.calls.some(call => identityOf(call)?.requestId)) {
    return { status: 'unmatched' }
  }
  return { status: 'matched', call: match.call, exact: match.exact, revisionKey: near.revisionToken, at: near.locs?.[match.call.id] }
}
