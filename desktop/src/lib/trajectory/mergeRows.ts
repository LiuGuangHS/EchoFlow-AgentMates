import type { TrajectoryLoc, TrajectoryRow, TrajectoryUsage } from '../../types/trajectory'

function mergeLoc(a: TrajectoryLoc[], b: TrajectoryLoc[]): TrajectoryLoc[] {
  if (!b.length) return a
  if (!a.length) return b
  const byStart = new Map<number, TrajectoryLoc>()
  for (const loc of a) byStart.set(loc[0], loc)
  let added = false
  for (const loc of b) {
    if (!byStart.has(loc[0])) {
      byStart.set(loc[0], loc)
      added = true
    }
  }
  if (!added) return a
  return [...byStart.values()].sort((x, y) => x[0] - y[0])
}

function earlier(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return a <= b ? a : b
}

function later(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return a >= b ? a : b
}

/**
 * Desktop transcripts write the final usage only on the last block line of a
 * response (earlier lines carry 0), so whichever piece arrived first may hold
 * the zeros. Usage only ever grows within one response: take the max.
 */
function maxUsage(a: TrajectoryUsage | undefined, b: TrajectoryUsage | undefined): TrajectoryUsage | undefined {
  if (!a) return b
  if (!b) return a
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cacheRead: Math.max(a.cacheRead, b.cacheRead),
    cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
  }
}

function minTurn(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}

/**
 * Merge two pieces of the same row. The server emits a piece per page/append
 * (an assistant message split by a page boundary, a tool_result that lands
 * after its tool_use was already delivered); merging must be idempotent so a
 * re-delivered piece changes nothing.
 */
export function mergeRowPieces(a: TrajectoryRow, b: TrajectoryRow): TrajectoryRow {
  // A result can have a missing or earlier timestamp. Its call owns the start.
  const first = a.kind === 'tool' && Boolean(a.toolName) !== Boolean(b.toolName)
    ? (a.toolName ? a : b)
    : (a.ts <= b.ts ? a : b)
  const second = first === a ? b : a
  const agent = a.agentId && (!a.agentIdFromMetadata || !b.agentId) ? a : b
  const loc = mergeLoc(a.loc, b.loc)
  const merged: TrajectoryRow = {
    ...second,
    ...first,
    turn: minTurn(a.turn, b.turn),
    ts: first.ts,
    endTs: later(later(a.endTs, b.endTs), second.ts > first.ts ? second.ts : undefined),
    loc,
    preview: first.preview || second.preview,
    partial: Boolean(a.partial && b.partial) || undefined,
    isError: a.isError || b.isError || undefined,
    toolName: a.toolName ?? b.toolName,
    toolUseId: a.toolUseId ?? b.toolUseId,
    parentId: a.parentId ?? b.parentId,
    inputPreview: a.inputPreview ?? b.inputPreview,
    inputSummary: a.inputSummary ?? b.inputSummary,
    resultPreview: a.resultPreview ?? b.resultPreview,
    resultTs: a.resultTs ?? b.resultTs,
    resultOmittedBytes: a.resultOmittedBytes ?? b.resultOmittedBytes,
    agentId: agent.agentId,
    agentIdFromMetadata: agent.agentIdFromMetadata,
    model: a.model ?? b.model,
    requestId: a.requestId ?? b.requestId,
    durationMs: first.durationMs ?? second.durationMs,
    usage: maxUsage(a.usage, b.usage),
    startTs: earlier(a.startTs, b.startTs),
    toolOnly: a.toolOnly === undefined ? b.toolOnly : b.toolOnly === undefined ? a.toolOnly : a.toolOnly && b.toolOnly,
    hasThinking: a.hasThinking || b.hasThinking || undefined,
    stopReason: second.stopReason ?? first.stopReason,
  }
  if (merged.kind === 'assistant' && merged.isError) {
    delete merged.ttftMs
    delete merged.durationMs
    delete merged.tokensPerSecond
  }
  // A call-only digest cannot validate a source-free receipt on another
  // page. Keep its original t: detail link, including after later id reuse.
  if (merged.kind === 'tool' && (!a.toolCallId || !b.toolCallId)) delete merged.toolCallId
  return merged
}

/** A t: link stays usable until any loaded piece proves that it is ambiguous. */
function scopedToolIds(current: ReadonlyMap<string, TrajectoryRow>, incoming: readonly TrajectoryRow[]) {
  const scoped = new Set<string>()
  if (!incoming.some(row => row.toolCallId)) return scoped
  const first = new Map<string, TrajectoryRow>()
  const visit = (row: TrajectoryRow) => {
    if (row.kind !== 'tool' || (!row.toolCallId && !row.toolName)) return
    if (row.id === row.toolCallId) scoped.add(row.id)
    // Phone summaries omit toolUseId. Their singleton link is still comparable.
    const link = row.toolUseId ? `t:${row.toolUseId}` : row.id
    const previous = first.get(link)
    if (!previous) {
      first.set(link, row)
      return
    }
    if (previous.toolCallId === row.toolCallId) return
    // A legacy pair can be replayed as its original call-only piece.
    if ((!previous.toolCallId || !row.toolCallId) && previous.loc[0]?.[0] === row.loc[0]?.[0]) return
    scoped.add(previous.toolCallId ?? previous.id)
    scoped.add(row.toolCallId ?? row.id)
  }
  current.forEach(visit)
  incoming.forEach(visit)
  return scoped
}

function scopeTool(row: TrajectoryRow, scoped: ReadonlySet<string>): TrajectoryRow {
  const id = row.toolCallId ?? row.id
  if (!scoped.has(id) || (row.id === id && !row.agentIdFromMetadata)) return row
  const copy = { ...row, id }
  if (copy.agentIdFromMetadata) {
    delete copy.agentId
    delete copy.agentIdFromMetadata
  }
  return copy
}

/** Returns a new map with `incoming` merged by id; `current` is not mutated. */
export function mergeRows(current: ReadonlyMap<string, TrajectoryRow>, incoming: readonly TrajectoryRow[]): Map<string, TrajectoryRow> {
  const scoped = scopedToolIds(current, incoming)
  const next = new Map<string, TrajectoryRow>()
  for (const previous of current.values()) {
    const row = scopeTool(previous, scoped)
    next.set(row.id, row)
  }
  // Each page may start with a different request for the same message id.
  // Preserve the first loaded id and remap its siblings and their tool links.
  const parents = new Map<string, string>()
  for (const piece of incoming) {
    let row = scopeTool(piece, scoped)
    if (piece.kind === 'assistant' && piece.messageId) {
      const base = `a:${piece.messageId}`
      const previous = next.get(base)
      const id = previous && previous.requestId !== piece.requestId
        ? `r:${JSON.stringify([piece.messageId, piece.requestId])}` : base
      parents.set(piece.id, id)
      if (id !== piece.id) row = { ...piece, id }
    } else if (piece.parentId && parents.has(piece.parentId)) {
      row = { ...row, parentId: parents.get(piece.parentId) }
    }
    const existing = next.get(row.id)
    next.set(row.id, existing ? mergeRowPieces(existing, row) : row)
  }
  return next
}
