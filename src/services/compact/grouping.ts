import type { AssistantMessage, Message, UserMessage } from '../../types/message.js'
import {
  assistantResponseKey,
  hasToolResultContent,
  isHumanTurn,
  isToolResultBlock,
} from '../../utils/messagePredicates.js'

// Keep the first index for interleaved fragments (A, B, A, B), but distinguish
// consecutive completed batches when a legacy gateway reuses one ID. API
// projection supplies output indices, while history consumers use row indices.
export function createAssistantFragmentIndex() {
  const indices = new Map<string, number>()
  const pendingCalls = new Set<string>()
  let lastKey: string | undefined
  let streaming = false
  let afterResults = false

  function clear() {
    indices.clear()
    pendingCalls.clear()
    lastKey = undefined
    streaming = false
    afterResults = false
  }

  function observeUser(row: UserMessage) {
    const content = row.message?.content
    if (!Array.isArray(content) || !hasToolResultContent(content)) {
      // Tool supplements (e.g. a Read document) follow the result.
      if (!afterResults || isHumanTurn(row)) clear()
      return
    }
    afterResults = true
    for (const block of content) {
      if (isToolResultBlock(block)) pendingCalls.delete(block.tool_use_id)
    }
  }

  function indexFor(row: AssistantMessage, nextIndex: number): number {
    const key = assistantResponseKey(row)
    const content = row.message.content
    if (key !== lastKey) {
      pendingCalls.clear()
    } else if (!row.requestId && afterResults && pendingCalls.size === 0) {
      // A fast result can precede the next streamed call. Text after all
      // results starts a new response, even with the same provider ID.
      if (!streaming || content.length !== 1 || content[0]?.type !== 'tool_use') {
        indices.delete(key)
      }
    }
    lastKey = key
    // Each content_block_stop emits one row. A previously merged batch can
    // still carry its first block's null stop_reason on replay.
    streaming = content.length === 1 && row.message.stop_reason === null
    afterResults = false
    if (!row.requestId) {
      for (const block of content) {
        if (block.type === 'tool_use') pendingCalls.add(block.id)
      }
    }
    const index = indices.get(key) ?? nextIndex
    indices.set(key, index)
    return index
  }

  function observe(row: Message, index: number): number | undefined {
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      return indexFor(row, index)
    }
    if (row.type === 'user') observeUser(row)
    if (row.type === 'system' && row.subtype === 'local_command') clear()
  }

  return { clear, observeUser, indexFor, observe }
}

/**
 * Groups messages at API-round boundaries: one group per API round-trip.
 * A boundary fires when API projection starts a new assistant response.
 * In a well-formed conversation this is a safe split point. The API requires every
 * tool_use to be resolved before the next assistant turn, so pairing
 * validity follows from the response boundary. For malformed inputs
 * (dangling tool_use after resume/truncation) the fork's
 * ensureToolResultPairing repairs the split at API time.
 *
 * Replaces the prior human-turn grouping (boundaries only at real user
 * prompts) with finer-grained API-round grouping, allowing reactive
 * compact to operate on single-prompt agentic sessions (SDK/CCR/eval
 * callers) where the entire workload is one human turn.
 *
 * Extracted to its own file to break the compact.ts ↔ compactMessages.ts
 * cycle (CC-1180) — the cycle shifted module-init order enough to surface
 * a latent ws CJS/ESM resolution race in CI shard-2.
 */
export function groupMessagesByApiRound(messages: Message[]): Message[][] {
  const groups: Message[][] = []
  let current: Message[] = []
  const fragments = createAssistantFragmentIndex()
  for (const [index, msg] of messages.entries()) {
    if (fragments.observe(msg, index) === index && current.length > 0) {
      groups.push(current)
      current = []
    }
    current.push(msg)
  }

  if (current.length > 0) {
    groups.push(current)
  }
  return groups
}
