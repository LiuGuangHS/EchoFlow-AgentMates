import { mergeRowPieces, mergeRows } from '../../lib/trajectory/mergeRows'
import { toolHasResult } from '../../lib/trajectory/viewModel'
import type { TrajectoryRow, TrajectoryRowDetail } from '../../types/trajectory'

/** Only the ledger needs a distinct id for each occurrence on an old server. */
export function detailRowId(row: TrajectoryRow) {
  return row.kind === 'tool' && row.id.startsWith('l:') ? `t:${row.toolUseId}` : row.id
}

/** Old pages have no call key. Keep their byte ranges separate until a
 * complete prefix proves there was exactly one outstanding call. */
export function mergeLedgerRows(
  current: ReadonlyMap<string, TrajectoryRow>,
  incoming: readonly TrajectoryRow[],
  hasOlder: boolean,
) {
  const groups = new Map<string, Map<number, TrajectoryRow>>()
  const collect = (row: TrajectoryRow) => {
    if (row.kind !== 'tool' || row.toolCallId || !row.toolUseId || !row.loc.length) return
    const id = detailRowId(row)
    if (id !== `t:${row.toolUseId}`) return
    const pieces = groups.get(id) ?? new Map<number, TrajectoryRow>()
    const start = row.loc[0]![0]
    if (!pieces.has(start)) pieces.set(start, row)
    groups.set(id, pieces)
  }
  current.forEach(collect)
  incoming.forEach(collect)

  const aliases = new Map<string, Map<number, string>>()
  for (const [id, pieces] of groups) {
    if (pieces.size < 2) continue
    const owners = new Map<number, string>()
    let pending: string | undefined
    let overlap = false
    for (const [start, row] of [...pieces].sort(([a], [b]) => a - b)) {
      if (owners.has(start)) continue // replay of a receipt already in a pair
      let owner = `l:${start}:${row.toolUseId}`
      if (row.toolName !== undefined || row.parentId) {
        if (row.loc.length === 1 && !toolHasResult(row)) {
          if (pending) overlap = true
          pending = owner
        }
      } else if (!hasOlder && !overlap && pending && row.partial && row.loc.length === 1) {
        owner = pending
        pending = undefined
      }
      for (const [offset] of row.loc) owners.set(offset, owner)
    }
    if (new Set(owners.values()).size === 1) {
      for (const offset of owners.keys()) owners.set(offset, id)
    }
    aliases.set(id, owners)
  }
  if (!aliases.size) return mergeRows(current, incoming)
  const scope = (row: TrajectoryRow) => {
    if (row.toolCallId || !row.loc.length) return row
    const id = aliases.get(detailRowId(row))?.get(row.loc[0]![0])
    if (!id || id === row.id) return row
    const scoped = { ...row, id }
    if (id.startsWith('l:') && !toolHasResult(row)) delete scoped.agentId
    return scoped
  }
  const rows = new Map<string, TrajectoryRow>()
  for (const previous of current.values()) {
    const row = scope(previous)
    const existing = rows.get(row.id)
    rows.set(row.id, existing ? mergeRowPieces(existing, row) : row)
  }
  return mergeRows(rows, incoming.map(scope))
}

export const TOOL_DETAIL_MISMATCH = 'Trajectory tool issuer mismatch'

/** A result's own UUID and its sequential parentUuid never identify the call. */
export function toolIssuer(row: TrajectoryRow, detail: TrajectoryRowDetail): string | undefined {
  let call: Record<string, unknown> | undefined
  let source: string | undefined
  const scope = detail.entries[0]
  let hasResult = false
  for (const entry of detail.entries) {
    if ((entry.isSidechain === true) !== (scope?.isSidechain === true) ||
        entry.agentId !== scope?.agentId || entry.parent_tool_use_id !== scope?.parent_tool_use_id) {
      throw new Error(TOOL_DETAIL_MISMATCH)
    }
    const message = entry.message as { content?: unknown } | undefined
    if (!Array.isArray(message?.content)) throw new Error(TOOL_DETAIL_MISMATCH)
    let matched = false
    for (const block of message.content) {
      if (entry.type === 'assistant' && block?.type === 'tool_use' && block.id === row.toolUseId) {
        if (call) throw new Error(TOOL_DETAIL_MISMATCH)
        matched = true
        call = entry
      }
      if (entry.type === 'user' && block?.type === 'tool_result' && block.tool_use_id === row.toolUseId) {
        if (hasResult && !row.toolCallId) throw new Error(TOOL_DETAIL_MISMATCH)
        matched = true
        hasResult = true
        const uuid = entry.sourceToolAssistantUUID
        if (uuid == null) continue
        if (typeof uuid !== 'string' || !uuid) throw new Error(TOOL_DETAIL_MISMATCH)
        if (source && source !== uuid) throw new Error(TOOL_DETAIL_MISMATCH)
        source = uuid
      }
    }
    if (!matched) throw new Error(TOOL_DETAIL_MISMATCH)
  }
  if (call && source && call.uuid !== source) throw new Error(TOOL_DETAIL_MISMATCH)
  return typeof call?.uuid === 'string' && call.uuid ? call.uuid : source
}
