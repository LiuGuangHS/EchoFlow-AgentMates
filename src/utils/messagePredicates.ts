import type { AssistantMessage, Message, UserMessage } from '../types/message.js'

// Gateways can reuse a response ID across requests. With neither identifier,
// the original transcript row is the only safe scope for its content blocks.
export function assistantResponseKey(row: AssistantMessage): string {
  const id = row.message?.id
  if (!id && !row.requestId) return row.uuid
  return JSON.stringify([id || null, row.requestId || null])
}

export function isToolResultBlock(block: unknown): block is {
  type: 'tool_result'
  tool_use_id: string
  is_error?: unknown
} {
  return (
    typeof block === 'object' && block !== null &&
    'type' in block && block.type === 'tool_result' &&
    'tool_use_id' in block && typeof block.tool_use_id === 'string'
  )
}

export function hasToolResultContent(
  content: unknown,
  matches?: (id: string) => boolean,
): boolean {
  return Array.isArray(content) && content.some(block =>
    isToolResultBlock(block) && (!matches || matches(block.tool_use_id)),
  )
}

// tool_result messages share type:'user' with human turns; the discriminant
// is the optional toolUseResult field. Four PRs (#23977, #24016, #24022,
// #24025) independently fixed miscounts from checking type==='user' alone.
export function isHumanTurn(m: Message): m is UserMessage {
  return m.type === 'user' && !m.isMeta && m.toolUseResult === undefined
}
