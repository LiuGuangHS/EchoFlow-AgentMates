import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type ToolUseContext } from '../../Tool.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { all } from '../../utils/generators.js'
import { type MessageUpdateLazy, runToolUse } from './toolExecution.js'

function getMaxToolUseConcurrency(): number {
  return (
    parseInt(process.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY || '', 10) || 10
  )
}

export type MessageUpdate = {
  newContext: ToolUseContext
} & (
  // Keep the original block on the internal update, never on the wire message.
  | { message: Message, toolUse: ToolUseBlock }
  | { message?: undefined, toolUse?: undefined }
)

type ToolCall = {
  toolUse: ToolUseBlock
  owner: AssistantMessage
}

export async function* runTools(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdate, void> {
  let currentContext = toolUseContext
  // Resolve the entire batch before any permission check or tool side effect.
  const issued = assistantMessages.flatMap(owner =>
    owner.message.content
      .filter(block => block.type === 'tool_use')
      .map(block => ({ block, owner })),
  )
  const claimed = new Set<(typeof issued)[number]>()
  const calls = toolUseMessages.map(toolUse => {
    const exact = issued.filter(({ block }) => block === toolUse)
    // An edited permission copy must identify one block, even within a single row.
    const [match, other] = exact.length
      ? exact
      : issued.filter(({ block }) => block.id === toolUse.id && block.name === toolUse.name)
    if (!match || other || claimed.has(match)) {
      throw new Error('Cannot identify the assistant that issued this tool call')
    }
    claimed.add(match)
    return { toolUse, owner: match.owner }
  })
  const batches = partitionToolCalls(calls, currentContext)
  for (const { isConcurrencySafe, calls: batch } of batches) {
    if (isConcurrencySafe) {
      const queuedContextModifiers = new Map<
        ToolUseBlock,
        ((context: ToolUseContext) => ToolUseContext)[]
      >()
      // Run read-only batch concurrently
      for await (const update of runToolsConcurrently(
        batch,
        canUseTool,
        currentContext,
      )) {
        if (update.contextModifier) {
          const modifiers = queuedContextModifiers.get(update.toolUse) ?? []
          modifiers.push(update.contextModifier.modifyContext)
          queuedContextModifiers.set(update.toolUse, modifiers)
        }
        yield {
          message: update.message,
          newContext: currentContext,
          toolUse: update.toolUse,
        }
      }
      for (const { toolUse } of batch) {
        const modifiers = queuedContextModifiers.get(toolUse)
        if (!modifiers) {
          continue
        }
        for (const modifier of modifiers) {
          currentContext = modifier(currentContext)
        }
      }
      yield { newContext: currentContext }
    } else {
      // Run non-read-only batch serially
      for await (const update of runToolsSerially(
        batch,
        canUseTool,
        currentContext,
      )) {
        currentContext = update.newContext
        yield update
      }
    }
  }
}

type Batch = {
  isConcurrencySafe: boolean
  calls: ToolCall[]
}

/**
 * Partition tool calls into batches where each batch is either:
 * 1. A single non-read-only tool, or
 * 2. Multiple consecutive read-only tools
 */
function partitionToolCalls(
  calls: ToolCall[],
  toolUseContext: ToolUseContext,
): Batch[] {
  return calls.reduce((acc: Batch[], call) => {
    const { toolUse } = call
    const tool = findToolByName(toolUseContext.options.tools, toolUse.name)
    const parsedInput = tool?.inputSchema.safeParse(toolUse.input)
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(tool?.isConcurrencySafe(parsedInput.data))
          } catch {
            // If isConcurrencySafe throws (e.g., due to shell-quote parse failure),
            // treat as not concurrency-safe to be conservative
            return false
          }
        })()
      : false
    if (isConcurrencySafe && acc[acc.length - 1]?.isConcurrencySafe) {
      acc[acc.length - 1]!.calls.push(call)
    } else {
      acc.push({ isConcurrencySafe, calls: [call] })
    }
    return acc
  }, [])
}

async function* runToolsSerially(
  calls: ToolCall[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdate, void> {
  let currentContext = toolUseContext
  using progress = new ToolUseProgress(toolUseContext)

  for (const { toolUse, owner } of calls) {
    progress.start(toolUse)
    for await (const update of runToolUse(
      toolUse,
      owner,
      canUseTool,
      currentContext,
    )) {
      if (update.contextModifier) {
        currentContext = update.contextModifier.modifyContext(currentContext)
      }
      yield {
        message: update.message,
        newContext: currentContext,
        toolUse,
      }
    }
    progress.finish(toolUse)
  }
}

async function* runToolsConcurrently(
  calls: ToolCall[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy & { toolUse: ToolUseBlock }, void> {
  using progress = new ToolUseProgress(toolUseContext)
  yield* all(
    calls.map(async function* ({ toolUse, owner }) {
      progress.start(toolUse)
      for await (const update of runToolUse(
        toolUse,
        owner,
        canUseTool,
        toolUseContext,
      )) {
        yield { ...update, toolUse }
      }
      progress.finish(toolUse)
    }),
    getMaxToolUseConcurrency(),
  )
}

// The UI exposes a set of IDs, but each execution owns only its own block.
export class ToolUseProgress {
  private readonly active = new Set<ToolUseBlock>()

  constructor(private readonly context: ToolUseContext) {}

  start(block: ToolUseBlock): void {
    this.active.add(block)
    this.context.setInProgressToolUseIDs(prev => new Set(prev).add(block.id))
  }

  finish(block: ToolUseBlock): void {
    if (!this.active.delete(block)) return
    for (const other of this.active) {
      if (other.id === block.id) return
    }
    this.context.setInProgressToolUseIDs(prev => {
      const next = new Set(prev)
      next.delete(block.id)
      return next
    })
  }

  [Symbol.dispose](): void {
    for (const block of this.active) this.finish(block)
  }
}
