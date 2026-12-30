/** Where a trajectory row lives in the chat transcript. */
export type ChatNavigationTarget = {
  toolUseId?: string
  /** Resolve against the rendered approval, even if cold history replaced its temporary row. */
  permission?: { requestId: string; requestInstanceId?: string }
  /** Transcript entry uuids of the row; any one of them identifies its chat item. */
  uuids?: string[]
}

type ToolCallLike = { id?: string; transcriptMessageId?: string; toolUseId?: string; originalToolUseId?: string }
type MessageLike = ToolCallLike & {
  id: string
  type: string
  requestId?: string
  permissionRequestId?: string
  requestInstanceId?: string
}

/** Structural view of MessageList's render items, so this stays testable without it. */
export type ChatRenderItemLike =
  | { kind: 'message'; message: MessageLike }
  | { kind: 'tool_group'; id: string; toolCalls: readonly ToolCallLike[] }
  | { kind: 'team_card'; id: string; coordinationToolCalls: readonly ToolCallLike[] }

export function toolIssuerUuid(call: ToolCallLike): string | undefined {
  // mapHistoryMessagesToUiMessages renders each assistant block separately.
  // Locally generated ids from a live stream are not transcript addresses.
  return call.transcriptMessageId ?? call.id?.match(/^(.+)-block-\d+$/)?.[1]
}

function issuedBy(call: ToolCallLike, uuids: ReadonlySet<string>): boolean {
  const issuer = toolIssuerUuid(call)
  return !!issuer && uuids.has(issuer)
}

/**
 * Where `target` renders: the render item's index, plus — when it was found by
 * a tool call — the id that call renders under. A group folds its calls away,
 * so scrolling to the group alone shows nothing; the caller needs the call's
 * own id to open the group and point at that row.
 */
export type ChatRenderTarget = {
  index: number
  /** The individual chat anchor when the same rendered tool id occurs twice in a group. */
  toolMessageId?: string
  /** The matched call's rendered `toolUseId` (not necessarily the requested original id). */
  toolUseId?: string
}

export function findChatRenderTarget(items: readonly ChatRenderItemLike[], target: ChatNavigationTarget): ChatRenderTarget {
  const { permission, toolUseId } = target
  if (permission) {
    const index = items.findIndex(item => {
      if (item.kind !== 'message' || item.message.requestInstanceId !== permission.requestInstanceId) return false
      const { message } = item
      return message.type === 'permission_request'
        ? message.requestId === permission.requestId
        : message.type === 'tool_use' && message.permissionRequestId === permission.requestId
    })
    return { index }
  }
  const uuids = new Set(target.uuids ?? [])
  if (toolUseId) {
    let found: ChatRenderTarget | undefined
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!
      const calls = item.kind === 'tool_group'
        ? item.toolCalls
        : item.kind === 'team_card'
          ? item.coordinationToolCalls
          : item.message.type === 'tool_use' ? [item.message] : []
      for (const call of calls) {
        if (call.toolUseId !== toolUseId && call.originalToolUseId !== toolUseId) continue
        if (uuids.size && !issuedBy(call, uuids)) continue
        if (found) return { index: -1 }
        if (calls.some(other => other !== call && other.toolUseId === call.toolUseId)) {
          if (item.kind !== 'tool_group' || !call.id || calls.some(other => other !== call && other.id === call.id)) {
            return { index: -1 }
          }
          found = { index, toolUseId: call.toolUseId, toolMessageId: call.id }
        } else {
          found = { index, toolUseId: call.toolUseId }
        }
      }
    }
    if (found) return found
  }
  if (!uuids.size) return { index: -1 }
  return {
    index: items.findIndex((item) => item.kind === 'message' && !(toolUseId && item.message.type === 'tool_use') && (
      uuids.has(item.message.id) || (item.message.transcriptMessageId !== undefined && uuids.has(item.message.transcriptMessageId))
    )),
  }
}

/** Index of the render item that shows `target`, or -1 when it is not loaded. */
export function findChatRenderIndex(items: readonly ChatRenderItemLike[], target: ChatNavigationTarget): number {
  return findChatRenderTarget(items, target).index
}
