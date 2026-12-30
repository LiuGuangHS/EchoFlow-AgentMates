import { normalize } from 'node:path'
import { isAutoMemPath } from '../../memdir/paths.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { GREP_TOOL_NAME } from '../../tools/GrepTool/prompt.js'
import type { Message } from '../../types/message.js'

function toolPath(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return
  const fields = value as Record<string, unknown>
  const path = fields.file_path ?? fields.filePath ?? fields.path
  return typeof path === 'string' && path ? normalize(path) : undefined
}

/** Pair each Write/Edit with its own receipt. The parent also edits ordinary
 * project files, whereas all writes in a memory fork must be accounted for. */
export class MemoryWriteLog {
  private readonly pending = new Map<string, { path: string | undefined; reading: boolean }>()
  private readonly rejected = new Set<string>()
  private readonly unread = new Set<string>()
  private readonly saved = new Set<string>()
  private turnLimitReached = false
  private receivedAssistantReply = false

  constructor(
    private readonly source: 'conversation' | 'fork',
    private readonly transcripts?: ReadonlyMap<string, unknown>,
  ) {}

  get paths(): string[] {
    return [...this.saved]
  }

  get incomplete(): boolean {
    if (this.turnLimitReached || !this.receivedAssistantReply ||
        this.rejected.size || this.unread.size) return true
    for (const { path, reading } of this.pending.values()) {
      if (!reading || (path && this.transcripts?.has(path))) return true
    }
    return false
  }

  // The assistant request precedes PreToolUse. Subagent receipts usually
  // omit toolUseResult, so capture the final input even when permission fails.
  setTarget(id: string, input: unknown): void {
    const request = this.pending.get(id)
    if (request) request.path = toolPath(input)
  }

  watchFork(
    parent: readonly Message[],
    signal: AbortSignal,
    progress?: (message: Message, paths: string[]) => void,
  ) {
    // Compaction re-emits retained messages from the parent and this fork.
    const seen = new Set(parent.map(message => message.uuid))
    return (message: Message) => {
      if (signal.aborted || seen.has(message.uuid)) return
      seen.add(message.uuid)
      const paths = this.observe(message)
      progress?.(message, paths)
    }
  }

  observe(message: Message): string[] {
    if (message.type === 'attachment' && message.attachment.type === 'max_turns_reached') {
      this.turnLimitReached = true
    }
    if (message.type === 'assistant') {
      // A recovered API error can be followed by a real assistant response.
      this.receivedAssistantReply = !message.isApiErrorMessage
      if (!Array.isArray(message.message.content)) return []
      for (const block of message.message.content) {
        if (block.type !== 'tool_use') continue
        const reading = block.name === FILE_READ_TOOL_NAME || block.name === GREP_TOOL_NAME
        if (reading && !this.transcripts) continue
        if (!reading && block.name !== FILE_WRITE_TOOL_NAME && block.name !== FILE_EDIT_TOOL_NAME) continue
        const path = toolPath(block.input)
        if (this.source === 'conversation' && (!path || !isAutoMemPath(path))) continue
        this.pending.set(block.id, { path, reading })
      }
    }
    if (message.type !== 'user' || !Array.isArray(message.message.content)) return []

    // A parent tool can report a different final path after hooks. Forks and
    // old transcripts often include just the tool_result and its tool_use_id.
    const results = message.message.content.filter(block => block.type === 'tool_result')
    const actual = results.length === 1 ? toolPath(message.toolUseResult) : undefined
    const added: string[] = []
    for (const result of results) {
      const id = result.tool_use_id
      const requested = this.pending.get(id)
      if (!requested) continue
      this.pending.delete(id)
      if (requested.reading) {
        const path = requested.path
        if (!path || !this.transcripts?.has(path)) continue
        if (result.is_error) this.unread.add(path)
        else this.unread.delete(path)
        continue
      }
      const path = actual ?? requested.path
      if (result.is_error || !path || !isAutoMemPath(path)) {
        this.rejected.add(path ?? id)
        continue
      }
      // A subsequent successful retry of the same path resolves its failure.
      this.rejected.delete(path)
      if (!this.saved.has(path)) added.push(path)
      this.saved.add(path)
    }
    return added
  }
}
