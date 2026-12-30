import { assertSessionAgentProfile, getAgentProfile, validateAgentProfileOptions } from './agentProfile.js'
import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { relative } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { addInvokedSkill } from '../bootstrap/state.js'
import {
  isPlanExecutionContent,
  PLAN_EXECUTION_ORIGIN,
  PLAN_REJECTION_MESSAGE,
  PLAN_REJECTION_WITH_REASON_PREFIX,
} from '../constants/messages.js'
import type { ExecutionMetadata } from '../server/services/sessionExecutionBinding.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from '../tools/ExitPlanModeTool/constants.js'
import { asSessionId } from '../types/ids.js'
import type {
  AttributionSnapshotMessage,
  ContextCollapseCommitEntry,
  ContextCollapseSnapshotEntry,
  LogOption,
  PersistedWorktreeSession,
  SerializedMessage,
  TranscriptMessage,
} from '../types/logs.js'
import type {
  Message,
  NormalizedMessage,
  NormalizedUserMessage,
} from '../types/message.js'
import { PERMISSION_MODES } from '../types/permissions.js'
import { suppressNextSkillListing } from './attachments.js'
import { logForDebugging } from './debug.js'
import {
  copyFileHistoryForResume,
  type FileHistorySnapshot,
} from './fileHistory.js'
import { logError } from './log.js'
import {
  createAssistantMessage,
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
  isSyntheticMessage,
  isToolUseResultMessage,
  NO_RESPONSE_REQUESTED,
  normalizeMessages,
} from './messages.js'
import { copyPlanForResume } from './plans.js'
import { processSessionStartHooks } from './sessionStart.js'
import {
  buildConversationChain,
  checkResumeConsistency,
  findLatestTranscriptLeaf,
  getLastSessionLog,
  getSessionIdFromLog,
  isLiteLog,
  loadFullLog,
  loadMessageLogs,
  loadTranscriptFile,
  parseSessionMode,
  removeExtraFields,
} from './sessionStorage.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'

// Dead code elimination: ant-only tool names are conditionally required so
// their strings don't leak into external builds. Static imports always bundle.
/* eslint-disable @typescript-eslint/no-require-imports */
const BRIEF_TOOL_NAME: string | null =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? (
        require('../tools/BriefTool/prompt.js') as typeof import('../tools/BriefTool/prompt.js')
      ).BRIEF_TOOL_NAME
    : null
const LEGACY_BRIEF_TOOL_NAME: string | null =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? (
        require('../tools/BriefTool/prompt.js') as typeof import('../tools/BriefTool/prompt.js')
      ).LEGACY_BRIEF_TOOL_NAME
    : null
const SEND_USER_FILE_TOOL_NAME: string | null = feature('KAIROS')
  ? (
      require('../tools/SendUserFileTool/prompt.js') as typeof import('../tools/SendUserFileTool/prompt.js')
    ).SEND_USER_FILE_TOOL_NAME
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Transforms legacy attachment types to current types for backward compatibility
 */
function migrateLegacyAttachmentTypes(message: Message): Message {
  if (message.type !== 'attachment') {
    return message
  }

  const attachment = message.attachment as {
    type: string
    [key: string]: unknown
  } // Handle legacy types not in current type system

  // Transform legacy attachment types
  if (attachment.type === 'new_file') {
    return {
      ...message,
      attachment: {
        ...attachment,
        type: 'file',
        displayPath: relative(getCwd(), attachment.filename as string),
      },
    } as SerializedMessage // Cast entire message since we know the structure is correct
  }

  if (attachment.type === 'new_directory') {
    return {
      ...message,
      attachment: {
        ...attachment,
        type: 'directory',
        displayPath: relative(getCwd(), attachment.path as string),
      },
    } as SerializedMessage // Cast entire message since we know the structure is correct
  }

  // Backfill displayPath for attachments from old sessions
  if (!('displayPath' in attachment)) {
    const path =
      'filename' in attachment
        ? (attachment.filename as string)
        : 'path' in attachment
          ? (attachment.path as string)
          : 'skillDir' in attachment
            ? (attachment.skillDir as string)
            : undefined
    if (typeof path === 'string') {
      return {
        ...message,
        attachment: {
          ...attachment,
          displayPath: relative(getCwd(), path),
        },
      } as Message
    }
  }

  return message
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isWellFormedAttachmentPayload(message: Message): boolean {
  if (message.type !== 'attachment') {
    return true
  }

  const attachment = (message as { attachment?: unknown }).attachment
  if (
    typeof attachment !== 'object' ||
    attachment === null ||
    !('type' in attachment) ||
    typeof attachment.type !== 'string'
  ) {
    return false
  }

  switch (attachment.type) {
    case 'new_file':
      return 'filename' in attachment && typeof attachment.filename === 'string'
    case 'new_directory':
      return 'path' in attachment && typeof attachment.path === 'string'
    case 'invoked_skills':
      return (
        'skills' in attachment &&
        Array.isArray(attachment.skills) &&
        attachment.skills.every(
          skill => typeof skill === 'object' && skill !== null,
        )
      )
    case 'file':
      return (
        'filename' in attachment && typeof attachment.filename === 'string'
      )
    case 'directory':
      return 'path' in attachment && typeof attachment.path === 'string'
    case 'selected_lines_in_ide':
      return (
        'content' in attachment && typeof attachment.content === 'string'
      )
    case 'hook_success':
    case 'skill_listing':
      return 'content' in attachment && typeof attachment.content === 'string'
    case 'hook_additional_context':
      return (
        'content' in attachment && isStringArray(attachment.content)
      )
    case 'deferred_tools_delta':
      return (
        'addedNames' in attachment &&
        isStringArray(attachment.addedNames) &&
        'addedLines' in attachment &&
        isStringArray(attachment.addedLines) &&
        'removedNames' in attachment &&
        isStringArray(attachment.removedNames)
      )
    case 'mcp_instructions_delta':
      return (
        'addedNames' in attachment &&
        isStringArray(attachment.addedNames) &&
        'addedBlocks' in attachment &&
        isStringArray(attachment.addedBlocks) &&
        'removedNames' in attachment &&
        isStringArray(attachment.removedNames)
      )
    case 'agent_listing_delta':
      return (
        'addedTypes' in attachment &&
        isStringArray(attachment.addedTypes) &&
        'addedLines' in attachment &&
        isStringArray(attachment.addedLines) &&
        'removedTypes' in attachment &&
        isStringArray(attachment.removedTypes)
      )
    default:
      return true
  }
}

function dropMalformedAttachments(messages: Message[]): Message[] {
  const filtered = messages.filter(isWellFormedAttachmentPayload)
  const droppedCount = messages.length - filtered.length
  if (droppedCount > 0) {
    logForDebugging(
      `resume: dropped ${droppedCount} attachment entries with a missing or malformed payload`,
      { level: 'warn' },
    )
  }
  return filtered
}

export type TeleportRemoteResponse = {
  log: Message[]
  branch?: string
}

export type TurnInterruptionState =
  | { kind: 'none' }
  | { kind: 'interrupted_prompt'; message: NormalizedUserMessage }

export type DeserializeResult = {
  messages: Message[]
  turnInterruptionState: TurnInterruptionState
}

/**
 * Deserializes messages from a log file into the format expected by the REPL.
 * Filters unresolved tool uses, orphaned thinking messages, and appends a
 * synthetic assistant sentinel when the last message is from the user.
 * @internal Exported for testing - use loadConversationForResume instead
 */
export function deserializeMessages(serializedMessages: Message[]): Message[] {
  return deserializeMessagesWithInterruptDetection(serializedMessages).messages
}

/**
 * Like deserializeMessages, but also detects whether the session was
 * interrupted mid-turn. Used by the SDK resume path to auto-continue
 * interrupted turns after a gateway-triggered restart.
 * @internal Exported for testing
 */
export function deserializeMessagesWithInterruptDetection(
  serializedMessages: Message[],
  options: { truncated?: boolean } = {},
): DeserializeResult {
  try {
    // Transform legacy attachment types before processing
    const migratedMessages = dropMalformedAttachments(serializedMessages).map(
      migrateLegacyAttachmentTypes,
    )

    // Strip invalid permissionMode values from deserialized user messages.
    // The field is unvalidated JSON from disk and may contain modes from a different build.
    const validModes = new Set<string>(PERMISSION_MODES)
    for (const msg of migratedMessages) {
      if (
        msg.type === 'user' &&
        msg.permissionMode !== undefined &&
        !validModes.has(msg.permissionMode)
      ) {
        msg.permissionMode = undefined
      }
    }

    // Filter out unresolved tool uses and any synthetic messages that follow them
    const filteredToolUses = filterUnresolvedToolUses(
      migratedMessages,
    ) as NormalizedMessage[]

    // Filter out orphaned thinking-only assistant messages that can cause API errors
    // during resume. These occur when streaming yields separate messages per content
    // block and interleaved user messages prevent proper merging by message.id.
    const filteredThinking = filterOrphanedThinkingOnlyMessages(
      filteredToolUses,
    ) as NormalizedMessage[]

    // The API filter also merges adjacent users after removing whitespace.
    // Keep each input's UUID and origin separate until resume selects the prompt.
    const filteredMessages = filteredThinking.filter(message =>
      message.type !== 'assistant' || filterWhitespaceOnlyAssistantMessages([message]).length > 0,
    )

    // A caller-chosen rewind point is an exact boundary, not an interrupted
    // turn: nothing synthetic (continuation prompt, assistant sentinel) may be
    // appended after it.
    if (options.truncated) {
      return {
        messages: filteredMessages,
        turnInterruptionState: { kind: 'none' },
      }
    }

    const internalState = detectTurnInterruption(filteredMessages, migratedMessages)

    // Transform mid-turn interruptions into interrupted_prompt by appending
    // a synthetic continuation message. This unifies both interruption kinds
    // so the consumer only needs to handle interrupted_prompt.
    let turnInterruptionState: TurnInterruptionState
    if (internalState.kind === 'interrupted_turn') {
      const [continuationMessage] = normalizeMessages([
        createUserMessage({
          content: 'Continue from where you left off.',
          isMeta: true,
        }),
      ])
      filteredMessages.push(continuationMessage!)
      turnInterruptionState = {
        kind: 'interrupted_prompt',
        message: continuationMessage!,
      }
    } else {
      turnInterruptionState = internalState
    }

    // Append a synthetic assistant sentinel after the last user message so
    // the conversation is API-valid if no resume action is taken. Skip past
    // trailing system/progress messages and insert right after the user
    // message so removeInterruptedMessage's splice(idx, 2) removes the
    // correct pair.
    const lastRelevantIdx = filteredMessages.findLastIndex(
      m => m.type !== 'system' && m.type !== 'progress',
    )
    if (
      lastRelevantIdx !== -1 &&
      filteredMessages[lastRelevantIdx]!.type === 'user'
    ) {
      filteredMessages.splice(
        lastRelevantIdx + 1,
        0,
        createAssistantMessage({
          content: NO_RESPONSE_REQUESTED,
        }) as NormalizedMessage,
      )
    }

    return { messages: filteredMessages, turnInterruptionState }
  } catch (error) {
    logError(error as Error)
    throw error
  }
}

/**
 * Internal 3-way result from detection, before transforming interrupted_turn
 * into interrupted_prompt with a synthetic continuation message.
 */
type InternalInterruptionState =
  | TurnInterruptionState
  | { kind: 'interrupted_turn' }

// Inspect the original chain: an unresolved ExitPlanMode is filtered out of
// the API history, but its approval may already have reached the old process.
// An unmarked legacy follow-up needs a plan exit across the restart sentinel.
function isPlanExecutionTurn(history: Message[], lastMessage: NormalizedMessage): boolean {
  let legacyFollowUp = false
  const stopped = isSyntheticMessage(lastMessage)
  const deniedByToolUseId = new Map<string, boolean>()
  for (let i = history.length - 1; i >= 0; i--) {
    const record = history[i]!
    if (record.type === 'assistant') {
      if (record.isApiErrorMessage || isSyntheticMessage(record)) continue
      const content = record.message.content
      if (Array.isArray(content) && content.some(block =>
        block.type === 'tool_use' && block.name === EXIT_PLAN_MODE_TOOL_NAME &&
        !deniedByToolUseId.get(block.id),
      )) {
        return legacyFollowUp || ('entrypoint' in record && record.entrypoint === 'claude-desktop')
      }
      // A completed response separates an older plan from a new human prompt.
      if (legacyFollowUp) return false
      continue
    }
    if (record.type !== 'user' || record.isMeta) continue
    if (isToolUseResultMessage(record)) {
      // A later Stop supersedes the denial's instruction to revise the plan.
      if (stopped || !Array.isArray(record.message.content)) continue
      for (const block of record.message.content) {
        if (block.type !== 'tool_result' || !block.tool_use_id) continue
        // Only an explicit desktop denial means "keep planning". A generic
        // error or a conflicting receipt leaves the approval outcome unknown.
        const denied = block.is_error === true && typeof block.content === 'string' &&
          (block.content === PLAN_REJECTION_MESSAGE || block.content.startsWith(PLAN_REJECTION_WITH_REASON_PREFIX))
        const id = block.tool_use_id
        deniedByToolUseId.set(id, denied && deniedByToolUseId.get(id) !== false)
      }
      continue
    }
    if (record.origin) {
      return !legacyFollowUp && record.origin.kind === 'channel' &&
        record.origin.server === PLAN_EXECUTION_ORIGIN.server
    }
    if (isSyntheticMessage(record)) continue
    if ('entrypoint' in record && record.entrypoint === 'cli') return false
    if (legacyFollowUp || !isPlanExecutionContent(record.message.content)) return false
    legacyFollowUp = true
    deniedByToolUseId.clear()
  }
  return false
}

/**
 * Determines whether the conversation was interrupted mid-turn based on the
 * last message after filtering. An assistant as last message (after filtering
 * unresolved tool_uses) is treated as a completed turn because stop_reason is
 * always null on persisted messages in the streaming path.
 *
 * System and progress messages are skipped when finding the last turn-relevant
 * message — they are bookkeeping artifacts that should not mask a genuine
 * interruption. Attachments are kept as part of the turn.
 */
function detectTurnInterruption(
  messages: NormalizedMessage[],
  history: Message[],
): InternalInterruptionState {
  if (messages.length === 0) {
    return { kind: 'none' }
  }

  // Find the last turn-relevant message, skipping system/progress and
  // synthetic API error assistants. Error assistants are already filtered
  // before API send (normalizeMessagesForAPI) — skipping them here lets
  // auto-resume fire after retry exhaustion instead of reading the error as
  // a completed turn.
  const lastMessageIdx = messages.findLastIndex(
    m =>
      m.type !== 'system' &&
      m.type !== 'progress' &&
      !(m.type === 'assistant' && m.isApiErrorMessage),
  )
  const lastMessage =
    lastMessageIdx !== -1 ? messages[lastMessageIdx] : undefined

  if (!lastMessage) {
    return { kind: 'none' }
  }

  if (lastMessage.type === 'assistant') {
    // In the streaming path, stop_reason is always null on persisted messages
    // because messages are recorded at content_block_stop time, before
    // message_delta delivers the stop_reason. After filterUnresolvedToolUses
    // has removed assistant messages with unmatched tool_uses, an assistant as
    // the last message means the turn most likely completed normally.
    return { kind: 'none' }
  }

  if (isPlanExecutionTurn(history, lastMessage)) return { kind: 'none' }

  // An inbox delivery owns its stable ID even if the last record is a tool
  // result. Auto-resume would turn it into a new, unrelated human prompt.
  for (let i = lastMessageIdx; i >= 0; i--) {
    const input = messages[i]!
    if (input.type !== 'user' || isToolUseResultMessage(input)) continue
    if (input.scheduledTask || (input.isMeta && input.origin?.kind === 'channel' &&
        input.origin.server === 'session-collaboration')) {
      return { kind: 'none' }
    }
    if (!input.isMeta) break
  }

  if (lastMessage.type === 'user') {
    if (lastMessage.isMeta || lastMessage.isCompactSummary) {
      return { kind: 'none' }
    }
    if (isToolUseResultMessage(lastMessage)) {
      // Brief mode (#20467) drops the trailing assistant text block, so a
      // completed brief-mode turn legitimately ends on SendUserMessage's
      // tool_result. Without this check, resume misclassifies every
      // brief-mode session as interrupted mid-turn and injects a phantom
      // "Continue from where you left off." before the user's real next
      // prompt. Look back one step for the originating tool_use.
      if (isTerminalToolResult(lastMessage, messages, lastMessageIdx)) {
        return { kind: 'none' }
      }
      return { kind: 'interrupted_turn' }
    }
    // Plain text user prompt — CC hadn't started responding
    return { kind: 'interrupted_prompt', message: lastMessage }
  }

  if (lastMessage.type === 'attachment') {
    // Attachments are part of the user turn — the user provided context but
    // the assistant never responded.
    return { kind: 'interrupted_turn' }
  }

  return { kind: 'none' }
}

/**
 * Is this tool_result the output of a tool that legitimately terminates a
 * turn? SendUserMessage is the canonical case: in brief mode, calling it is
 * the turn's final act — there is no follow-up assistant text (#20467
 * removed it). A transcript ending here means the turn COMPLETED, not that
 * it was killed mid-tool.
 *
 * Walks back to find the assistant tool_use that this result belongs to and
 * checks its name. The matching tool_use is typically the immediately
 * preceding relevant message (filterUnresolvedToolUses has already dropped
 * unpaired ones), but we walk just in case system/progress noise is
 * interleaved.
 */
function isTerminalToolResult(
  result: NormalizedUserMessage,
  messages: NormalizedMessage[],
  resultIdx: number,
): boolean {
  const content = result.message.content
  if (!Array.isArray(content)) return false
  const block = content[0]
  if (block?.type !== 'tool_result') return false
  const toolUseId = block.tool_use_id

  for (let i = resultIdx - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.type !== 'assistant') continue
    for (const b of msg.message.content) {
      if (b.type === 'tool_use' && b.id === toolUseId) {
        return (
          b.name === BRIEF_TOOL_NAME ||
          b.name === LEGACY_BRIEF_TOOL_NAME ||
          b.name === SEND_USER_FILE_TOOL_NAME
        )
      }
    }
  }
  return false
}

/**
 * Restores skill state from invoked_skills attachments in messages.
 * This ensures that skills are preserved across resume after compaction.
 * Without this, if another compaction happens after resume, the skills would be lost
 * because STATE.invokedSkills would be empty.
 * @internal Exported for testing - use loadConversationForResume instead
 */
export function restoreSkillStateFromMessages(messages: Message[]): void {
  for (const message of messages) {
    if (message.type !== 'attachment') {
      continue
    }
    if (message.attachment.type === 'invoked_skills') {
      for (const skill of message.attachment.skills) {
        if (skill.name && skill.path && skill.content) {
          // Resume only happens for the main session, so agentId is null
          addInvokedSkill(skill.name, skill.path, skill.content, null)
        }
      }
    }
    // A prior process already injected the skills-available reminder — it's
    // in the transcript the model is about to see. sentSkillNames is
    // process-local, so without this every resume re-announces the same
    // ~600 tokens. Fire-once latch; consumed on the first attachment pass.
    if (message.attachment.type === 'skill_listing') {
      suppressNextSkillListing()
    }
  }
}

function hasAmbiguousWorkerBranches(
  messages: ReadonlyMap<UUID, TranscriptMessage>,
  leaves: ReadonlySet<UUID>,
): boolean {
  const mainTips = [...leaves].filter(uuid => !messages.get(uuid)?.isSidechain)
  if (mainTips.length < 2 || mainTips.length === leaves.size) return false

  // Match the leaf reader: walk through trailing metadata to the nearest
  // conversation message. Shared tails and corrupt cycles are visited once.
  const workerParents = new Set<UUID>()
  for (const row of messages.values()) {
    if (!row.isSidechain) continue
    let parent = row.parentUuid ? messages.get(row.parentUuid) : undefined
    while (parent && !parent.isSidechain && !workerParents.has(parent.uuid)) {
      workerParents.add(parent.uuid)
      if (parent.type === 'user' || parent.type === 'assistant') break
      parent = parent.parentUuid ? messages.get(parent.parentUuid) : undefined
    }
  }
  return mainTips.every(uuid => workerParents.has(uuid))
}

/**
 * Chain-walk a transcript jsonl by path.  Same sequence loadFullLog
 * runs internally — loadTranscriptFile → find newest non-sidechain
 * leaf → buildConversationChain → removeExtraFields — just starting
 * from an arbitrary path instead of the sid-derived one.
 *
 * A worker can start at a main reply. Resume from the main thread even
 * when the worker continued after that reply.
 */
export async function loadMessagesFromJsonlPath(path: string): Promise<{
  messages: SerializedMessage[]
  sessionId: UUID | undefined
  mode?: LogOption['mode']
}> {
  // The large-file single-chain filter would discard competing worker branches.
  const { messages: byUuid, leafUuids, modes } = await loadTranscriptFile(path, { keepAllLeaves: true })
  const tip = findLatestTranscriptLeaf(byUuid, leafUuids)
  if (!tip || hasAmbiguousWorkerBranches(byUuid, leafUuids)) {
    return { messages: [], sessionId: undefined }
  }
  const chain = buildConversationChain(byUuid, tip)
  // removeExtraFields would turn a worker ancestor into a main-thread message.
  if (chain.some(row => row.isSidechain)) return { messages: [], sessionId: undefined }
  // Inherited messages can still carry the parent session's ID.
  const sessionId = tip.sessionId as UUID | undefined
  return {
    messages: removeExtraFields(chain),
    sessionId,
    mode: sessionId ? parseSessionMode(modes.get(sessionId)) : undefined,
  }
}

/** `--resume-session-at` named a uuid that is not in the resumed transcript. */
export class ResumeMessageNotFoundError extends Error {
  constructor(readonly messageUuid: string) {
    super(`No message found with message.uuid of: ${messageUuid}`)
    this.name = 'ResumeMessageNotFoundError'
  }
}

async function assertCliExecutionBinding(path: string, sessionId: UUID | undefined): Promise<void> {
  // Bindings are append-only metadata and may precede the last compaction.
  // Use the same ordered patches and schema checks as the session owner.
  const [{ streamSessionMetadata }, { applyExecutionMetadata, readExecutionBinding }] = await Promise.all([
    import('../server/services/sessionMetadataReader.js'),
    import('../server/services/sessionExecutionBinding.js'),
  ])
  const metadata: ExecutionMetadata = {}
  await streamSessionMetadata(path, entry => {
    if (entry.type === 'session-meta') applyExecutionMetadata(metadata, entry)
  })
  if (metadata.rawExecutionBinding === undefined) return
  if (!sessionId) throw new Error('Cannot verify the execution binding without a session ID.')
  const { executionBinding } = readExecutionBinding(sessionId, getCwd(), metadata.cliRuntimeId, metadata.rawExecutionBinding)
  if (executionBinding?.driverId !== 'legacy-echoflow-runtime') {
    throw new Error('Resume this session with its bound runtime in EchoFlow AgentMates.')
  }
}

/**
 * Loads a conversation for resume from various sources.
 * This is the centralized function for loading and deserializing conversations.
 *
 * @param source - The source to load from:
 *   - undefined: load most recent conversation
 *   - string: session ID to load
 *   - LogOption: already loaded conversation
 * @param sourceJsonlFile - Alternate: path to a transcript jsonl.
 *   Used when --resume receives a .jsonl path (cli/print.ts routes
 *   on suffix), typically for cross-directory resume where the
 *   transcript lives outside the current project dir.
 * @param options.resumeSessionAt - Keep the conversation only up to and
 *   including this message uuid (before resume filtering). Throws
 *   ResumeMessageNotFoundError when the uuid is not in the transcript.
 * @returns Object containing the deserialized messages and the original log, or null if not found
 */
export async function loadConversationForResume(
  source: string | LogOption | undefined,
  sourceJsonlFile: string | undefined,
  options: { resumeSessionAt?: string } = {},
): Promise<{
  messages: Message[]
  turnInterruptionState: TurnInterruptionState
  fileHistorySnapshots?: FileHistorySnapshot[]
  attributionSnapshots?: AttributionSnapshotMessage[]
  contentReplacements?: ContentReplacementRecord[]
  contextCollapseCommits?: ContextCollapseCommitEntry[]
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry
  sessionId: UUID | undefined
  // Session metadata for restoring agent context
  agentName?: string
  agentColor?: string
  agentSetting?: string
  customTitle?: string
  tag?: string
  mode?: LogOption['mode']
  worktreeSession?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
  // Full path to the session file (for cross-directory resume)
  fullPath?: string
} | null> {
  try {
    let log: LogOption | null = null
    let messages: Message[] | null = null
    let sessionId: UUID | undefined
    let jsonlMode: LogOption['mode']

    if (source === undefined) {
      // --continue: most recent session, skipping live --bg/daemon sessions
      // that are actively writing their own transcript.
      const logsPromise = loadMessageLogs()
      let skip = new Set<string>()
      if (feature('BG_SESSIONS')) {
        try {
          const { listAllLiveSessions } = await import('./udsClient.js')
          const live = await listAllLiveSessions()
          skip = new Set(
            live.flatMap(s =>
              s.kind && s.kind !== 'interactive' && s.sessionId
                ? [s.sessionId]
                : [],
            ),
          )
        } catch {
          // UDS unavailable — treat all sessions as continuable
        }
      }
      const logs = await logsPromise
      log =
        logs.find(l => {
          const id = getSessionIdFromLog(l)
          return !id || !skip.has(id)
        }) ?? null
    } else if (sourceJsonlFile) {
      // --resume with a .jsonl path (cli/print.ts routes on suffix).
      // Same chain walk as the sid branch below — only the starting
      // path differs.
      const loaded = await loadMessagesFromJsonlPath(sourceJsonlFile)
      messages = loaded.messages
      sessionId = loaded.sessionId
      jsonlMode = loaded.mode
    } else if (typeof source === 'string') {
      // Load specific session by ID
      log = await getLastSessionLog(source as UUID)
      sessionId = source as UUID
    } else {
      // Already have a LogOption
      log = source
    }

    if (!log && !messages) {
      return null
    }

    const transcriptPath = sourceJsonlFile ?? log?.fullPath
    if (transcriptPath) {
      await assertSessionAgentProfile(transcriptPath)
      await assertCliExecutionBinding(transcriptPath, sessionId ?? (log ? getSessionIdFromLog(log) : undefined))
    }

    if (log && isLiteLog(log)) {
      log = await loadFullLog(log)
    }

    // Startup checks the environment before resume can switch modes.
    const mode = log ? parseSessionMode(log.mode) : jsonlMode
    if (feature('COORDINATOR_MODE') && mode === 'coordinator' && getAgentProfile() === 'lean') {
      throw new Error('--agent-profile lean cannot be combined with CLAUDE_CODE_COORDINATOR_MODE.')
    }

    if (log) {
      const profileError = validateAgentProfileOptions({ print: true, agent: log.agentSetting })
      if (profileError) throw new Error(profileError)

      // Determine sessionId first so we can pass it to copy functions
      if (!sessionId) {
        sessionId = getSessionIdFromLog(log) as UUID
      }
      // Pass the original session ID to ensure the plan slug is associated with
      // the session we're resuming, not the temporary session ID before resume
      if (sessionId) {
        await copyPlanForResume(log, asSessionId(sessionId))
      }

      // Copy file history for resume
      void copyFileHistoryForResume(log)

      messages = log.messages
      checkResumeConsistency(messages)
    }

    // Cut at the requested message on the persisted chain, before resume
    // filtering. The target may be a tool call that has no result yet (a
    // running parent turn); filtering first would drop it and make a valid
    // boundary look missing. Filtering then applies to the kept context only.
    if (options.resumeSessionAt) {
      const index = messages!.findIndex(m => m.uuid === options.resumeSessionAt)
      if (index < 0) {
        throw new ResumeMessageNotFoundError(options.resumeSessionAt)
      }
      messages = messages!.slice(0, index + 1)
    }

    // Filter unsafe persisted payloads before any resume-side effects.
    messages = dropMalformedAttachments(messages!)

    // Restore skill state from invoked_skills attachments before deserialization.
    // This ensures skills survive multiple compaction cycles after resume.
    restoreSkillStateFromMessages(messages)

    // Deserialize messages to handle unresolved tool uses and ensure proper format
    const deserialized = deserializeMessagesWithInterruptDetection(messages, {
      truncated: Boolean(options.resumeSessionAt),
    })
    messages = deserialized.messages

    // Process session start hooks for resume
    const hookMessages = await processSessionStartHooks('resume', { sessionId })

    // Append hook messages to the conversation. A rewind point is an exact
    // boundary: the hooks still run, but their context is not added after it.
    if (!options.resumeSessionAt) messages.push(...hookMessages)

    return {
      messages,
      turnInterruptionState: deserialized.turnInterruptionState,
      fileHistorySnapshots: log?.fileHistorySnapshots,
      attributionSnapshots: log?.attributionSnapshots,
      contentReplacements: log?.contentReplacements,
      contextCollapseCommits: log?.contextCollapseCommits,
      contextCollapseSnapshot: log?.contextCollapseSnapshot,
      sessionId,
      // Include session metadata for restoring agent context on resume
      agentName: log?.agentName,
      agentColor: log?.agentColor,
      agentSetting: log?.agentSetting,
      customTitle: log?.customTitle,
      tag: log?.tag,
      mode,
      worktreeSession: log?.worktreeSession,
      prNumber: log?.prNumber,
      prUrl: log?.prUrl,
      prRepository: log?.prRepository,
      // Include full path for cross-directory resume
      fullPath: log?.fullPath,
    }
  } catch (error) {
    if (!(error instanceof ResumeMessageNotFoundError)) logError(error as Error)
    throw error
  }
}
