import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { contextCacheCreationTokens } from '../services/api/emptyUsage.js'
import { createAssistantFragmentIndex } from '../services/compact/grouping.js'
import {
  roughTokenCountEstimationForMessage,
  roughTokenCountEstimationForMessages,
} from '../services/tokenEstimation.js'
import type { AssistantMessage, Message } from '../types/message.js'
import { hasToolResultContent, isHumanTurn } from './messagePredicates.js'
import { SYNTHETIC_MESSAGES, SYNTHETIC_MODEL } from './messages.js'
import { jsonStringify } from './slowOperations.js'

export function getTokenUsage(message: Message): Usage | undefined {
  if (
    message?.type === 'assistant' &&
    'usage' in message.message &&
    !(
      message.message.content[0]?.type === 'text' &&
      SYNTHETIC_MESSAGES.has(message.message.content[0].text)
    ) &&
    message.message.model !== SYNTHETIC_MODEL
  ) {
    return message.message.usage
  }
  return undefined
}

/**
 * Calculate total context window tokens from an API response's usage data.
 * Includes input_tokens + cache tokens + output_tokens.
 *
 * This represents the full context size at the time of that API call.
 * Use tokenCountWithEstimation() when you need context size from messages.
 */
export function getTokenCountFromUsage(usage: Usage): number {
  return (
    safeUsageTokenCount(usage.input_tokens) +
    contextCacheCreationTokens(usage) +
    safeUsageTokenCount(usage.cache_read_input_tokens) +
    safeUsageTokenCount(usage.output_tokens)
  )
}

function safeUsageTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0
}

function hasValidUsageShape(usage: Usage): boolean {
  return (
    typeof usage.input_tokens === 'number' &&
    Number.isFinite(usage.input_tokens) &&
    usage.input_tokens >= 0 &&
    typeof usage.output_tokens === 'number' &&
    Number.isFinite(usage.output_tokens) &&
    usage.output_tokens >= 0 &&
    [usage.cache_creation_input_tokens, usage.cache_read_input_tokens].every(
      value =>
        value == null ||
        (typeof value === 'number' && Number.isFinite(value) && value >= 0),
    )
  )
}

/**
 * A response can anchor the whole context only when it reports a plausible
 * prompt total. Output-only relay usage describes billing for one completion,
 * not the context sent to the model, and must not discard an older anchor.
 */
export function isUsableContextUsage(usage: Usage): boolean {
  return (
    hasValidUsageShape(usage) &&
    safeUsageTokenCount(usage.input_tokens) +
      contextCacheCreationTokens(usage) +
      safeUsageTokenCount(usage.cache_read_input_tokens) >
      0
  )
}

export function hasUsableContextUsage(
  messages: readonly Message[],
): boolean {
  return messages.some(message => {
    const usage = getTokenUsage(message)
    return usage !== undefined && isUsableContextUsage(usage)
  })
}

/**
 * Zero-token usage is used in a few recovery/compaction paths as a placeholder
 * for "stale or unavailable" (see stripStaleUsageFromPreservedMessages), and
 * some third-party proxies emit all-zero usage objects mid-stream. Treat those
 * as "no usage data", never as a real token count — anchoring a threshold
 * check on one makes a full context window look empty (#1162).
 */
export function isPlaceholderZeroUsage(usage: Usage): boolean {
  return hasValidUsageShape(usage) && getTokenCountFromUsage(usage) === 0
}

export function tokenCountFromLastAPIResponse(messages: Message[]): number {
  let i = messages.length - 1
  while (i >= 0) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    if (usage) {
      return getTokenCountFromUsage(usage)
    }
    i--
  }
  return 0
}

/**
 * Final context window size from the last API response's usage.iterations[-1].
 * Used for task_budget.remaining computation across compaction boundaries —
 * the server's budget countdown is context-based, so remaining decrements by
 * the pre-compact final window, not billing spend. See monorepo
 * api/api/sampling/prompt/renderer.py:292 for the server-side computation.
 *
 * Falls back to top-level input_tokens + output_tokens when iterations is
 * absent (no server-side tool loops, so top-level usage IS the final window).
 * Both paths exclude cache tokens to match #304930's formula.
 */
export function finalContextTokensFromLastResponse(
  messages: Message[],
): number {
  let i = messages.length - 1
  while (i >= 0) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    if (usage) {
      // Stainless types don't include iterations yet — cast like advisor.ts:43
      const iterations = (
        usage as {
          iterations?: Array<{
            input_tokens: number
            output_tokens: number
          }> | null
        }
      ).iterations
      if (iterations && iterations.length > 0) {
        const last = iterations.at(-1)!
        return (
          safeUsageTokenCount(last.input_tokens) +
          safeUsageTokenCount(last.output_tokens)
        )
      }
      // No iterations → no server tool loop → top-level usage IS the final
      // window. Match the iterations path's formula (input + output, no cache)
      // rather than getTokenCountFromUsage — #304930 defines final window as
      // non-cache input + output. Whether the server's budget countdown
      // (renderer.py:292 calculate_context_tokens) counts cache the same way
      // is an open question; aligning with the iterations path keeps the two
      // branches consistent until that's resolved.
      return (
        safeUsageTokenCount(usage.input_tokens) +
        safeUsageTokenCount(usage.output_tokens)
      )
    }
    i--
  }
  return 0
}

/**
 * Get only the output_tokens from the last API response.
 * This excludes input context (system prompt, tools, prior messages).
 *
 * WARNING: Do NOT use this for threshold comparisons (autocompact, session memory).
 * Use tokenCountWithEstimation() instead, which measures full context size.
 * This function is only useful for measuring how many tokens Claude generated
 * in a single response, not how full the context window is.
 */
export function messageTokenCountFromLastAPIResponse(
  messages: Message[],
): number {
  let i = messages.length - 1
  while (i >= 0) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    if (usage) {
      return safeUsageTokenCount(usage.output_tokens)
    }
    i--
  }
  return 0
}

export function getCurrentUsage(messages: Message[]): {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
} | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    if (usage) {
      if (!isUsableContextUsage(usage)) {
        continue
      }

      return {
        input_tokens: safeUsageTokenCount(usage.input_tokens),
        output_tokens: safeUsageTokenCount(usage.output_tokens),
        cache_creation_input_tokens: contextCacheCreationTokens(usage),
        cache_read_input_tokens: safeUsageTokenCount(
          usage.cache_read_input_tokens,
        ),
      }
    }
  }
  return null
}

export function doesMostRecentAssistantMessageExceed200k(
  messages: Message[],
): boolean {
  const THRESHOLD = 200_000

  const lastAsst = messages.findLast(m => m.type === 'assistant')
  if (!lastAsst) return false
  const usage = getTokenUsage(lastAsst)
  return usage && hasValidUsageShape(usage)
    ? getTokenCountFromUsage(usage) > THRESHOLD
    : false
}

/**
 * Calculate the character content length of an assistant message.
 * Used for spinner token estimation (characters / 4 ≈ tokens).
 * This is used when subagent streaming events are filtered out and we
 * need to count content from completed messages instead.
 *
 * Counts the same content that handleMessageFromStream would count via deltas:
 * - text (text_delta)
 * - thinking (thinking_delta)
 * - redacted_thinking data
 * - tool_use input (input_json_delta)
 * Note: signature_delta is excluded from streaming counts (not model output).
 */
export function getAssistantMessageContentLength(
  message: AssistantMessage,
): number {
  let contentLength = 0
  for (const block of message.message.content) {
    if (block.type === 'text') {
      contentLength += block.text.length
    } else if (block.type === 'thinking') {
      contentLength += block.thinking.length
    } else if (block.type === 'redacted_thinking') {
      contentLength += block.data.length
    } else if (block.type === 'tool_use') {
      contentLength += jsonStringify(block.input).length
    }
  }
  return contentLength
}

/**
 * Get the current context window size in tokens.
 *
 * This is the CANONICAL function for measuring context size when checking
 * thresholds (autocompact, session memory init, etc.). Uses the last API
 * response's token count (input + output + cache) plus estimates for any
 * messages added since.
 *
 * Always use this instead of:
 * - Cumulative token counting (which double-counts as context grows)
 * - messageTokenCountFromLastAPIResponse (which only counts output_tokens)
 * - tokenCountFromLastAPIResponse (which doesn't estimate new messages)
 *
 * Implementation note on parallel tool calls: when the model makes multiple
 * tool calls in one response, the streaming code emits a SEPARATE assistant
 * record per content block (all sharing a response key), and
 * the query loop interleaves each tool_result immediately after its tool_use.
 * So the messages array looks like:
 *   [..., assistant(id=A), user(result), assistant(id=A), user(result), ...]
 * If we stop at the LAST assistant record, we only estimate the one tool_result
 * after it and miss all the earlier interleaved tool_results — which will ALL
 * be in the next API request. Start at the FIRST sibling in the usage-bearing
 * response. Results from earlier completed batches are already in its prompt,
 * even when a gateway reused the response ID.
 */
export function tokenCountWithEstimation(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    // Zero placeholders and output-only records belong to the estimate
    // following the last reliable prompt count.
    if (!message || !usage || !isUsableContextUsage(usage)) continue

    let turnStart = i
    while (turnStart > 0 && !isHumanTurn(messages[turnStart - 1]!)) turnStart--
    const tail = messages.slice(turnStart)
    const fragments = createAssistantFragmentIndex()
    let bareStreamFragment = false
    const starts = tail.map((row, index) => {
      if (row.type === 'assistant') {
        if (row.message.model === SYNTHETIC_MODEL) return index
        if (!row.uuid && !row.requestId && !row.message.id) return index
        // A raw stream can have only a response ID and zero usage. Without
        // transcript UUIDs or a stop marker its fast results are interleaved.
        bareStreamFragment =
          !message.uuid && !row.uuid && !row.requestId &&
          row.message.stop_reason === undefined &&
          !!row.message.usage && isPlaceholderZeroUsage(row.message.usage)
      } else if (
        bareStreamFragment && !row.uuid &&
        row.type === 'user' && hasToolResultContent(row.message.content)
      ) {
        return index
      }
      return fragments.observe(row, index) ?? index
    })
    const first = starts[i - turnStart]!

    // Count all interleaved results and any output omitted by the relay.
    let total = getTokenCountFromUsage(usage)
    for (let j = first; j < tail.length; j++) {
      if (starts[j] !== first || usage.output_tokens === 0) {
        total += roughTokenCountEstimationForMessage(tail[j]!)
      }
    }
    return total
  }
  return roughTokenCountEstimationForMessages(messages)
}
