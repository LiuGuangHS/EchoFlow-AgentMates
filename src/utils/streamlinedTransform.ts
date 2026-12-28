/**
 * Transforms SDK messages for streamlined output mode.
 *
 * Streamlined mode is a "distillation-resistant" output format that:
 * - Keeps text messages intact
 * - Summarizes tool calls with cumulative counts (resets when text appears)
 * - Omits thinking content
 * - Strips tool list and model info from init messages
 */

import { z } from 'zod/v4'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import { lazySchema } from './lazySchema.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { GLOB_TOOL_NAME } from 'src/tools/GlobTool/prompt.js'
import { GREP_TOOL_NAME } from 'src/tools/GrepTool/prompt.js'
import { LIST_MCP_RESOURCES_TOOL_NAME } from 'src/tools/ListMcpResourcesTool/prompt.js'
import { LSP_TOOL_NAME } from 'src/tools/LSPTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from 'src/tools/NotebookEditTool/constants.js'
import { TASK_STOP_TOOL_NAME } from 'src/tools/TaskStopTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from 'src/tools/WebSearchTool/prompt.js'
import { extractTextContent } from 'src/utils/messages.js'
import { SHELL_TOOL_NAMES } from 'src/utils/shell/shellToolUtils.js'
import { capitalize } from 'src/utils/stringUtils.js'

type ToolCounts = {
  searches: number
  reads: number
  writes: number
  commands: number
  other: number
}

/**
 * Tool categories for summarization.
 */
const SEARCH_TOOLS = [
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  LSP_TOOL_NAME,
]
const READ_TOOLS = [FILE_READ_TOOL_NAME, LIST_MCP_RESOURCES_TOOL_NAME]
const WRITE_TOOLS = [
  FILE_WRITE_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
]
const COMMAND_TOOLS = [...SHELL_TOOL_NAMES, 'Tmux', TASK_STOP_TOOL_NAME]

function categorizeToolName(toolName: string): keyof ToolCounts {
  if (SEARCH_TOOLS.some(t => toolName.startsWith(t))) return 'searches'
  if (READ_TOOLS.some(t => toolName.startsWith(t))) return 'reads'
  if (WRITE_TOOLS.some(t => toolName.startsWith(t))) return 'writes'
  if (COMMAND_TOOLS.some(t => toolName.startsWith(t))) return 'commands'
  return 'other'
}

function createEmptyToolCounts(): ToolCounts {
  return {
    searches: 0,
    reads: 0,
    writes: 0,
    commands: 0,
    other: 0,
  }
}

/**
 * Generate a summary text for tool counts.
 */
function getToolSummaryText(counts: ToolCounts): string | undefined {
  const parts: string[] = []

  // Use similar phrasing to collapseReadSearch.ts
  if (counts.searches > 0) {
    parts.push(
      `searched ${counts.searches} ${counts.searches === 1 ? 'pattern' : 'patterns'}`,
    )
  }
  if (counts.reads > 0) {
    parts.push(`read ${counts.reads} ${counts.reads === 1 ? 'file' : 'files'}`)
  }
  if (counts.writes > 0) {
    parts.push(
      `wrote ${counts.writes} ${counts.writes === 1 ? 'file' : 'files'}`,
    )
  }
  if (counts.commands > 0) {
    parts.push(
      `ran ${counts.commands} ${counts.commands === 1 ? 'command' : 'commands'}`,
    )
  }
  if (counts.other > 0) {
    parts.push(`${counts.other} other ${counts.other === 1 ? 'tool' : 'tools'}`)
  }

  if (parts.length === 0) {
    return undefined
  }

  return capitalize(parts.join(', '))
}

// The provider owns the remaining block types. Skip each unknown block
// independently so future extensions cannot hide adjacent text or tools.
const assistantContent = lazySchema(() => z.object({
  content: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('tool_use'), name: z.string() }),
  ]).nullable().catch(null)),
}))

const userToolResults = lazySchema(() => z.object({
  content: z.array(z.object({
    type: z.literal('tool_result'),
    tool_use_id: z.string(),
  }).nullable().catch(null)),
}))

/** Count tools between visible text messages in each session and parent tool call. */
export function createStreamlinedTransformer(): (
  message: StdoutMessage,
) => StdoutMessage | null {
  const countsBySession = new Map<string, Map<string | null, ToolCounts>>()

  function reset(sessionId: string, parent: string | null) {
    const counts = countsBySession.get(sessionId)
    counts?.delete(parent)
    if (counts?.size === 0) countsBySession.delete(sessionId)
  }

  return function transformToStreamlined(
    message: StdoutMessage,
  ): StdoutMessage | null {
    switch (message.type) {
      case 'assistant': {
        const parsed = assistantContent().safeParse(message.message)
        if (!parsed.success) return null
        const content = parsed.data.content.filter(block => block !== null)
        const text = extractTextContent(content, '\n').trim()
        const parent = message.parent_tool_use_id ?? null
        if (text.length > 0) {
          reset(message.session_id, parent)
          return {
            type: 'streamlined_text',
            text,
            session_id: message.session_id,
            uuid: message.uuid,
          }
        }

        const counts = countsBySession.get(message.session_id) ?? new Map<string | null, ToolCounts>()
        const cumulativeCounts = counts.get(parent) ?? createEmptyToolCounts()
        for (const block of content) {
          if (block.type === 'tool_use') cumulativeCounts[categorizeToolName(block.name)]++
        }
        const toolSummary = getToolSummaryText(cumulativeCounts)
        if (!toolSummary) {
          return null
        }
        counts.set(parent, cumulativeCounts)
        countsBySession.set(message.session_id, counts)

        return {
          type: 'streamlined_tool_use_summary',
          tool_summary: toolSummary,
          session_id: message.session_id,
          uuid: message.uuid,
        }
      }

      case 'result':
        // Keep result messages as-is (they have structured_output, permission_denials)
        countsBySession.delete(message.session_id)
        return message

      case 'system':
        if (message.subtype === 'task_notification' && message.tool_use_id) {
          reset(message.session_id, message.tool_use_id)
        }
        return null

      case 'user': {
        // Synchronous tools (including forked skills) can finish without a
        // task notification. A background launch receipt is not completion.
        if (message.isReplay || message.parent_tool_use_id != null || message.session_id === undefined) return null
        const result = message.tool_use_result
        if (result && typeof result === 'object' && 'status' in result && result.status === 'async_launched') {
          return null
        }
        const parsed = userToolResults().safeParse(message.message)
        if (!parsed.success) return null
        for (const block of parsed.data.content) {
          if (block) reset(message.session_id, block.tool_use_id)
        }
        return null
      }

      case 'stream_event':
      case 'tool_progress':
      case 'auth_status':
      case 'rate_limit_event':
      case 'control_response':
      case 'control_request':
      case 'control_cancel_request':
      case 'keep_alive':
        return null

      default:
        return null
    }
  }
}

/**
 * Check if a message should be included in streamlined output.
 * Feed the transformer all frames so it can retire finished tool calls.
 */
export function shouldIncludeInStreamlined(message: StdoutMessage): boolean {
  return message.type === 'assistant' || message.type === 'result'
}
