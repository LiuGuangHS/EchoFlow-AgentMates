import { readRuntimeModes, type RuntimeModes } from '../../shared/runtimeModes.js'
import { parseExpertiseSelection, type ExpertiseSelection } from '../../shared/expertise.js'
import type { PromptCommandMaterials, PromptCommandSelection } from '../../shared/promptCommand.js'
import { LEGACY_TASK_NOTIFICATION_ENTRY_TYPES } from '../../shared/brandCompatibility.js'
import { looksLikeGoalCommandOutput } from '../../shared/goalCommandOutput.js'
import type { RuntimeSession, RuntimeUsage } from '../runtime/contract.js'
import { NativeHistoryMismatchError } from '../runtime/contract.js'
import {
  nativeHistory, nativeHistoryReader, terminalDelivery, validateReceipt,
  type NativeDelivery, type NativeHistory, type NativeReceipt,
} from './nativeDelivery.js'
import { z } from 'zod'
import { DesktopUiPreferencesService } from './desktopUiPreferencesService.js'
import { normalizeAdditionalDirectories, validateProjectAdditionalDirectories } from './projectDirectories.js'
import { resolveMobileProject } from './mobileProject.js'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'
import { getSideChat, isSideChatId, sideChatSummary } from './sideChatRegistry.js'
import { readRuntimeHistory } from './runtimeHistory.js'
import { splitSessionReferenceContext } from './sessionReferenceContext.js'
import { createTrajectoryToolKey, isRealUserPrompt, scopedTrajectoryToolId } from './trajectoryProjection.js'
import { parseSessionCollaborationEnvelope } from '../../utils/sessionCollaborationEnvelope.js'
import { isShutdownTeamPrompt } from '../../utils/swarm/teamShutdownPrompt.js'
import { isTeamLeadNotice } from '../../utils/swarm/teamLeadNotice.js'
import { readHistoryContexts } from './sessionHistoryContext.js'
import { recoverBoundedSessionHistory, sessionTaskNotificationIdentity, type SessionHistoryRecovery } from './sessionHistoryRecovery.js'
/**
 * Session Service — 会话文件的读写操作封装
 *
 * 读写 CLI 持久化在 ~/.claude/projects/{sanitized_path}/{sessionId}.jsonl 的会话数据，
 * 确保 Desktop App 与 CLI 的数据完全互通。
 */

import { readScheduledTaskMetadata, scheduledTaskDisplayText, type ScheduledTaskMetadata } from '../../utils/scheduledTaskMessage.js'
import { normalizeTranscriptRole, streamSessionMetadata } from './sessionMetadataReader.js'
import {
  applyExecutionMetadata,
  clearedExecutionBinding,
  ownsNativeBinding,
  readExecutionBinding,
  runtimeTranscriptVersion,
  updateExecutionBinding,
  usesRuntimeTranscript,
  verifyNativeWorkspace,
  type ExecutionMetadata,
  type SessionExecutionBinding,
} from './sessionExecutionBinding.js'
import {
  HISTORY_SEMANTIC_RECORD_BYTES, HISTORY_PAGE_BYTES, displayPreview,
  readBoundedHistoryPage, streamBoundedHistory, withHistoryReadBudget,
  type HistoryPageBudget, type HistoryPageInfo, type MetadataFieldRange,
} from './boundedSessionHistory.js'
import { measureEntryWithMediaRefs, projectMessageMedia } from './toolImageMedia.js'
import { constants, createReadStream, createWriteStream, lstatSync, readdirSync, renameSync, unlinkSync, type BigIntStats, type Stats } from 'node:fs'
import { createHash, type Hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { ApiError } from '../middleware/errorHandler.js'
import { sanitizePath as sanitizePortablePath } from '../../utils/sessionStoragePortable.js'
import { migrateFileHistorySnapshot, type FileHistorySnapshot } from '../../utils/fileHistory.js'
import { findCanonicalGitRoot } from '../../utils/git.js'
import {
  addCosts,
  type CostDisplay,
  type CostTotals,
  displayCosts,
  normalizePricingModelId,
} from '../../utils/modelCost.js'
import {
  MODEL_CONTEXT_WINDOW_DEFAULT,
  applyAutoCompactWindowLimit,
  getContextWindowForModel,
  getModelMaxOutputTokens,
  hasKnownContextWindow,
  is1mContextDisabled,
  isModelWindowKnownForAutoCompact,
} from '../../utils/context.js'
import {
  AUTO_COMPACT_WINDOW_ENV_KEY,
  MODEL_CONTEXT_WINDOWS_ENV_KEY,
  getModelContextWindowFromEnvValue,
} from '../../utils/model/modelContextWindows.js'
import {
  calculateContextBudget,
  getProviderUsageTrust,
  hasMediaInput,
} from '../../utils/contextBudget.js'
import { isFirstPartyAnthropicBaseUrl } from '../../utils/model/providers.js'
import {
  resolveSessionWorkspaceLaunch,
  verifyRuntimeWorkspace,
  type CreateSessionRepositoryOptions,
  type PreparedSessionWorkspace,
} from './repositoryLaunchService.js'
import { registerCanonicalFilesystemAccessRoot } from './filesystemAccessRoots.js'
import { normalizeDriveRootPathForPlatform } from './windowsDrivePath.js'
import { cleanSessionTitleSource } from '../../utils/sessionTitleText.js'
import {
  roughTokenCountEstimationForMessage,
} from '../../services/tokenEstimation.js'
import { ProviderService } from './providerService.js'
import type { ClaudeCodeRuntimeId } from './claudeCodeRuntimeService.js'
import { readStoredPromptCommand, shouldHideCommandMetadataContent } from '../../utils/commandMetadata.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import { assertHeld } from '../../utils/lockfile.js'
import { classifySessionArchives, readSessionArchiveSnapshot, removeSessionArchive, resolveSessionArchive, withSessionArchiveLock, writeSessionArchive, type SessionArchiveSnapshot } from '../../utils/sessionArchiveStore.js'
import {
  extractGoalCreationTitle,
  extractTranscriptUserTitle,
  resolveSessionEffortLevel,
  resolveSessionModes,
  resolveSessionProvider,
  reduceLegacyArchive,
} from './localIndex/transcriptReducer.js'
import type {
  PersistedWorktreeSession,
  SessionListSummary,
} from './localIndex/types.js'
import { localIndexCoordinator } from './localIndex/coordinator.js'
import { readSessionEntriesByLocator } from './localIndex/sessionEntries.js'
import { SESSION_SUMMARY_PARSER_VERSION } from './localIndex/sessionProjector.js'
import type {
  IndexedSessionRow,
  IndexedSessionSearchCandidate,
  LocalIndexGateway,
  SessionFileMatch,
} from './localIndex/sessionIndex.js'
import type { LocalIndexStatus } from './localIndex/types.js'
import { diagnosticsService } from './diagnosticsService.js'
import { cacheCreationTokens, contextCacheCreationTokens } from '../../services/api/emptyUsage.js'
import {
  claimUsageIncrement,
  isBillableUsageRecord,
  isForkInheritedUsageRecord,
  requestCosts,
  resolveModelCosts,
  usageRecordKey,
  usageReports,
  usageUnits,
  type TranscriptUsage,
  type UsageIncrement,
  type UsageLedger,
} from '../../utils/usageAccounting.js'
import {
  ProjectSessionHistory,
  type ProjectHistoryOptions,
  type ProjectHistoryPage,
  type ProjectHistoryRow,
  type ProjectSessionPreviews,
} from './projectSessionHistory.js'

// ============================================================================
// Types
// ============================================================================

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const runtimeUsageRecord = z.object({
  nativeSessionId: z.string().min(1),
  contextUsed: count.optional(),
  contextSize: count.positive().optional(),
  usageUpdatedAt: count.optional(),
  cost: z.object({ amount: z.number().finite().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/) }).optional(),
  sessionUsage: z.object({ inputTokens: count, outputTokens: count }).optional(),
})

export type RuntimeTranscriptBlock = {
  uuid: string
  parentToolUseId?: string
} & (
  | { type: 'guide'; content: string | Record<string, unknown>[] }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean; sourceToolAssistantUUID?: string }
)

export type SessionListItem = RuntimeModes & {
  id: string
  title: string
  createdAt: string
  modifiedAt: string
  messageCount: number
  projectPath: string
  projectRoot: string | null
  workDir: string | null
  workDirExists: boolean
  workspaceState: SessionWorkspaceState
  agentProfile?: 'standard' | 'lean'
  permissionMode?: string
  runtimeProviderId?: string | null
  runtimePreserveProvider?: boolean
  runtimeModelId?: string
  effortLevel?: string
  archived?: boolean
}

type SessionListOptions = { project?: string; limit?: number; offset?: number; archived?: boolean }

export type SubagentTranscriptFragment = {
  historyComplete?: boolean
  agentId: string
  messages: MessageEntry[]
  taskNotifications: SessionTaskNotification[]
  modifiedAt: number
}

export type SubagentTranscript = {
  historyComplete?: boolean
  messages: MessageEntry[]
  taskNotifications: SessionTaskNotification[]
}

export type SessionWorkspaceState = 'available' | 'worktree_removed' | 'missing'

export type SessionListShadowComparison = {
  matched: boolean
  fileTotal: number
  indexedTotal: number
  fileCount: number
  indexedCount: number
  differenceCount: number
  fieldHashes: Array<{
    field: string
    fileHash: string
    indexedHash: string
  }>
}

export type SessionServiceLocalIndexOptions = {
  now?: () => number
  indexFailureCooldownMs?: number
  shadowComparisonMinIntervalMs?: number
  recordShadowComparison?: (comparison: SessionListShadowComparison) => void
  targetedEntryReader?: typeof readSessionEntriesByLocator
  sessionListCacheMaxEntries?: number
  sessionListSummaryCacheMaxEntries?: number
}

export type SessionEntriesAtLinesResult = {
  entries: Array<{ entry: Record<string, unknown>; lineNumber: number }>
  bytesRead: number
  rangesRead: number
}

export type IndexedSessionSearchMetadata = {
  title: string
  modifiedAt: string
  workDir: string | null
  projectPath: string
  sourceSnapshot?: {
    dev: number
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
  }
}

export type DeleteSessionFailure = {
  sessionId: string
  message: string
  code?: string
}

export type DeleteSessionsResult = {
  successes: string[]
  failures: DeleteSessionFailure[]
}

type ReserveSessionDeletion = (sessionId: string) => () => void
type TranscriptSource = SessionFileMatch & { scope: string; sessionId: string; version: BigIntStats }
type TrimSessionOptions = {
  signal?: AbortSignal
  beforeCommit?: () => Promise<void>
  expected?: TranscriptSource
}

const sessionCreationRequestId = z.uuidv4()

export type SessionCreationRequest = {
  requestId?: string
  recoverOnly: boolean
  mobileInstanceId: string | null
  remoteDeviceId?: string
  remoteBrowser?: boolean
  lanAuthorization?: AbortSignal
  assertCurrent: () => void
  assertUnused: (sessionId: string) => void
}

type CreationReceipt = {
  key: string
  fingerprint: string
  lanAuthorization?: AbortSignal
}

type PlaceholderReceipt = {
  source: { bytes: number; hash: Hash; filePath: string; workDir: string } | SessionLaunchInfo
  creation?: CreationReceipt & { project: FileIdentity }
}

export type SessionDetail = SessionListItem & {
  messages: MessageEntry[]
}

export type SessionLaunchInfo = RuntimeModes & {
  [runtimeTranscriptVersion]?: string
  [nativeHistory]?: NativeHistory
  isTeamWorker?: boolean
  expertise?: ExpertiseSelection
  runtimeTail?: { uuid: string; inherited: boolean }
  cliRuntimeId?: ClaudeCodeRuntimeId
  executionBinding?: SessionExecutionBinding
  additionalDirectories?: string[]
  filePath: string
  projectDir: string
  workDir: string
  repository?: PreparedSessionWorkspace['repository']
  worktreeSession?: PersistedWorktreeSession | null
  transcriptMessageCount: number
  customTitle: string | null
  agentProfile?: 'standard' | 'lean'
  permissionMode?: string
  runtimeProviderId?: string | null
  runtimePreserveProvider?: boolean
  /** Host-only account binding. Never project into a session list or a network reply. */
  runtimeAccountRevision?: string
  runtimeModelId?: string
  effortLevel?: string
}

type LaunchProvider = Pick<SessionLaunchInfo, 'runtimeProviderId' | 'runtimePreserveProvider' | 'runtimeAccountRevision'>

function resolveLaunchProvider(record: Record<string, unknown>, previous: LaunchProvider) {
  const provider = resolveSessionProvider(record, previous)
  let runtimeAccountRevision: string | undefined
  if (provider.runtimePreserveProvider && provider.runtimeProviderId) {
    const revision = record.runtimeAccountRevision
    if (revision !== undefined) {
      // A damaged revision must require reselection, even after a transcript clear.
      runtimeAccountRevision = typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision) ? revision : 'invalid'
    } else if (provider.runtimeProviderId === previous.runtimeProviderId) {
      runtimeAccountRevision = previous.runtimeAccountRevision
    }
  }
  return { ...provider, runtimeAccountRevision }
}

type ProviderContextWindowHint = Pick<SessionLaunchInfo, 'runtimeProviderId' | 'runtimeModelId'>

export type SessionInspectionTranscriptSnapshot = {
  runtimeUsage?: RuntimeUsage
  launchInfo: SessionLaunchInfo
  metadata: TranscriptMetadataSnapshot
  usage: TranscriptUsageSnapshot | null
  contextEstimate: TranscriptContextEstimate | null
}

type SessionMetadataProjection = {
  summary: SessionListSummary
  launchInfo: SessionLaunchInfo
  scan: Awaited<ReturnType<typeof streamSessionMetadata>>
  hasConversation: boolean
  rawExpertise?: unknown
  rawExecutionBinding?: unknown
  customTitle: string | null
  transcriptMetadata: TranscriptMetadataSnapshot
}

export type TrimSessionResult = {
  removedCount: number
  removedMessageIds: string[]
}

/** Match readline's LF, CRLF and CR numbering without decoding surviving bytes. */
async function* retainedTranscriptBytes(filePath: string, removed: Set<number>, signal?: AbortSignal) {
  let line = 1
  let afterCR = false
  let needsTerminator = false
  for await (const chunk of createReadStream(filePath, { signal })) {
    const bytes = chunk as Buffer
    let start = 0
    // A CR at the end of the previous chunk already counted this line.
    if (afterCR && bytes[0] === 10) {
      if (!removed.has(line - 1)) yield bytes.subarray(0, 1)
      start = 1
    }
    const delimiters = /\r\n?|\n/g
    delimiters.lastIndex = start
    // Latin-1 keeps byte offsets valid even for incomplete UTF-8 sequences.
    for (const match of bytes.toString('latin1').matchAll(delimiters)) {
      const end = match.index + match[0].length
      if (!removed.has(line)) yield bytes.subarray(start, end)
      start = end
      line++
      needsTerminator = false
    }
    afterCR = bytes.at(-1) === 13
    if (start < bytes.length && !removed.has(line)) {
      yield bytes.subarray(start)
      needsTerminator = true
    }
  }
  if (needsTerminator) yield Buffer.from('\n')
}

export type MessageUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type MessageEntry = {
  expertise?: ExpertiseSelection
  selectedCommand?: PromptCommandSelection
  commandMaterials?: PromptCommandMaterials
  sessionReferences?: { sessionId: string }[]
  /** Present when this user-position message was delivered from another session. */
  collaboration?: { sourceSessionId: string; messageId: string }
  scheduledTask?: ScheduledTaskMetadata
  id: string
  type: 'user' | 'assistant' | 'system' | 'tool_use' | 'tool_result'
  content: unknown
  bodyTruncated?: boolean
  toolUseResult?: unknown
  /** The issuing assistant record, independent of the sequential parentUuid. */
  sourceToolAssistantUUID?: string
  timestamp: string
  model?: string
  usage?: MessageUsage
  /**
   * Identity of the API response `usage` belongs to, when it has one.
   *
   * A single assistant reply is persisted as one line per content block, each repeating the
   * whole `usage` object, so any consumer that totals usage must count a given key once.
   * Computed here (rather than by each consumer) so the rule lives in one place; absent when
   * the line carries no message id, which by the same convention means "always count it".
   */
  usageKey?: string
  parentUuid?: string
  parentToolUseId?: string
  isSidechain?: boolean
  cwd?: string
}

export type SessionMessagesWithEvidence = {
  messages: MessageEntry[]
  transcriptEvidenceComplete: boolean
}

/**
 * Callers that render the session timeline want the root transcript only: the
 * linked subagent tool stream is fetched per Agent card from
 * `/subagents/by-tool`, and merging it here made one real session 542 MB —
 * past the 536,870,888-character string limit, where Chromium silently hands
 * back an empty body and the app shows `Unexpected end of JSON input`.
 *
 * Server-side consumers (rewind checkpoints, team task anchors, workspace
 * change attribution) still need the merged view, which is why the default
 * stays `true`.
 */
export type SessionMessagesOptions = {
  includeSubagents?: boolean
  /**
   * Parse without tool output bodies, for callers that read only tool identity
   * and outcome, charging what is read and kept to this budget.
   */
  omitToolOutputs?: TranscriptReadBudget
}

/**
 * One request's allowance for transcript reads. Pass the same budget to every
 * read the request keeps in memory together (messages and file-history
 * snapshots); exceeding either limit throws `overBudgetError`.
 */
export type TranscriptReadBudget = {
  /** Bounds parse time and transient garbage, which grow with the source. */
  maxSourceBytes: number
  /** Bounds what stays in memory once outputs are dropped. */
  maxRetainedBytes: number
  overBudgetError: ApiError
  signal?: AbortSignal
  sourceBytes: number
  retainedBytes: number
}

export function createTranscriptReadBudget(
  limits: Pick<TranscriptReadBudget, 'maxSourceBytes' | 'maxRetainedBytes' | 'overBudgetError' | 'signal'>,
): TranscriptReadBudget {
  return { ...limits, sourceBytes: 0, retainedBytes: 0 }
}

function chargeRetained(budget: TranscriptReadBudget, bytes: number): void {
  budget.retainedBytes += bytes
  if (budget.retainedBytes > budget.maxRetainedBytes) throw budget.overBudgetError
}

/** Workspace status keeps one baseline per tracked path. */
const MAX_FILE_HISTORY_BASELINE_PATHS = 10_000

/**
 * A sourced receipt may precede its call, and other tools can reuse its id.
 * Keep only a possible agent link until the full batch can resolve ownership.
 * Returns whether the entry changed.
 */
function omitEntryToolOutputs(entry: RawEntry, agentLink: (content: unknown) => string): boolean {
  let changed = false
  if (entry.toolUseResult !== undefined) {
    delete entry.toolUseResult
    changed = true
  }
  const content = entry.message?.content
  if (!Array.isArray(content)) return changed
  entry.message!.content = content.map((block: unknown) => {
    if (!block || typeof block !== 'object') return block
    const record = block as Record<string, unknown>
    if (record.type === 'tool_result' && record.content !== undefined && record.content !== '') {
      changed = true
      return { ...record, content: typeof record.tool_use_id === 'string' ? agentLink(record.content) : '' }
    }
    const source = record.type === 'image' ? record.source as Record<string, unknown> | undefined : undefined
    if (source && typeof source === 'object' && 'data' in source) {
      changed = true
      return { ...record, source: { type: source.type, media_type: source.media_type } }
    }
    return block
  })
  return changed
}

type SubagentMessagesResult = {
  messages: MessageEntry[]
  subagentEvidenceComplete: boolean
}

export type SessionTaskNotification = {
  taskId: string
  toolUseId: string
  /** Transcript owner for nested lifecycle events. Undefined is root/legacy. */
  ownerAgentId?: string
  status: 'completed' | 'failed' | 'stopped'
  workflowRunId?: string
  summary?: string
  result?: string
  outputFile?: string
  timestamp?: string
}

export { sessionTaskNotificationIdentity }

export type TranscriptUsageSnapshot = CostDisplay & {
  source: 'transcript'
  totalCostUSD: number
  hasUnknownModelCost: boolean
  totalAPIDuration: number
  totalDecodeDuration: number
  totalTtftDuration: number
  totalDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadInputTokens: number
  totalCacheCreationInputTokens: number
  totalWebSearchRequests: number
  models: Array<CostDisplay & CostTotals & {
    model: string
    displayName: string
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
    webSearchRequests: number
    contextWindow: number
    maxOutputTokens: number
  }>
}

export type TranscriptMetadataSnapshot = {
  model?: string
  cwd?: string
  version?: string
}

export type TranscriptContextEstimate = {
  categories: Array<{
    name: string
    tokens: number
    color: string
    isDeferred?: boolean
  }>
  totalTokens: number
  maxTokens: number
  rawMaxTokens: number
  percentage: number
  gridRows: Array<Array<{
    color: string
    isFilled: boolean
    categoryName: string
    tokens: number
    percentage: number
    squareFullness: number
  }>>
  model: string
  memoryFiles: Array<{ path: string; type: string; tokens: number }>
  mcpTools: Array<{ name: string; serverName: string; tokens: number; isLoaded?: boolean }>
  agents: Array<{ agentType: string; source: string; tokens: number }>
  apiUsage: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  }
}

/** Raw entry parsed from a single JSONL line */
type RawEntry = {
  selectedCommand?: unknown
  commandMaterials?: unknown
  isSynthetic?: boolean
  origin?: { kind?: unknown }
  scheduledTask?: unknown
  type?: string
  subtype?: string
  content?: unknown
  uuid?: string
  messageId?: string
  parentUuid?: string | null
  logicalParentUuid?: string | null
  parent_tool_use_id?: string | null
  sourceToolAssistantUUID?: string
  isSidechain?: boolean
  isMeta?: boolean
  forkedFrom?: unknown
  cwd?: string
  message?: {
    role?: string
    content?: unknown
    model?: string
    id?: string
    type?: string
    usage?: TranscriptUsage
  }
  timestamp?: string
  version?: string
  snapshot?: {
    messageId?: string
    trackedFileBackups?: Record<string, unknown>
    completedFileBackups?: Record<string, unknown>
    timestamp?: string
  }
  customTitle?: string
  agentProfile?: 'standard' | 'lean'
  permissionMode?: string
  worktreeSession?: PersistedWorktreeSession | null
  title?: string
  [key: string]: unknown
}

type RawMessageUsage = NonNullable<RawEntry['message']>['usage']

function toolResultSource(source: unknown) {
  return typeof source === 'string' && source.trim() ? { sourceToolAssistantUUID: source } : {}
}

type TranscriptContextAccumulator = {
  latestModel: string | null
  latestUsage: {
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
  } | null
  estimatedTokensFromMessages: number
  estimatedTokensAfterUsage: number
  transcriptHasMediaInput: boolean
}

/**
 * What this line's `usage` adds to its reply's running total, or null when the line is not
 * billable (e.g. inherited by a fork).
 *
 * Claude Code writes one JSONL line per content block of an assistant message, each carrying a
 * `usage` object — a reply with thinking, text and 12 tool_use blocks is 14 lines. Summing raw
 * lines overstated real transcripts by 2.2x, while keeping only the first line under-counted
 * replies whose first line was written with zero/partial usage. Keep the largest counters
 * and the last reported cost, even if a correction did not add any tokens.
 *
 * Rules (and the key shape) come from `usageAccounting.ts` so every reader of a transcript
 * agrees about what one session cost.
 */
function claimUsageRecord(
  entry: RawEntry,
  ledger: UsageLedger,
  report: ReturnType<typeof usageReports>[number],
): { key: string | null; increment: UsageIncrement } | null {
  const record = entry as unknown as Record<string, unknown>
  const identity = {
    version: record.version,
    sessionId: record.sessionId,
    requestId: record.requestId,
    messageId: entry.message?.id,
    forkedFrom: record.forkedFrom,
  }
  if (!isBillableUsageRecord(identity)) return null
  const key = usageRecordKey(identity, report.suffix)
  if (key !== null && !ledger.has(key) && (ledger.size >= 50_000 || key.length > 4096)) {
    throw new ApiError(413, 'Usage inspection exceeds its record budget', 'HISTORY_INSPECTION_LIMIT')
  }
  return { key, increment: claimUsageIncrement(ledger, key, report.tokens, report) }
}

function createTranscriptContextAccumulator(): TranscriptContextAccumulator {
  return {
    latestModel: null,
    latestUsage: null,
    estimatedTokensFromMessages: 0,
    estimatedTokensAfterUsage: 0,
    transcriptHasMediaInput: false,
  }
}

function accumulateTranscriptContext(
  state: TranscriptContextAccumulator,
  entry: RawEntry,
): void {
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
    state.latestUsage = null
    state.estimatedTokensFromMessages = 0
    state.estimatedTokensAfterUsage = 0
    state.transcriptHasMediaInput = false
  }

  if (typeof entry.message?.model === 'string') {
    state.latestModel = entry.message.model
  }

  if (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'attachment'
  ) {
    const message = { ...entry, type: entry.type }
    const tokens = roughTokenCountEstimationForMessage(message)
    state.estimatedTokensFromMessages += tokens
    state.estimatedTokensAfterUsage += tokens
    if (!state.transcriptHasMediaInput && hasMediaInput([message])) {
      state.transcriptHasMediaInput = true
    }
  }

  const usage = entry.message?.usage
  const model = entry.message?.model
  if (!usage || typeof model !== 'string') return

  const inputTokens =
    typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const outputTokens =
    typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  const cacheReadInputTokens =
    typeof usage.cache_read_input_tokens === 'number'
      ? usage.cache_read_input_tokens
      : 0
  const cacheCreationInputTokens = contextCacheCreationTokens(usage)

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadInputTokens === 0 &&
    cacheCreationInputTokens === 0
  ) {
    return
  }

  state.latestUsage = {
    model,
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  }
  state.estimatedTokensAfterUsage = 0
}

function resolveTranscriptContextUsage(
  state: TranscriptContextAccumulator,
): NonNullable<TranscriptContextAccumulator['latestUsage']> | null {
  if (state.latestUsage) return state.latestUsage
  if (!state.latestModel) return null
  return {
    model: state.latestModel,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  }
}

function normalizeMessageUsage(usage: RawMessageUsage): MessageUsage | undefined {
  if (!usage) return undefined

  const normalized: MessageUsage = {}
  if (typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens)) {
    normalized.input_tokens = usage.input_tokens
  }
  if (typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens)) {
    normalized.output_tokens = usage.output_tokens
  }
  if (
    typeof usage.cache_read_input_tokens === 'number' &&
    Number.isFinite(usage.cache_read_input_tokens)
  ) {
    normalized.cache_read_input_tokens = usage.cache_read_input_tokens
  }
  const cacheCreation = cacheCreationTokens(usage)
  if (cacheCreation > 0 || usage.cache_creation_input_tokens === 0) {
    normalized.cache_creation_input_tokens = cacheCreation
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

type SessionListSummaryCacheEntry = {
  signature: string
  summary: SessionListSummary
}

/** Index rows minus the transcripts the index could not project, which are read from disk. */
type DegradedListPlan = {
  excludedPaths: ReadonlySet<string>
  revision: string
}

/** The index's own list order: modified_at_ms DESC, session_id ASC, transcript_path ASC. */
function compareIndexedListRows(left: IndexedSessionRow, right: IndexedSessionRow): number {
  const byTime = Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt)
  if (byTime) return byTime
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  if (left.transcriptPath !== right.transcriptPath) return left.transcriptPath < right.transcriptPath ? -1 : 1
  return 0
}

const DEFAULT_SESSION_LIST_CACHE_MAX_ENTRIES = 16
const DEFAULT_SESSION_LIST_SUMMARY_CACHE_MAX_ENTRIES = 20_000
const SESSION_LIST_SUMMARY_CONCURRENCY = 2
const SESSION_LIST_FALLBACK_SLOW_MS = 1_000
const SESSION_LIST_FALLBACK_SLOW_COOLDOWN_MS = 60_000

const TEAM_WORKER_ENTRYPOINT = 'claude-desktop-team-worker'
const VALID_SESSION_PERMISSION_MODES = new Set([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
])
const VALID_SESSION_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

type ContentBlock = Record<string, unknown>

const USER_INTERRUPTION_TEXTS = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
])

const NO_RESPONSE_REQUESTED_TEXT = 'No response requested.'
const TASK_NOTIFICATION_RE = /^<task-notification>\s*[\s\S]*<\/task-notification>$/i
const TASK_NOTIFICATION_BLOCK_RE = /<task-notification>\s*[\s\S]*?<\/task-notification>/i
const TASK_NOTIFICATION_BLOCKS_RE = /<task-notification>\s*[\s\S]*?<\/task-notification>/gi
const PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE = 'agentmates-task-notification'
const TASK_NOTIFICATION_ENTRY_TYPES = new Set([
  PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE,
  ...LEGACY_TASK_NOTIFICATION_ENTRY_TYPES,
])
const PROVIDER_MODEL_ALIAS_SEPARATORS = ['-', '_', ':', '/', '.', ' ']

function normalizeProviderModelAlias(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/i, '')
    .replace(/:1m$/i, '')
    .trim()
}

function providerModelLooksRelated(
  transcriptModel: string,
  configuredModel: string,
): boolean {
  const transcript = normalizeProviderModelAlias(transcriptModel)
  const configured = normalizeProviderModelAlias(configuredModel)
  if (!transcript || !configured) return false
  if (transcript === configured) return true

  const shorter = Math.min(transcript.length, configured.length)
  if (shorter < 6) return false

  return PROVIDER_MODEL_ALIAS_SEPARATORS.some((separator) => (
    transcript.startsWith(`${configured}${separator}`) ||
    configured.startsWith(`${transcript}${separator}`)
  ))
}

type FileIdentity = { dev: bigint, ino: bigint }

async function statFileIdentity(filePath: string): Promise<FileIdentity | null> {
  try {
    const stat = await fs.stat(filePath, { bigint: true })
    return { dev: stat.dev, ino: stat.ino }
  } catch {
    return null
  }
}

function isSameFileIdentity(left: FileIdentity, right: FileIdentity | null): boolean {
  return right !== null && left.dev === right.dev && left.ino === right.ino
}

// Copy only the surviving members of oversized metadata. Their original bytes
// preserve escaped strings, nested extensions and numbers beyond JS precision.
async function appendMetadataFields(
  file: TranscriptSource,
  target: fs.FileHandle,
  fields: Map<string, MetadataFieldRange>,
  overrides: object,
): Promise<void> {
  const source = await fs.open(file.filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!isSameFileIdentity(file.version, await source.stat({ bigint: true }))) {
      throw ApiError.conflict('Session changed during clear')
    }
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (const [key, { byteStart, byteEnd }] of fields) {
      if (Object.hasOwn(overrides, key)) continue
      await target.writeFile(',')
      for (let position = byteStart; position < byteEnd;) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, byteEnd - position), position)
        if (!bytesRead) throw ApiError.conflict('Session changed while preserving metadata')
        await target.writeFile(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
    }
  } finally {
    await source.close()
  }
}

// Individually readable patches can exceed the cold reader's projection
// budget once combined into one oversized record. Check before publication.
async function verifyClearedMetadata(filePath: string): Promise<void> {
  let records = 0
  const scan = await streamSessionMetadata(filePath, entry => {
    if (entry.type === 'session-meta') records++
  }).catch(error => {
    if (error instanceof ApiError && error.code === 'SESSION_METADATA_TOO_LARGE') {
      throw ApiError.conflict('Merged session metadata exceeds the cold reader budget')
    }
    throw error
  })
  if (records !== 1 || scan.omittedRecords || scan.nextOffset !== scan.scannedBytes) {
    throw ApiError.conflict('Cannot verify preserved session metadata')
  }
}

function assertCreationProject(workDir: string, expected: FileIdentity): void {
  const current = lstatSync(workDir, { bigint: true, throwIfNoEntry: false })
  if (!current?.isDirectory() || !isSameFileIdentity(expected, current)) {
    throw ApiError.conflict('Session project could not be verified')
  }
}

// ============================================================================
// Service
// ============================================================================

type SharedSessionMutationState = {
  epoch: number
  bypass: {
    completionMarker: string | null
    requiresAdditionalCompletion: boolean
  } | null
}

const sharedSessionMutationStates = new WeakMap<LocalIndexGateway, SharedSessionMutationState>()

function getSharedSessionMutationState(
  gateway: LocalIndexGateway,
): SharedSessionMutationState {
  const existing = sharedSessionMutationStates.get(gateway)
  if (existing) return existing
  const created: SharedSessionMutationState = { epoch: 0, bypass: null }
  sharedSessionMutationStates.set(gateway, created)
  return created
}

// Read-time evidence only: spreads preserve it, JSON serialization does not.
// A malformed before map must not become indistinguishable from a valid {}.
const malformedFileHistoryBefore = Symbol('malformed-file-history-before')

export function hasMalformedFileHistoryBefore(snapshot: FileHistorySnapshot): boolean {
  return (snapshot as FileHistorySnapshot & { [malformedFileHistoryBefore]?: true })[malformedFileHistoryBefore] === true
}

// Only the continuation of a successful user append can attest to a pre-send Stop.
const stoppedBeforeDispatch = Symbol('stoppedBeforeDispatch')

export class SessionService {
  // Startup and init may use different instances; cleanup must wait for metadata transfer.
  private static readonly metadataMutations = new Map<string, Promise<void>>()
  // Creation receipts belong to their writer, but deletion invalidates every
  // live reader of the same storage root, even when it uses another index.
  private static readonly instances = new Set<WeakRef<SessionService>>()
  private static readonly collected = new FinalizationRegistry<WeakRef<SessionService>>(ref => {
    SessionService.instances.delete(ref)
  })
  // Only the original writer has the launch proof. A null entry is a spent
  // request and prevents a delayed retry from creating a second placeholder.
  private static readonly creationRequests = new Map<string, string | null>()
  // Titles and task notifications can already hold an append descriptor
  // when another service instance starts a rewind on the same file.
  private static readonly pendingAppends = new Map<string, number>()

  private async withMetadataMutation<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const key = this.memorySessionKey(sessionId)
    const previous = SessionService.metadataMutations.get(key) ?? Promise.resolve()
    const next = previous.then(task)
    const tail = next.then(() => {}, () => {})
    SessionService.metadataMutations.set(key, tail)
    try {
      return await next
    } finally {
      if (SessionService.metadataMutations.get(key) === tail) {
        SessionService.metadataMutations.delete(key)
      }
    }
  }

  private readonly uiFileHistoryReads = new Map<string, Promise<RawEntry[]>>()
  private readonly inspectionSnapshots = new Map<string, Promise<SessionInspectionTranscriptSnapshot | null>>()

  private providerService = new ProviderService()
  // Keep launch state available when retention disables or removes transcripts.
  // Scope keys by config directory so test/embedded server instances cannot mix state.
  private readonly memoryLaunchInfo = new Map<string, SessionLaunchInfo>()
  // Creation or a valid runtime metadata update establishes a session lifetime
  // independently of its transcript. Cleanup can remove that file before the
  // next runtime update supplies memoryLaunchInfo.
  // Prewarm and composer expertise changes keep an empty session replaceable.
  // A null receipt keeps history readable after first use.
  private readonly knownSessions = new Map<string, PlaceholderReceipt | null>()
  private readonly privateTitles = new Map<string, Set<string>>()

  shouldPersistSession(): boolean {
    return getSettings_DEPRECATED()?.cleanupPeriodDays !== 0
  }

  private memorySessionKey(sessionId: string, scope = this.getConfigDir()): string {
    return `${scope}:${sessionId}`
  }

  /** Creation or a previous launch can outlive retention cleanup, but not explicit deletion. */
  hasSessionLifetime(sessionId: string): boolean {
    const key = this.memorySessionKey(sessionId)
    return this.knownSessions.has(key) || this.memoryLaunchInfo.has(key)
  }

  private rememberPrivateTitle(sessionId: string, title: string): void {
    const key = this.memorySessionKey(sessionId)
    const titles = this.privateTitles.get(key) ?? new Set<string>()
    titles.add(title)
    this.privateTitles.set(key, titles)
  }

  private canPersistTitle(sessionId: string, title: string): boolean {
    return this.shouldPersistSession() &&
      !this.privateTitles.get(this.memorySessionKey(sessionId))?.has(title)
  }

  private readonly subagentLookupCache = new Map<string, { version: string; transcript: SubagentTranscript }>()
  private readonly historyRecoveryCache = new Map<string, SessionHistoryRecovery>()
  private readonly metadataProjectionCache = new Map<string, SessionMetadataProjection & { signature: string }>()
  private readonly metadataProjectionRequests = new Map<string, Promise<SessionMetadataProjection>>()
  private readonly indexedWorkDirs = new Map<string, Promise<string | null>>()

  private readonly sessionHistoryRequests = new Map<string, Promise<{
    messages: MessageEntry[]
    taskNotifications: SessionTaskNotification[]
  }>>()

  private readonly pendingTaskNotificationWrites = new Map<
    string,
    Set<{
      controller: AbortController
      promise: Promise<void>
      notification: SessionTaskNotification
      persisted: boolean
    }>
  >()
  private readonly taskNotificationMutationEpochs = new Map<string, number>()

  async drainForMigration(): Promise<void> {
    const writes = [...this.pendingTaskNotificationWrites.values()].flatMap(entries => [...entries].map(entry => entry.promise))
    await Promise.all(writes)
  }
  private readonly clearingTaskNotificationSessions = new Set<string>()

  private readonly localIndexGateway: LocalIndexGateway
  private readonly now: () => number
  private readonly indexFailureCooldownMs: number
  private readonly shadowComparisonMinIntervalMs: number
  private readonly recordShadowComparison: (comparison: SessionListShadowComparison) => void
  private readonly targetedEntryReader: typeof readSessionEntriesByLocator
  private indexFailureCooldownUntil = 0
  private observedSharedMutationEpoch: number
  private lastShadowComparisonSignature: string | null = null
  private lastShadowComparisonRecordedAt = Number.NEGATIVE_INFINITY
  private lastSessionListFallbackSlowAt = Number.NEGATIVE_INFINITY

  private readonly sessionListCacheTtlMs = 5_000
  private readonly sessionListCacheMaxEntries: number
  private readonly sessionListSummaryCacheMaxEntries: number
  private readonly sessionListCache = new Map<string, {
    expiresAt: number
    result: { sessions: SessionListItem[]; total: number }
  }>()
  private readonly sessionListRequests = new Map<
    string,
    Promise<{ sessions: SessionListItem[]; total: number }>
  >()
  private sessionListCacheGeneration = 0
  private readonly sessionListSummaryCache = new Map<string, SessionListSummaryCacheEntry>()
  private readonly sessionListSummaryRequests = new Map<string, Promise<SessionListSummary>>()
  private activeSessionListCacheScope: string | null = null
  private readonly projectHistory: ProjectSessionHistory

  constructor(
    localIndexGateway: LocalIndexGateway = localIndexCoordinator,
    options: SessionServiceLocalIndexOptions = {},
  ) {
    const instance = new WeakRef(this)
    SessionService.instances.add(instance)
    SessionService.collected.register(this, instance)
    this.localIndexGateway = localIndexGateway
    this.observedSharedMutationEpoch = getSharedSessionMutationState(localIndexGateway).epoch
    this.now = options.now ?? Date.now
    this.indexFailureCooldownMs = options.indexFailureCooldownMs ?? 5_000
    this.shadowComparisonMinIntervalMs = options.shadowComparisonMinIntervalMs ?? 30_000
    this.sessionListCacheMaxEntries = this.normalizeCacheCapacity(
      options.sessionListCacheMaxEntries,
      DEFAULT_SESSION_LIST_CACHE_MAX_ENTRIES,
    )
    this.sessionListSummaryCacheMaxEntries = this.normalizeCacheCapacity(
      options.sessionListSummaryCacheMaxEntries,
      DEFAULT_SESSION_LIST_SUMMARY_CACHE_MAX_ENTRIES,
    )
    this.recordShadowComparison = options.recordShadowComparison ?? ((comparison) => {
      void diagnosticsService.recordEvent({
        type: 'local_index_session_shadow_comparison',
        severity: comparison.matched ? 'info' : 'warn',
        summary: comparison.matched
          ? 'Local session index shadow comparison matched'
          : 'Local session index shadow comparison differed',
        details: comparison,
      })
    })
    this.targetedEntryReader = options.targetedEntryReader ?? readSessionEntriesByLocator
    this.projectHistory = new ProjectSessionHistory({
      now: this.now,
      scope: () => this.getConfigDir(),
      revision: () => this.projectHistoryRevision(),
      mutation: () => `${this.getConfigDir()}:${getSharedSessionMutationState(this.localIndexGateway).epoch}:${readSessionArchiveSnapshot(this.getConfigDir()).revision}`,
      load: () => this.loadProjectHistoryRows(),
      // Classify the catalog from the full decisions in state.sessions. Only
      // catalog rows can supply sidebar IDs, never a leftover decision alone.
      archiveSnapshot: () => ({ ...readSessionArchiveSnapshot(this.getConfigDir()), ids: new Set<string>() }),
      hydrate: async (row, archived) => {
        try {
          await this.validateIndexedTranscriptPath(
            row.transcriptPath, row.projectPath, row.id, await fs.realpath(this.getProjectsDir()),
          )
          return await this.hydrateIndexedSession(row, undefined, archived)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          this.markIndexReadFailure()
          throw new ApiError(409, 'Project history changed; retry from the first page', 'PROJECT_HISTORY_CHANGED')
        }
      },
    })
  }

  private normalizeCacheCapacity(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value
      : fallback
  }

  private sessionListCacheKey(options: SessionListOptions | undefined, scope = this.getConfigDir()): string {
    return JSON.stringify({
      scope,
      project: options?.project ?? null,
      limit: options?.limit ?? 50,
      offset: options?.offset ?? 0,
      archived: options?.archived ?? false,
      archiveRevision: readSessionArchiveSnapshot(scope).revision,
    })
  }

  private cloneSessionListResult(result: { sessions: SessionListItem[]; total: number }): { sessions: SessionListItem[]; total: number } {
    return {
      total: result.total,
      sessions: result.sessions.map((session) => ({ ...session })),
    }
  }

  private invalidateSessionListCache(): void {
    this.sessionListCache.clear()
    this.sessionListCacheGeneration += 1
    const sharedState = getSharedSessionMutationState(this.localIndexGateway)
    sharedState.epoch += 1
    sharedState.bypass = this.readIndexMutationBypass()
    this.observedSharedMutationEpoch = sharedState.epoch
  }

  private syncIndexedSessionTitle(sessionId: string, title: string): void {
    // Title entries are tiny, authoritative mutations. Patch an existing index
    // row immediately so a cold restart cannot briefly serve the older title
    // while the transcript watcher is still queued. The watcher still performs
    // the full source projection (fingerprint, locators, and metadata) later.
    this.localIndexGateway.updateSessionTitle?.(sessionId, title)
  }

  private prepareSessionListCaches(scope: string): void {
    if (this.activeSessionListCacheScope !== scope) {
      this.sessionListCache.clear()
      this.sessionListSummaryCache.clear()
      this.sessionListCacheGeneration += 1
      this.activeSessionListCacheScope = scope
    }

    const now = this.now()
    for (const [key, entry] of this.sessionListCache) {
      if (entry.expiresAt <= now) this.sessionListCache.delete(key)
    }
  }

  private touchSessionListCacheEntry(
    key: string,
    entry: { expiresAt: number; result: { sessions: SessionListItem[]; total: number } },
  ): void {
    this.sessionListCache.delete(key)
    this.sessionListCache.set(key, entry)
  }

  private enforceSessionListCacheCapacity(): void {
    while (this.sessionListCache.size > this.sessionListCacheMaxEntries) {
      const oldestKey = this.sessionListCache.keys().next().value
      if (oldestKey === undefined) break
      this.sessionListCache.delete(oldestKey)
    }
  }

  private enforceSessionListSummaryCacheCapacity(): void {
    while (this.sessionListSummaryCache.size > this.sessionListSummaryCacheMaxEntries) {
      const oldestKey = this.sessionListSummaryCache.keys().next().value
      if (oldestKey === undefined) break
      this.sessionListSummaryCache.delete(oldestKey)
    }
  }

  private syncSharedMutationEpoch(): void {
    const sharedState = getSharedSessionMutationState(this.localIndexGateway)
    if (sharedState.epoch === this.observedSharedMutationEpoch) return
    this.sessionListCache.clear()
    this.sessionListCacheGeneration += 1
    this.observedSharedMutationEpoch = sharedState.epoch
  }

  private readIndexMutationBypass(): NonNullable<SharedSessionMutationState['bypass']> {
    try {
      const status = this.localIndexGateway.getPublicStatus()
      return {
        completionMarker: status.lastUpdatedAt,
        requiresAdditionalCompletion: status.state === 'building',
      }
    } catch {
      return {
        completionMarker: 'unavailable',
        requiresAdditionalCompletion: true,
      }
    }
  }

  private markIndexReadFailure(): void {
    this.indexFailureCooldownUntil = Math.max(
      this.indexFailureCooldownUntil,
      this.now() + this.indexFailureCooldownMs,
    )
  }

  private getUsableIndexMode(): 'shadow' | 'on' | null {
    let mode: 'off' | 'shadow' | 'on'
    try {
      mode = this.localIndexGateway.getMode()
    } catch {
      this.markIndexReadFailure()
      return null
    }
    if (mode === 'off' || this.now() < this.indexFailureCooldownUntil) return null

    let status: LocalIndexStatus
    try {
      status = this.localIndexGateway.getPublicStatus()
    } catch {
      this.markIndexReadFailure()
      return null
    }

    if (!this.passesMutationBypass(status, status.state === 'ready')) return null

    if (status.state === 'off' || status.state === 'degraded') return null
    try {
      if (status.state !== 'building' && !this.localIndexGateway.isSessionScopeReady()) {
        return null
      }
    } catch {
      this.markIndexReadFailure()
      return null
    }
    return mode
  }

  /**
   * After an app mutation, index reads wait until the index completes a
   * reconciliation that started after it. `servable` says whether the current
   * snapshot could be served at all once that has happened.
   */
  private passesMutationBypass(status: LocalIndexStatus, servable: boolean): boolean {
    const sharedState = getSharedSessionMutationState(this.localIndexGateway)
    if (sharedState.bypass === null) return true
    if (!servable || status.lastUpdatedAt === sharedState.bypass.completionMarker) {
      return false
    }
    if (sharedState.bypass.requiresAdditionalCompletion) {
      sharedState.bypass = {
        completionMarker: status.lastUpdatedAt,
        requiresAdditionalCompletion: false,
      }
      return false
    }
    sharedState.bypass = null
    return true
  }

  /**
   * A degraded index whose failures all belong to individual transcripts is
   * still a complete snapshot of every other transcript. Session lists keep
   * serving it and read only those transcripts from disk, instead of scanning
   * every JSONL because a handful could not be projected. Only called once
   * `getUsableIndexMode()` has declined the index.
   */
  private getDegradedListPlan(): DegradedListPlan | null {
    const gateway = this.localIndexGateway
    if (!gateway.getSourceScopedFailurePaths) return null
    try {
      if (gateway.getMode() !== 'on' || this.now() < this.indexFailureCooldownUntil) return null
      const status = gateway.getPublicStatus()
      if (status.state !== 'degraded') return null
      const failedPaths = gateway.getSourceScopedFailurePaths()
      if (!failedPaths) return null
      if (!this.passesMutationBypass(status, true)) return null
      const excludedPaths = new Set(failedPaths.map(filePath => path.resolve(filePath)))
      return {
        excludedPaths,
        revision: JSON.stringify([status.lastUpdatedAt, [...excludedPaths].sort()]),
      }
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  /** Whether a degraded-list read may still trust the rows it has collected. */
  private degradedListRemainsServable(): boolean {
    try {
      const status = this.localIndexGateway.getPublicStatus()
      if (status.state === 'off') return false
      if (status.state !== 'degraded') return true
      return this.localIndexGateway.getSourceScopedFailurePaths?.() != null
    } catch {
      return false
    }
  }

  /** Rows for excluded root transcripts, summarized from disk like the file-mode list. */
  private async readExcludedTranscriptRows(
    plan: DegradedListPlan,
    scope: string,
    projectDir?: string,
    unknownIds = new Set<string>(),
  ): Promise<IndexedSessionRow[]> {
    const projectsDir = path.resolve(this.getProjectsDir())
    const projectsRoot = await fs.realpath(projectsDir)
    const rows: IndexedSessionRow[] = []
    for (const filePath of plan.excludedPaths) {
      const physicalProjectDir = path.basename(path.dirname(filePath))
      if (path.dirname(path.dirname(filePath)) !== projectsDir) continue
      if (projectDir !== undefined && physicalProjectDir !== projectDir) continue
      const sessionId = path.basename(filePath, '.jsonl')
      try {
        const stat = await this.validateIndexedTranscriptPath(filePath, physicalProjectDir, sessionId, projectsRoot)
        const summary = await this.getCachedSessionListSummary(filePath, physicalProjectDir, stat, scope)
        if (!summary.isTeamWorker) {
          rows.push({ ...summary, id: sessionId, projectPath: physicalProjectDir, transcriptPath: filePath })
        }
      } catch { unknownIds.add(sessionId) }
    }
    return rows
  }

  private indexStatusRemainsUsable(): boolean {
    try {
      const status = this.localIndexGateway.getPublicStatus()
      return status.state !== 'off' && status.state !== 'degraded'
    } catch {
      return false
    }
  }

  private cloneSessionListSummary(summary: SessionListSummary): SessionListSummary {
    return {
      ...summary,
      repository: summary.repository ? { ...summary.repository } : undefined,
      worktreeSession: summary.worktreeSession
        ? { ...summary.worktreeSession }
        : summary.worktreeSession,
    }
  }

  private latestTimestamp(current: string | null, candidate: unknown): string | null {
    if (typeof candidate !== 'string') return current
    const candidateTime = Date.parse(candidate)
    if (!Number.isFinite(candidateTime)) return current
    if (!current) return candidate
    const currentTime = Date.parse(current)
    return !Number.isFinite(currentTime) || candidateTime > currentTime
      ? candidate
      : current
  }

  private metadataMatchesLaunchInfo(
    launchInfo: SessionLaunchInfo | null,
    metadata: RuntimeModes & {
      workDir: string
      cliRuntimeId?: ClaudeCodeRuntimeId
      repository?: PreparedSessionWorkspace['repository']
      additionalDirectories?: string[]
      permissionMode?: string
      runtimeProviderId?: string | null
      runtimePreserveProvider?: boolean
      runtimeAccountRevision?: string
      runtimeModelId?: string
      effortLevel?: string
    },
  ): boolean {
    if (!launchInfo) return false
    if ((metadata.cliRuntimeId === 'bundled' || metadata.cliRuntimeId === 'installed') && launchInfo.cliRuntimeId !== metadata.cliRuntimeId) return false
    if (metadata.additionalDirectories !== undefined && JSON.stringify(launchInfo.additionalDirectories ?? []) !== JSON.stringify(metadata.additionalDirectories)) return false
    if (normalizeDriveRootPathForPlatform(launchInfo.workDir) !== metadata.workDir) {
      return false
    }
    if (
      JSON.stringify(launchInfo.repository ?? null) !==
      JSON.stringify(metadata.repository ?? null)
    ) {
      return false
    }
    if (
      metadata.permissionMode &&
      VALID_SESSION_PERMISSION_MODES.has(metadata.permissionMode) &&
      launchInfo.permissionMode !== metadata.permissionMode
    ) {
      return false
    }
    const provider = resolveLaunchProvider(metadata, launchInfo)
    if (launchInfo.runtimeProviderId !== provider.runtimeProviderId ||
        launchInfo.runtimePreserveProvider !== provider.runtimePreserveProvider ||
        launchInfo.runtimeAccountRevision !== provider.runtimeAccountRevision) {
      return false
    }
    if (metadata.runtimeModelId && launchInfo.runtimeModelId !== metadata.runtimeModelId) {
      return false
    }
    if (launchInfo.effortLevel !== resolveSessionEffortLevel(metadata, launchInfo.effortLevel)) {
      return false
    }
    const modes = resolveSessionModes(metadata, launchInfo)
    return modes.openAIFastMode === launchInfo.openAIFastMode &&
      modes.claudeFastMode === launchInfo.claudeFastMode &&
      modes.ultracode === launchInfo.ultracode
  }

  private async readIndexedListSummary(
    filePath: string,
    projectDir: string,
    stat: Stats,
    field: 'title' | 'workDir' = 'title',
  ): Promise<SessionListSummary | null> {
    const gateway = this.localIndexGateway
    if (!gateway.getSessionSummaryCandidate || this.getUsableIndexMode() !== 'on') return null
    const epoch = getSharedSessionMutationState(gateway).epoch
    try {
      const revision = gateway.getSessionReadRevision?.()
      const candidate = gateway.getSessionSummaryCandidate(filePath, projectDir, path.basename(filePath, '.jsonl'), field)
      if (!candidate) return null
      const { page, summary } = candidate
      if (page.source.parserVersion !== SESSION_SUMMARY_PARSER_VERSION ||
          page.source.size !== stat.size || page.source.mtimeMs !== stat.mtimeMs) return null
      const result = await this.targetedEntryReader({
        transcriptPath: filePath, projectsRoot: this.getProjectsDir(), expectedProjectDir: projectDir, page,
      })
      if (!result?.entries.length || epoch !== getSharedSessionMutationState(gateway).epoch ||
          revision !== gateway.getSessionReadRevision?.() || this.getUsableIndexMode() !== 'on') return null
      if (field === 'workDir') {
        const last = result.entries.at(-1)!
        const directory = last.type === 'session-meta'
          ? result.entries.findLast(row => row.type === 'session-meta' && typeof row.workDir === 'string')?.workDir
          : last.cwd
        // A lossy decoded folder or a stale summary cannot authorize workspace access.
        return typeof directory === 'string' && directory.trim() && normalizeDriveRootPathForPlatform(directory) === summary.workDir
          ? summary : null
      }
      const entry = result.entries[0] as RawEntry
      let title: string | null = null
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') title = entry.customTitle
      if (entry.type === 'ai-title' && entry.aiTitle) title = cleanSessionTitleSource(String(entry.aiTitle))
      if (entry.type === 'user' && !entry.isMeta && !entry.isSynthetic && entry.message?.role === 'user') {
        title = extractTranscriptUserTitle(entry.message.content)
      }
      return title === summary.title ? summary : null
    } catch {
      return null
    }
  }

  private async getCachedSessionListSummary(
    filePath: string,
    projectDir: string,
    stat: Stats,
    scope: string,
  ): Promise<SessionListSummary> {
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    const cached = this.sessionListSummaryCache.get(filePath)
    if (cached?.signature === signature) {
      this.sessionListSummaryCache.delete(filePath)
      this.sessionListSummaryCache.set(filePath, cached)
      return this.cloneSessionListSummary(cached.summary)
    }

    const generation = this.sessionListCacheGeneration
    const requestKey = `${generation}:${filePath}:${signature}`
    const inFlight = this.sessionListSummaryRequests.get(requestKey)
    if (inFlight) {
      return this.cloneSessionListSummary(await inFlight)
    }

    const request = this.readIndexedListSummary(filePath, projectDir, stat)
      .then(summary => summary ?? this.scanSessionListSummary(filePath, projectDir, stat))
    this.sessionListSummaryRequests.set(requestKey, request)
    try {
      const summary = await request
      if (this.activeSessionListCacheScope === scope && this.sessionListCacheGeneration === generation) {
        this.sessionListSummaryCache.set(filePath, {
          signature,
          summary: this.cloneSessionListSummary(summary),
        })
        this.enforceSessionListSummaryCacheCapacity()
      }
      return this.cloneSessionListSummary(summary)
    } finally {
      if (this.sessionListSummaryRequests.get(requestKey) === request) {
        this.sessionListSummaryRequests.delete(requestKey)
      }
    }
  }

  // --------------------------------------------------------------------------
  // Config helpers
  // --------------------------------------------------------------------------

  private getConfigDir(): string {
    return path.resolve(getClaudeConfigHomeDir())
  }

  private getProjectsDir(): string {
    return path.join(this.getConfigDir(), 'projects')
  }

  /**
   * Sanitize a path the same way the shared session storage does.
   * This must remain Windows-safe, so reserved characters such as ':' are normalized too.
   */
  private sanitizePath(dirPath: string): string {
    return sanitizePortablePath(dirPath)
  }

  // --------------------------------------------------------------------------
  // JSONL parsing
  // --------------------------------------------------------------------------

  private async readJsonlFileWithDiagnostics(
    filePath: string,
    options: {
      /** Drops tool outputs and charges the source and what is kept. */
      omission?: TranscriptReadBudget
      /** Lines failing this can never hold a wanted entry and are not parsed. */
      mayContainEntry?: (line: string) => boolean
      /** Trim decisions refer to physical lines, including empty and damaged ones. */
      trimLineNumbers?: number[]
      signal?: AbortSignal
    } = {},
  ): Promise<{
    entries: RawEntry[]
    exists: boolean
    parseComplete: boolean
  }> {
    const entries: RawEntry[] = []
    const agentLink = (content: unknown) => {
      if (Array.isArray(content)) {
        // Skip output blocks before the first candidate instead of joining the whole result.
        const start = content.findIndex(block => typeof block?.text === 'string' && block.text.includes('agentId:'))
        if (start < 0) return ''
        content = this.extractTextFromContent(content.slice(start).filter(Boolean))
      }
      if (typeof content !== 'string' || !content.includes('agentId:')) return ''
      const id = this.extractAgentIdFromResultText(content)
      // Detach the capture from a potentially large source string.
      return id ? `agentId: ${Buffer.from(id).toString()}` : ''
    }
    const { omission, mayContainEntry } = options
    const signal = options.signal ?? omission?.signal
    let parseComplete = true
    if (omission) {
      const size = await fs.stat(filePath).then((stat) => stat.size, () => 0)
      omission.sourceBytes += size
      if (omission.sourceBytes > omission.maxSourceBytes) throw omission.overBudgetError
    }
    const stream = createReadStream(filePath, { encoding: 'utf8' })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    let lineNumber = 0
    try {
      for await (const line of lines) {
        lineNumber++
        signal?.throwIfAborted()
        const trimmed = line.trim()
        if (!trimmed) continue
        if (mayContainEntry && !mayContainEntry(trimmed)) continue
        let entry: RawEntry
        try {
          entry = JSON.parse(trimmed) as RawEntry
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
          normalizeTranscriptRole(entry)
        } catch {
          parseComplete = false
          continue
        }
        if (options.trimLineNumbers) {
          options.trimLineNumbers.push(lineNumber)
          // Only the owning prompt is needed to remove its snapshot or update.
          if (entry.type === 'file-history-snapshot') {
            entry = { type: entry.type, messageId: entry.messageId, snapshot: { messageId: entry.snapshot?.messageId } }
          } else {
            // Keep just the launch identity for late background notices, never the full tool output.
            const result = entry.toolUseResult as Record<string, unknown> | undefined
            const taskId = result?.backgroundTaskId ?? result?.background_task_id
            omitEntryToolOutputs(entry, agentLink)
            if (typeof taskId === 'string' && taskId) entry.toolUseResult = { backgroundTaskId: taskId }
          }
        } else if (omission) {
          // Snapshots are read (and charged) on their own and never become messages.
          if (entry.type === 'file-history-snapshot') continue
          chargeRetained(omission, omitEntryToolOutputs(entry, agentLink)
            ? JSON.stringify(entry).length
            : trimmed.length)
        }
        entries.push(entry)
      }
      return { entries, exists: true, parseComplete }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { entries: [], exists: false, parseComplete: false }
      }
      throw err
    } finally {
      lines.close()
      stream.destroy()
    }
  }

  private async readJsonlFile(filePath: string): Promise<RawEntry[]> {
    return (await this.readJsonlFileWithDiagnostics(filePath)).entries
  }

  private async readTargetedJsonlEntries(
    found: { filePath: string; projectDir: string },
    entryTypes: string[],
  ): Promise<RawEntry[] | null> {
    if (
      this.getUsableIndexMode() !== 'on' ||
      !this.localIndexGateway.getSessionEntryLocators
    ) {
      return null
    }

    const mutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    try {
      // A missing page (source not indexed yet) or an unverifiable/over-budget
      // read concerns this transcript only: fall back to reading it, without
      // cooling down index reads for every other session. Read failures are
      // reported by the gateway itself and still reach the catch below.
      const page = this.localIndexGateway.getSessionEntryLocators(
        found.filePath,
        entryTypes,
      )
      if (!page) return null
      const result = await this.targetedEntryReader({
        transcriptPath: found.filePath,
        projectsRoot: this.getProjectsDir(),
        expectedProjectDir: found.projectDir,
        page,
      })
      if (!result) return null
      if (
        mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch ||
        !this.indexStatusRemainsUsable()
      ) {
        return null
      }
      for (const entry of result.entries) normalizeTranscriptRole(entry)
      return result.entries as RawEntry[]
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  /**
   * Resolve physical JSONL line numbers through verified byte locators.
   * Returns null whenever the index cannot prove an exact, current mapping so
   * callers can preserve their canonical-file behavior.
   */
  async readSessionEntriesAtLines(
    filePath: string,
    lineNumbers: Set<number>,
    entryTypes: string[],
  ): Promise<SessionEntriesAtLinesResult | null> {
    if (
      this.getUsableIndexMode() !== 'on' ||
      !this.localIndexGateway.getSessionEntryLocators
    ) return null

    const projectDir = path.basename(path.dirname(filePath))
    const mutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    try {
      // Fetch all scalar locators so a ripgrep hit on a non-message entry is
      // distinguishable from an uncovered partial/stale physical line.
      const page = this.localIndexGateway.getSessionEntryLocators(filePath)
      if (!page) return null
      const byLine = new Map(page.entries.map(locator => [locator.jsonlLine, locator]))
      if ([...lineNumbers].some(lineNumber => !byLine.has(lineNumber))) return null

      const allowedTypes = new Set(entryTypes)
      const selected = [...lineNumbers]
        .sort((a, b) => a - b)
        .map(lineNumber => byLine.get(lineNumber)!)
        .filter(locator => allowedTypes.has(locator.entryType))
      const result = await this.targetedEntryReader({
        transcriptPath: filePath,
        projectsRoot: this.getProjectsDir(),
        expectedProjectDir: projectDir,
        page: { source: page.source, entries: selected },
      })
      if (
        !result ||
        mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch ||
        !this.indexStatusRemainsUsable()
      ) return null

      return {
        entries: result.entries.map((entry, index) => ({
          entry,
          lineNumber: selected[index]!.jsonlLine,
        })),
        bytesRead: result.bytesRead,
        rangesRead: result.rangesRead,
      }
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  private async streamJsonlFile(
    filePath: string,
    onEntry: (entry: RawEntry) => void,
  ): Promise<void> {
    await withHistoryReadBudget(undefined, async () => {
      // Inspection reduces original records, just like metadata/replay. A display
      // preview limit must not reject normal image or large tool-result records.
      const result = await streamBoundedHistory(filePath, entry => onEntry(entry as RawEntry), undefined, {
        maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES,
      })
      // Preserve the JSONL reader's tolerance for malformed lines and live partial
      // tails, but never report authoritative totals after dropping oversized data.
      if (result.oversizedRecords > 0) throw new ApiError(413, 'Transcript inspection contains records above the semantic read limit', 'HISTORY_INSPECTION_LIMIT')
    }, 'recovery')
  }

  private async scanSessionListSummary(
    filePath: string,
    projectDir: string,
    _stat: { birthtime: Date; mtime: Date },
  ): Promise<SessionListSummary> {
    return (await this.getMetadataProjection(filePath, projectDir)).summary
  }

  private async getMetadataProjection(filePath: string, projectDir: string): Promise<SessionMetadataProjection> {
    const stat = await fs.stat(filePath, { bigint: true })
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    const key = `${this.getConfigDir()}\0${filePath}`
    const cached = this.metadataProjectionCache.get(key)
    if (cached?.signature === signature) {
      this.metadataProjectionCache.delete(key)
      this.metadataProjectionCache.set(key, cached)
      return cached
    }
    const requestKey = `${key}\0${signature}`
    const pending = this.metadataProjectionRequests.get(requestKey)
    if (pending) return pending
    const request = withHistoryReadBudget(undefined, async () => {
      const makeState = () => ({
        cliRuntimeId: undefined as ClaudeCodeRuntimeId | undefined,
        rawExecutionBinding: undefined as unknown,
        rawExpertise: undefined as unknown,
        additionalDirectories: undefined as string[] | undefined,
        workDir: undefined as string | undefined, cwd: undefined as string | undefined,
        repository: undefined as PreparedSessionWorkspace['repository'] | undefined,
        worktreeSession: undefined as PersistedWorktreeSession | null | undefined,
        agentProfile: 'standard' as 'standard' | 'lean',
        permissionMode: undefined as string | undefined,
        runtimeProviderId: undefined as string | null | undefined,
        runtimePreserveProvider: undefined as boolean | undefined,
        runtimeAccountRevision: undefined as string | undefined,
        runtimeModelId: undefined as string | undefined, effortLevel: undefined as string | undefined,
        modes: {} as RuntimeModes,
        customTitle: null as string | null, nonemptyCustomTitle: null as string | null,
        goalTitle: null as string | null, aiTitle: null as string | null, firstUserTitle: null as string | null,
        createdAt: null as string | null, modifiedAt: null as string | null,
        count: 0, launchCount: 0, isTeamWorker: false,
      })
      const launch = makeState()
      const summary = makeState()
      let runtimeTail: SessionLaunchInfo['runtimeTail']
      let hasConversation = false
      let hasUnboundHistory = false
      let nativeReader: ReturnType<typeof nativeHistoryReader> | undefined
      let invalidHistory = false
      const transcriptMetadata: TranscriptMetadataSnapshot = {}
      const apply = (state: ReturnType<typeof makeState>, entry: RawEntry) => {
        if (!state.createdAt && entry.timestamp) state.createdAt = entry.timestamp
        if ((entry.type === 'user' || entry.type === 'assistant') && entry.message?.role) {
          state.count++
          if (!entry.isMeta) state.modifiedAt = this.latestTimestamp(state.modifiedAt, entry.timestamp)
        }
        state.launchCount += this.countTranscriptMessages([entry])
        if (typeof entry.cwd === 'string' && entry.cwd.trim()) state.cwd = normalizeDriveRootPathForPlatform(entry.cwd)
        const record = entry as Record<string, unknown>
        if (record.entrypoint === TEAM_WORKER_ENTRYPOINT) state.isTeamWorker = true
        if (entry.type === 'session-meta') {
          applyExecutionMetadata(state, record)
          if (record.expertise !== undefined) state.rawExpertise = record.expertise
          if (record.additionalDirectories !== undefined) state.additionalDirectories = normalizeAdditionalDirectories(record.additionalDirectories)
          if (entry.agentProfile === 'standard' || entry.agentProfile === 'lean') state.agentProfile = entry.agentProfile
          if (typeof record.workDir === 'string') state.workDir = normalizeDriveRootPathForPlatform(record.workDir)
          state.permissionMode = this.resolvePermissionModeFromEntries([entry]) ?? state.permissionMode
          Object.assign(state, resolveLaunchProvider(record, state))
          if (typeof record.runtimeModelId === 'string') state.runtimeModelId = record.runtimeModelId
          state.effortLevel = resolveSessionEffortLevel(record, state.effortLevel)
          state.modes = resolveSessionModes(record, state.modes)
        }
        state.repository = this.resolveRepositoryFromEntries([entry]) ?? state.repository
        const worktree = this.resolveWorktreeSessionFromEntries([entry])
        if (worktree !== undefined) state.worktreeSession = worktree
        if (entry.type === 'custom-title') {
          if (typeof entry.customTitle === 'string') state.customTitle = entry.customTitle
          if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) state.nonemptyCustomTitle = entry.customTitle
        }
        state.goalTitle ??= extractGoalCreationTitle(entry)
        if (entry.type === 'ai-title' && entry.aiTitle) state.aiTitle = cleanSessionTitleSource(String(entry.aiTitle)) || state.aiTitle
        if (!state.firstUserTitle && entry.type === 'user' && !entry.isMeta && !entry.isSynthetic && entry.message?.role === 'user') state.firstUserTitle = extractTranscriptUserTitle(entry.message.content)
        // Metadata has a separate fixed bound even when a file contains only
        // a handful of maliciously large scalar values or repository fields.
        if (Buffer.byteLength(JSON.stringify(state)) > 128 * 1024) throw new ApiError(413, 'Session metadata exceeds its resource budget', 'SESSION_METADATA_TOO_LARGE')
      }
      let legacyArchived: boolean | null = false
      const scan = await streamSessionMetadata(filePath, (entry, completeLine) => {
        if (completeLine) legacyArchived = reduceLegacyArchive(legacyArchived, entry)
        const record = entry as RawEntry
        hasConversation ||= this.hasConversationTranscript([record])
        apply(launch, record)
        const binding = launch.rawExecutionBinding as Partial<SessionExecutionBinding> | undefined
        if (binding?.driverId === 'dsh-native' && binding.nativeSessionId && !invalidHistory) {
          nativeReader ??= nativeHistoryReader(binding.nativeSessionId)
          try {
            nativeReader.consume(entry)
          } catch (error) {
            if (!(error instanceof NativeHistoryMismatchError)) throw error
            invalidHistory = true
          }
        }
        // Even metadata-only user turns belong to the prior writer.
        if (launch.rawExecutionBinding === undefined && (record.type === 'user' || record.type === 'assistant')) {
          hasUnboundHistory = true
        }
        if ((record.type === 'user' || record.type === 'assistant') && record.uuid &&
            !record.isMeta && !record.isSynthetic && !record.isSidechain) {
          runtimeTail = { uuid: record.uuid, inherited: Boolean(record.forkedFrom) }
        }
        if (completeLine) apply(summary, record)
        const model = record.message?.model
        if (typeof model === 'string' && model.length <= 512) transcriptMetadata.model = model
        if (typeof record.version === 'string' && record.version.length <= 512) transcriptMetadata.version = record.version
      })
      const driverId = (launch.rawExecutionBinding as { driverId?: unknown } | undefined)?.driverId
      const shared = (state: typeof summary) => ({
        ...(state.additionalDirectories !== undefined ? { additionalDirectories: state.additionalDirectories } : {}),
        agentProfile: state.agentProfile,
        ...(state.permissionMode ? { permissionMode: state.permissionMode } : {}),
        ...(state.runtimeProviderId !== undefined ? { runtimeProviderId: state.runtimeProviderId } : {}),
        ...(state.runtimePreserveProvider !== undefined && { runtimePreserveProvider: state.runtimePreserveProvider }),
        ...(state.runtimeModelId ? { runtimeModelId: state.runtimeModelId } : {}),
        ...(state.effortLevel ? { effortLevel: state.effortLevel } : {}),
        ...readRuntimeModes(state.modes),
        ...(state.repository ? { repository: state.repository } : {}),
        ...(state.worktreeSession !== undefined ? { worktreeSession: state.worktreeSession } : {}),
      })
      const recordedWorkDir = launch.workDir ?? launch.cwd
      const result = {
        summary: {
          legacyArchived: scan.omittedRecords > 0 || scan.nextOffset < scan.scannedBytes ? null : legacyArchived,
          title: summary.customTitle || summary.goalTitle || summary.aiTitle || summary.firstUserTitle || 'Untitled Session',
          createdAt: summary.createdAt ?? stat.birthtime.toISOString(),
          modifiedAt: summary.modifiedAt ?? stat.mtime.toISOString(),
          messageCount: summary.count,
          ...(summary.isTeamWorker ? { isTeamWorker: true } : {}),
          workDir: summary.workDir || summary.cwd || this.desanitizePath(projectDir),
          ...shared(summary),
        },
        launchInfo: {
          filePath, projectDir,
          // Phone projects need a recorded path. The storage folder name is lossy.
          workDir: isMobileSidecar()
            ? recordedWorkDir ?? ''
            : (recordedWorkDir ?? this.desanitizePath(projectDir)) || process.cwd(),
          customTitle: launch.customTitle,
          transcriptMessageCount: launch.launchCount,
          ...(launch.isTeamWorker && { isTeamWorker: true }),
          ...(nativeReader && !invalidHistory && !scan.projectedRecords && { [nativeHistory]: nativeReader.finish() }),
          ...(!hasUnboundHistory && !invalidHistory && !(nativeReader && scan.projectedRecords) &&
            scan.omittedRecords === 0 && scan.nextOffset === scan.scannedBytes &&
            { [runtimeTranscriptVersion]: scan.sourceVersion }),
          ...(runtimeTail && usesRuntimeTranscript(driverId) ? { runtimeTail } : {}),
          ...(launch.cliRuntimeId ? { cliRuntimeId: launch.cliRuntimeId } : {}),
          ...shared(launch),
          ...(launch.runtimeAccountRevision && { runtimeAccountRevision: launch.runtimeAccountRevision }),
        },
        scan,
        hasConversation,
        rawExpertise: launch.rawExpertise,
        rawExecutionBinding: launch.rawExecutionBinding,
        customTitle: launch.nonemptyCustomTitle,
        transcriptMetadata: { ...transcriptMetadata, cwd: launch.cwd },
      }
      this.metadataProjectionCache.delete(key)
      this.metadataProjectionCache.set(key, { signature: `${scan.sourceVersion}:${stat.ctimeNs}`, ...result })
      while (this.metadataProjectionCache.size > 32) this.metadataProjectionCache.delete(this.metadataProjectionCache.keys().next().value!)
      return result
    }, 'metadata')
    this.metadataProjectionRequests.set(requestKey, request)
    try { return await request } finally { this.metadataProjectionRequests.delete(requestKey) }
  }

  /**
   * Resolve a session's display title + lightweight metadata from its JSONL file.
   *
   * Reuses the same title precedence as the session list (custom-title > goal >
   * ai-title > first user message), so global session search shows real titles
   * instead of the raw UUID file name.
   */
  async getSessionTitleAndMeta(filePath: string): Promise<{
    title: string
    modifiedAt: string
    workDir: string | null
    projectPath: string
  }> {
    this.syncSharedMutationEpoch()
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const stat = await fs.stat(filePath)
    const projectPath = path.basename(path.dirname(filePath))
    const summary = await this.getCachedSessionListSummary(filePath, projectPath, stat, scope)
    return {
      title: summary.title,
      modifiedAt: summary.modifiedAt,
      workDir: summary.workDir ?? null,
      projectPath,
    }
  }

  getIndexedSessionMetaById(sessionId: string): {
    title: string
    modifiedAt: string
    projectPath: string
    workDir: string | null
  } | null {
    if (this.getUsableIndexMode() !== 'on') return null
    try {
      const row = this.localIndexGateway.getSession?.(sessionId) ?? null
      if (!row || !this.indexStatusRemainsUsable()) return null
      return {
        title: row.title,
        modifiedAt: row.modifiedAt,
        projectPath: row.projectPath,
        workDir: row.workDir,
      }
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  async getIndexedSessionSearchMetadata(
    filePaths: string[],
  ): Promise<Map<string, IndexedSessionSearchMetadata> | null> {
    if (this.getUsableIndexMode() !== 'on') return null
    const wanted = new Set(filePaths.map(filePath => path.resolve(filePath)))
    const projects = new Set(filePaths.map(filePath => path.basename(path.dirname(filePath))))
    const mutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    const result = new Map<string, IndexedSessionSearchMetadata>()
    try {
      for (const project of projects) {
        const page = this.localIndexGateway.listSessions({
          project,
          limit: 2_147_483_647,
          offset: 0,
        })
        for (const session of page.sessions) {
          const transcriptPath = path.resolve(session.transcriptPath)
          if (!wanted.has(transcriptPath)) continue
          result.set(transcriptPath, {
            title: session.title,
            modifiedAt: session.modifiedAt,
            workDir: session.workDir,
            projectPath: session.projectPath,
          })
        }
      }
      if (
        mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch ||
        !this.indexStatusRemainsUsable()
      ) return null
      return result
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  /**
   * Return a complete, filterable session path set for search phase A.
   * Null means the index cannot currently prove completeness, so callers must
   * preserve canonical filesystem scanning.
   */
  async getIndexedSessionSearchCandidates(filters: {
    project?: string
    modifiedAfter?: string
    modifiedBefore?: string
  }): Promise<Map<string, IndexedSessionSearchMetadata> | null> {
    // A date-only canonical search recursively includes nested subagent JSONL
    // files, which are not rows in the main-session table. Project-filtered
    // search already excludes those paths by parent directory, so only that
    // shape can be narrowed without changing historical results.
    if (
      !filters.project ||
      filters.project === '.' ||
      filters.project === '..' ||
      filters.project.includes('/') ||
      filters.project.includes('\\') ||
      path.basename(filters.project) !== filters.project
    ) return null
    if (this.getUsableIndexMode() !== 'on') return null
    const mutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    try {
      const statusBefore = this.localIndexGateway.getPublicStatus()
      if (
        statusBefore.state !== 'ready' ||
        statusBefore.degradedSources !== 0 ||
        statusBefore.discovered !== statusBefore.indexed
      ) return null

      const modifiedAfterMs = filters.modifiedAfter
        ? Date.parse(filters.modifiedAfter)
        : Number.NEGATIVE_INFINITY
      const modifiedBeforeMs = filters.modifiedBefore
        ? Date.parse(filters.modifiedBefore)
        : Number.POSITIVE_INFINITY
      if (Number.isNaN(modifiedAfterMs) || Number.isNaN(modifiedBeforeMs)) {
        return new Map()
      }

      const findCandidates = this.localIndexGateway.findSearchCandidates
      if (!findCandidates) return null
      const allCandidates = findCandidates.call(this.localIndexGateway, {
        project: filters.project,
      })
      if (!allCandidates) return null
      const candidates = Number.isFinite(modifiedAfterMs) || Number.isFinite(modifiedBeforeMs)
        ? findCandidates.call(this.localIndexGateway, {
            project: filters.project,
            ...(Number.isFinite(modifiedAfterMs) ? { modifiedAfterMs } : {}),
            ...(Number.isFinite(modifiedBeforeMs) ? { modifiedBeforeMs } : {}),
          })
        : allCandidates
      if (!candidates) return null

      const projectsRoot = path.resolve(this.getProjectsDir())
      const projectRoot = path.resolve(projectsRoot, filters.project)
      const projectRelative = path.relative(projectsRoot, projectRoot)
      if (
        projectRelative !== filters.project ||
        projectRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(projectRelative)
      ) return null

      const directoryBefore = await fs.stat(projectRoot)
      if (!directoryBefore.isDirectory()) return null
      const directoryEntries = await fs.readdir(projectRoot, { withFileTypes: true })
      const canonicalPaths = new Set(directoryEntries
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => path.resolve(projectRoot, entry.name)))

      const validateCandidates = (
        values: IndexedSessionSearchCandidate[],
      ): Map<string, IndexedSessionSearchMetadata> | null => {
        const validated = new Map<string, IndexedSessionSearchMetadata>()
        for (const session of values) {
          const transcriptPath = path.resolve(session.transcriptPath)
          const expectedPath = path.resolve(
            projectsRoot,
            session.projectPath,
            `${session.id}.jsonl`,
          )
          if (
            !session.projectPath ||
            path.basename(session.projectPath) !== session.projectPath ||
            transcriptPath !== expectedPath ||
            session.projectPath !== filters.project ||
            !Number.isFinite(Date.parse(session.modifiedAt))
          ) return null
          validated.set(transcriptPath, {
            title: session.title,
            modifiedAt: session.modifiedAt,
            workDir: session.workDir,
            projectPath: session.projectPath,
          })
        }
        return validated
      }

      const allValidated = validateCandidates(allCandidates)
      const result = validateCandidates(candidates)
      if (!allValidated || !result) return null
      if (
        canonicalPaths.size !== allValidated.size ||
        [...canonicalPaths].some(transcriptPath => !allValidated.has(transcriptPath))
      ) return null

      const currentFilteredPaths = new Set<string>()
      for (const [transcriptPath, metadata] of allValidated) {
        const snapshot = await fs.stat(transcriptPath)
        if (!snapshot.isFile()) return null
        const sourceSnapshot = {
          dev: snapshot.dev,
          ino: snapshot.ino,
          size: snapshot.size,
          mtimeMs: snapshot.mtimeMs,
          ctimeMs: snapshot.ctimeMs,
        }
        metadata.sourceSnapshot = sourceSnapshot
        const selectedMetadata = result.get(transcriptPath)
        if (selectedMetadata) selectedMetadata.sourceSnapshot = sourceSnapshot
        if (Number.isFinite(modifiedAfterMs) || Number.isFinite(modifiedBeforeMs)) {
          if (
            snapshot.mtimeMs >= modifiedAfterMs &&
            snapshot.mtimeMs <= modifiedBeforeMs
          ) currentFilteredPaths.add(transcriptPath)
        }
      }
      if (Number.isFinite(modifiedAfterMs) || Number.isFinite(modifiedBeforeMs)) {
        if (
          currentFilteredPaths.size !== result.size ||
          [...currentFilteredPaths].some(transcriptPath => !result.has(transcriptPath))
        ) return null
      }

      const directoryAfter = await fs.stat(projectRoot)
      if (
        directoryBefore.dev !== directoryAfter.dev ||
        directoryBefore.ino !== directoryAfter.ino ||
        directoryBefore.size !== directoryAfter.size ||
        directoryBefore.mtimeMs !== directoryAfter.mtimeMs ||
        directoryBefore.ctimeMs !== directoryAfter.ctimeMs
      ) return null

      const statusAfter = this.localIndexGateway.getPublicStatus()
      if (
        mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch ||
        statusAfter.state !== 'ready' ||
        statusAfter.degradedSources !== 0 ||
        statusAfter.discovered !== statusAfter.indexed ||
        statusAfter.indexed !== statusBefore.indexed ||
        statusAfter.lastUpdatedAt !== statusBefore.lastUpdatedAt
      ) return null
      return result
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  private async appendJsonlEntry(
    filePath: string,
    input: Record<string, unknown> | Record<string, unknown>[],
    signal?: AbortSignal,
    current?: () => boolean,
    expectedVersion?: string,
    metadata?: { prependNewline?: boolean; relocating?: boolean },
  ): Promise<string | undefined> {
    if (!expectedVersion && !this.shouldPersistSession()) return
    const entries = Array.isArray(input) ? input : [input]
    const entry = entries[0]
    if (!entry) return
    const line = (metadata?.prependNewline ? '\n' : '') + entries.map(item => JSON.stringify(item)).join('\n') + '\n'
    // Only relocation can create a new target. A delayed append to a known
    // path must not recreate a transcript removed after lookup.
    const pending = SessionService.pendingAppends
    pending.set(filePath, (pending.get(filePath) ?? 0) + 1)
    let handle: fs.FileHandle | undefined
    try {
      try {
        handle = await fs.open(filePath, constants.O_WRONLY | constants.O_APPEND |
          (metadata?.relocating && !expectedVersion ? constants.O_CREAT : 0))
      } catch (error) {
        if (!expectedVersion && (error as NodeJS.ErrnoException).code === 'ENOENT' && entry.type !== 'user' && entry.type !== 'assistant') return
        throw error
      }
      if (expectedVersion) {
        const stat = await handle.stat({ bigint: true })
        if (expectedVersion !== `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` ||
            !this.shouldPersistSession()) {
          throw ApiError.conflict('Runtime transcript changed before append')
        }
      } else if (!this.shouldPersistSession()) return
      // Ownership can change while opening the transcript for append.
      if (current && !current()) throw ApiError.conflict('Runtime no longer owns this session')
      await handle.writeFile(line, { encoding: 'utf-8', signal })
      if (expectedVersion) await handle.sync()
      return line
    } finally {
      const remaining = pending.get(filePath)! - 1
      if (remaining) pending.set(filePath, remaining)
      else pending.delete(filePath)
      await handle?.close()
    }
  }

  private resolveWorkDirFromEntries(
    entries: RawEntry[],
    fallbackProjectDir?: string,
  ): string | null {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.type === 'session-meta' && typeof (entry as Record<string, unknown>).workDir === 'string') {
        return normalizeDriveRootPathForPlatform((entry as Record<string, unknown>).workDir as string)
      }
    }

    for (let i = entries.length - 1; i >= 0; i--) {
      const cwd = entries[i]?.cwd
      if (typeof cwd === 'string' && cwd.trim()) {
        return normalizeDriveRootPathForPlatform(cwd)
      }
    }

    return fallbackProjectDir ? this.desanitizePath(fallbackProjectDir) : null
  }

  private resolveRepositoryFromEntries(entries: RawEntry[]): PreparedSessionWorkspace['repository'] | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const repository = (entries[i] as Record<string, unknown>)?.repository
      if (repository && typeof repository === 'object') {
        return repository as PreparedSessionWorkspace['repository']
      }
    }
    return undefined
  }

  private resolvePermissionModeFromEntries(entries: RawEntry[]): string | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry?.type !== 'session-meta') continue
      const permissionMode = entry.permissionMode
      if (
        typeof permissionMode === 'string' &&
        VALID_SESSION_PERMISSION_MODES.has(permissionMode)
      ) {
        return permissionMode
      }
    }
    return undefined
  }

  private resolveTranscriptModifiedAtFromEntries(entries: RawEntry[]): string | null {
    let modifiedAt: string | null = null
    for (const entry of entries) {
      if (
        !entry.isMeta &&
        (entry.type === 'user' || entry.type === 'assistant') &&
        entry.message?.role
      ) {
        modifiedAt = this.latestTimestamp(modifiedAt, entry.timestamp)
      }
    }
    return modifiedAt
  }

  private resolveRuntimeContextMetadataFromEntries(entries: RawEntry[]): ProviderContextWindowHint {
    let runtimeProviderId: string | null | undefined
    let runtimeModelId: string | undefined

    for (const entry of entries) {
      if (entry.type !== 'session-meta') continue
      const record = entry as Record<string, unknown>
      if (record.runtimeProviderId === null || typeof record.runtimeProviderId === 'string') {
        runtimeProviderId = record.runtimeProviderId as string | null
      }
      if (typeof record.runtimeModelId === 'string') {
        runtimeModelId = record.runtimeModelId
      }
    }

    return {
      ...(runtimeProviderId !== undefined ? { runtimeProviderId } : {}),
      ...(runtimeModelId ? { runtimeModelId } : {}),
    }
  }

  private applyRuntimeContextMetadata(
    hint: ProviderContextWindowHint,
    entry: RawEntry,
  ): ProviderContextWindowHint {
    if (entry.type !== 'session-meta') return hint

    const record = entry as Record<string, unknown>
    const nextHint: ProviderContextWindowHint = { ...hint }
    if (record.runtimeProviderId === null || typeof record.runtimeProviderId === 'string') {
      nextHint.runtimeProviderId = record.runtimeProviderId as string | null
    }
    if (typeof record.runtimeModelId === 'string') {
      nextHint.runtimeModelId = record.runtimeModelId
    }
    return nextHint
  }

  private resolveWorktreeSessionFromEntries(entries: RawEntry[]): PersistedWorktreeSession | null | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry?.type !== 'worktree-state') continue

      const worktreeSession = entry.worktreeSession
      if (worktreeSession === null) return null
      if (
        worktreeSession &&
        typeof worktreeSession === 'object' &&
        typeof worktreeSession.worktreePath === 'string' &&
        typeof worktreeSession.worktreeName === 'string'
      ) {
        return worktreeSession
      }
    }
    return undefined
  }

  private async resolveProjectRootFromEntries(
    entries: RawEntry[],
    workDir: string | null,
    fallbackProjectDir?: string,
  ): Promise<string | null> {
    const worktreeSession = this.resolveWorktreeSessionFromEntries(entries)
    const repository = this.resolveRepositoryFromEntries(entries)
    return this.resolveProjectRootFromSessionMetadata({
      worktreeSession,
      repository,
      workDir,
      fallbackProjectDir,
    })
  }

  private async resolveProjectRootFromSessionMetadata({
    worktreeSession,
    repository,
    workDir,
    fallbackProjectDir,
  }: {
    worktreeSession?: PersistedWorktreeSession | null
    repository?: PreparedSessionWorkspace['repository']
    workDir: string | null
    fallbackProjectDir?: string
  }): Promise<string | null> {
    // Named phone projects are separate workspaces, even under a shared .git.
    if (isMobileSidecar()) return workDir || null
    const candidate = worktreeSession?.originalCwd ||
      repository?.repoRoot ||
      workDir ||
      (fallbackProjectDir ? this.desanitizePath(fallbackProjectDir) : null)

    if (!candidate) return null

    const canonicalCandidate = await this.canonicalizeProjectPath(candidate)
    const gitRoot = findCanonicalGitRoot(canonicalCandidate)
    if (gitRoot) return gitRoot

    if (workDir) {
      const marker = `${path.sep}.claude${path.sep}worktrees${path.sep}`
      const markerIndex = canonicalCandidate.indexOf(marker)
      if (markerIndex > 0) return canonicalCandidate.slice(0, markerIndex)
    }

    return canonicalCandidate
  }

  private async canonicalizeProjectPath(projectPath: string): Promise<string> {
    try {
      return normalizeDriveRootPathForPlatform(await fs.realpath(projectPath)).normalize('NFC')
    } catch {
      return projectPath.normalize('NFC')
    }
  }

  private countTranscriptMessages(entries: RawEntry[]): number {
    return entries.filter((entry) =>
      !entry.isMeta &&
      !!entry.message?.role &&
      (entry.type === 'user' || entry.type === 'assistant' || entry.type === 'system')
    ).length
  }

  /** A real conversation, including a collaboration delivery persisted as isMeta. */
  private hasConversationTranscript(entries: RawEntry[]): boolean {
    return entries.some((entry) => {
      if (!entry.message?.role) return false
      if (entry.type !== 'user' && entry.type !== 'assistant' && entry.type !== 'system') return false
      if (!entry.isMeta) return true
      return entry.type === 'user' && parseSessionCollaborationEnvelope(entry.message.content) !== null
    })
  }

  private async fileHasConversationTranscript(filePath: string): Promise<boolean> {
    // The first conversation record settles the answer. Scanning on would make
    // every session lookup cost a full parse of the transcript.
    const found = new AbortController()
    try {
      const scan = await withHistoryReadBudget(undefined, () => streamBoundedHistory(
        filePath,
        entry => {
          if (this.hasConversationTranscript([entry as RawEntry])) found.abort()
        },
        found.signal,
        { maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES },
      ), 'metadata')
      // An oversized record may be the only conversation turn. Prefer that
      // transcript over a newer metadata-only placeholder until it can be read.
      // A final line without a newline is reported after the last abort check.
      return found.signal.aborted || scan.oversizedRecords > 0
    } catch (error) {
      if (found.signal.aborted && error === found.signal.reason) return true
      throw error
    }
  }

  /** Content is only needed to choose between several files for one session. */
  private async rankSessionFileMatches<T extends { filePath: string; mtimeMs: number }>(
    matches: T[],
    onReadError: (error: unknown) => 'drop' | 'fail',
  ): Promise<T[] | null> {
    if (matches.length < 2) return matches
    const ranked: Array<T & { hasTranscript: boolean }> = []
    for (const match of matches) {
      try {
        ranked.push({ ...match, hasTranscript: await this.fileHasConversationTranscript(match.filePath) })
      } catch (error) {
        if (onReadError(error) === 'fail') return null
      }
    }
    return ranked.sort((a, b) => Number(b.hasTranscript) - Number(a.hasTranscript) || b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath))
  }

  // --------------------------------------------------------------------------
  // Entry → MessageEntry conversion
  // --------------------------------------------------------------------------

  private entryToMessage(
    entry: RawEntry,
    parentToolUseId?: string,
  ): MessageEntry | null {
    const msg = entry.message
    if (!msg || !msg.role) return null

    // The CLI records an explicit interrupt as a synthetic user message.
    // Project it as a status so history retains the stop boundary without
    // displaying the model-facing sentinel as a user prompt.
    if (msg.role === 'user' && this.isSyntheticUserInterruption(msg.content)) {
      return {
        id: entry.uuid || crypto.randomUUID(),
        type: 'system',
        content: { subtype: 'generation_stopped' },
        timestamp: entry.timestamp || new Date().toISOString(),
      }
    }

    // Determine our normalized type
    let type: MessageEntry['type']
    const role = msg.role

    if (role === 'user') {
      // Check if the content is a tool_result array
      if (Array.isArray(msg.content)) {
        const hasToolResult = msg.content.some(
          (block: Record<string, unknown>) => block.type === 'tool_result'
        )
        if (hasToolResult) {
          type = 'tool_result'
        } else {
          type = 'user'
        }
      } else {
        type = 'user'
      }
    } else if (role === 'assistant') {
      // Check if the content contains tool_use blocks
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some(
          (block: Record<string, unknown>) => block.type === 'tool_use'
        )
        type = hasToolUse ? 'tool_use' : 'assistant'
      } else {
        type = 'assistant'
      }
    } else {
      type = 'system'
    }

    const usage = isForkInheritedUsageRecord(entry)
      ? undefined
      : normalizeMessageUsage(msg.usage)
    const usageKey = usage
      ? usageRecordKey({
          version: entry.version,
          sessionId: entry.sessionId,
          requestId: entry.requestId,
          messageId: entry.message?.id,
        }) ?? undefined
      : undefined

    const scheduledTask = type === 'user' ? readScheduledTaskMetadata(entry.scheduledTask) : undefined
    let content = scheduledTask ? scheduledTaskDisplayText(msg.content) : msg.content
    let sessionReferences: { sessionId: string }[] | undefined
    let collaboration: { sourceSessionId: string; messageId: string } | undefined
    if (type === 'user') {
      const envelope = parseSessionCollaborationEnvelope(content)
      if (envelope) {
        // Render only the payload; the prompt wrapper is model-facing transport.
        content = envelope.text
        collaboration = { sourceSessionId: envelope.senderSessionId, messageId: envelope.messageId }
      } else if (typeof content === 'string') {
        const parsed = splitSessionReferenceContext(content)
        content = parsed.content
        sessionReferences = parsed.sessionReferences
      } else if (Array.isArray(content)) {
        content = content.map((block: Record<string, unknown>) => {
          if (block.type !== 'text' || typeof block.text !== 'string') return block
          const parsed = splitSessionReferenceContext(block.text)
          if (parsed.sessionReferences) sessionReferences = parsed.sessionReferences
          return { ...block, text: parsed.content }
        })
      }
    }
    const humanPrompt = (entry.expertise !== undefined || entry.selectedCommand !== undefined) &&
      type === 'user' && !entry.isSidechain && !parentToolUseId &&
      !entry.isVirtual && entry.entrypoint !== TEAM_WORKER_ENTRYPOINT &&
      (entry.origin === undefined || entry.origin?.kind === 'human') &&
      !scheduledTask && !collaboration && entry.toolUseResult === undefined && isRealUserPrompt(entry)
    const expertise = humanPrompt ? parseExpertiseSelection(entry.expertise) : undefined
    const command = humanPrompt && !entry.bodyTruncated && !entry.parent_tool_use_id && !entry.scheduledTask
      ? readStoredPromptCommand(msg.content, entry) : undefined
    return {
      id: entry.uuid || crypto.randomUUID(),
      type,
      content,
      ...(expertise ? { expertise } : {}),
      ...command,
      ...(sessionReferences ? { sessionReferences } : {}),
      ...(collaboration ? { collaboration } : {}),
      ...(scheduledTask ? { scheduledTask } : {}),
      ...(entry.bodyTruncated === true ? { bodyTruncated: true } : {}),
      ...(entry.toolUseResult !== undefined ? { toolUseResult: entry.toolUseResult } : {}),
      ...(type === 'tool_result' && toolResultSource(entry.sourceToolAssistantUUID)),
      timestamp: entry.timestamp || new Date().toISOString(),
      model: msg.model,
      ...(usage ? { usage } : {}),
      ...(usageKey ? { usageKey } : {}),
      parentUuid: entry.parentUuid ?? undefined,
      parentToolUseId,
      isSidechain: entry.isSidechain,
      ...(typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd } : {}),
    }
  }

  private extractTextBlocks(content: unknown): string[] {
    if (typeof content === 'string') return [content]
    if (!Array.isArray(content)) return []

    return content
      .flatMap((block) => {
        if (!block || typeof block !== 'object') return []
        const record = block as Record<string, unknown>
        return record.type === 'text' && typeof record.text === 'string'
          ? [record.text]
          : []
      })
      .map((text) => text.trim())
      .filter(Boolean)
  }

  private isSyntheticUserInterruption(content: unknown): boolean {
    const textBlocks = this.extractTextBlocks(content)
    return (
      textBlocks.length > 0 &&
      textBlocks.every((text) => USER_INTERRUPTION_TEXTS.has(text))
    )
  }

  private isSyntheticNoResponseAssistant(content: unknown): boolean {
    const textBlocks = this.extractTextBlocks(content)
    return (
      textBlocks.length > 0 &&
      textBlocks.every((text) => text === NO_RESPONSE_REQUESTED_TEXT)
    )
  }

  private isTaskNotificationContent(content: unknown): boolean {
    const textBlocks = this.extractTextBlocks(content)
    return (
      textBlocks.length > 0 &&
      textBlocks.every((text) => this.extractTaskNotificationXml(text) !== null)
    )
  }

  private extractTaskNotificationXml(text: string): string | null {
    const trimmed = text.trim()
    if (TASK_NOTIFICATION_RE.test(trimmed)) return trimmed
    return trimmed.match(TASK_NOTIFICATION_BLOCK_RE)?.[0] ?? null
  }

  private decodeXmlText(text: string): string {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
  }

  private readXmlTag(xml: string, tag: string): string | undefined {
    const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
    return match?.[1] ? this.decodeXmlText(match[1].trim()) : undefined
  }

  /**
   * A <task-notification> user entry is the prompt of a turn the user did not
   * start: one idle notification, or the isMeta batch of settled agents.
   * Notifications drained mid-turn are attachments and never get here. Like
   * generation_stopped, project it as a status so history keeps why the reply
   * that follows exists, without the model-facing XML.
   */
  private backgroundContinueEntryToMessage(entry: RawEntry): MessageEntry | null {
    if (entry.type !== 'user' || entry.message?.role !== 'user') return null
    const content = entry.message.content
    if (!this.isTaskNotificationContent(content)) return null
    const notifications = this.extractTextBlocks(content)
      .flatMap((text) => text.match(TASK_NOTIFICATION_BLOCKS_RE) ?? [])
      .map((xml) => {
        const rawStatus = this.readXmlTag(xml, 'status')
        const summary = this.readXmlTag(xml, 'summary')
        return {
          taskId: this.readXmlTag(xml, 'task-id') || this.readXmlTag(xml, 'tool-use-id') || '',
          ...(rawStatus ? { status: rawStatus === 'killed' ? 'stopped' : rawStatus } : {}),
          ...(summary ? { summary } : {}),
        }
      })
    return {
      id: entry.uuid || crypto.randomUUID(),
      type: 'system',
      content: { subtype: 'background_continue', notifications },
      timestamp: entry.timestamp || new Date().toISOString(),
    }
  }

  private parseTaskNotificationContent(
    content: unknown,
    timestamp?: string,
  ): SessionTaskNotification | null {
    const xml = this.extractTextBlocks(content)
      .map((text) => this.extractTaskNotificationXml(text))
      .find((value): value is string => value !== null)
    if (!xml) return null

    const toolUseId = this.readXmlTag(xml, 'tool-use-id')
    const rawStatus = this.readXmlTag(xml, 'status')
    const status = rawStatus === 'killed' ? 'stopped' : rawStatus
    if (
      !toolUseId ||
      (status !== 'completed' && status !== 'failed' && status !== 'stopped')
    ) {
      return null
    }

    const taskId = this.readXmlTag(xml, 'task-id') || toolUseId
    const workflowRunId = this.readXmlTag(xml, 'workflow-run-id')
    const summary = this.readXmlTag(xml, 'summary')
    const result = this.readXmlTag(xml, 'result')
    const outputFile = this.readXmlTag(xml, 'output-file')
    const ownerAgentId = this.readXmlTag(xml, 'owner-agent-id')
    return {
      taskId,
      toolUseId,
      ...(ownerAgentId ? { ownerAgentId } : {}),
      status,
      ...(workflowRunId ? { workflowRunId } : {}),
      ...(summary ? { summary } : {}),
      ...(result ? { result } : {}),
      ...(outputFile ? { outputFile } : {}),
      ...(timestamp ? { timestamp } : {}),
    }
  }

  // A notification the CLI drains while a turn is running is recorded as a
  // queued_command attachment instead of a user turn, and one that was queued
  // but never delivered (e.g. the session exited first) only as a
  // queue-operation. For a session the desktop never ran, these are the only
  // records that the task finished.
  private parseQueuedTaskNotification(
    entry: RawEntry,
  ): SessionTaskNotification | null {
    if (entry.type === 'queue-operation') {
      return this.parseTaskNotificationContent(entry.content, entry.timestamp)
    }
    if (entry.type !== 'attachment') return null
    const attachment = entry.attachment
    if (
      !attachment ||
      typeof attachment !== 'object' ||
      Array.isArray(attachment)
    ) {
      return null
    }
    const record = attachment as Record<string, unknown>
    if (
      record.type !== 'queued_command' ||
      record.commandMode === 'prompt'
    ) {
      return null
    }
    return this.parseTaskNotificationContent(record.prompt, entry.timestamp)
  }

  private parsePersistedTaskNotification(
    value: unknown,
    timestamp?: string,
  ): SessionTaskNotification | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const notification = value as Record<string, unknown>
    const toolUseId = typeof notification.toolUseId === 'string'
      ? notification.toolUseId
      : null
    const status = notification.status
    if (
      !toolUseId ||
      (status !== 'completed' && status !== 'failed' && status !== 'stopped')
    ) {
      return null
    }

    const optionalString = (key: string) =>
      typeof notification[key] === 'string' && notification[key]
        ? notification[key] as string
        : undefined
    const workflowRunId = optionalString('workflowRunId')
    return {
      taskId: optionalString('taskId') ?? toolUseId,
      toolUseId,
      ...(optionalString('ownerAgentId')
        ? { ownerAgentId: optionalString('ownerAgentId') }
        : {}),
      status,
      ...(workflowRunId ? { workflowRunId } : {}),
      ...(optionalString('summary') ? { summary: optionalString('summary') } : {}),
      ...(optionalString('result') ? { result: optionalString('result') } : {}),
      ...(optionalString('outputFile') ? { outputFile: optionalString('outputFile') } : {}),
      ...(timestamp ? { timestamp } : {}),
    }
  }

  private shouldHideTranscriptEntry(entry: RawEntry): boolean {
    const role = entry.message?.role
    const content = entry.message?.content

    if (role === 'user') {
      return (
        entry.isSynthetic === true ||
        isShutdownTeamPrompt(content) ||
        isTeamLeadNotice(content) ||
        shouldHideCommandMetadataContent(content) ||
        this.isTaskNotificationContent(content)
      )
    }

    if (role === 'assistant') {
      return this.isSyntheticNoResponseAssistant(content)
    }

    return false
  }

  private isVisibleTranscriptMessageEntry(entry: RawEntry): boolean {
    if (!entry.message?.role) return false
    // Collaboration deliveries are persisted as isMeta prompts; they carry a real
    // cross-session message the user must see, so they are the one exception.
    if (entry.isMeta && !parseSessionCollaborationEnvelope(entry.message.content)) return false
    if (
      entry.type !== 'user' &&
      entry.type !== 'assistant' &&
      entry.type !== 'system'
    ) {
      return false
    }
    return !this.shouldHideTranscriptEntry(entry)
  }

  // Unrelated command metadata is hidden from history. Consume its output
  // here, before it can be mistaken for a standalone Stop hook marker.
  private matchesGoalLocalCommand(entry: RawEntry, context = { skipOutput: false }): boolean {
    if (
      entry.type !== 'system' ||
      entry.subtype !== 'local_command' ||
      typeof entry.content !== 'string'
    ) {
      if (entry.type === 'user' || entry.type === 'assistant') context.skipOutput = false
      return false
    }

    const commandName = this.readXmlTag(entry.content, 'command-name')?.replace(/^\//, '')
    if (commandName) {
      context.skipOutput = commandName !== 'goal'
      return !context.skipOutput
    }

    const output =
      this.readXmlTag(entry.content, 'local-command-stdout') ??
      this.readXmlTag(entry.content, 'local-command-stderr')
    if (!output) return false
    const skip = context.skipOutput
    context.skipOutput = false
    return !skip && looksLikeGoalCommandOutput(output)
  }

  private goalLocalCommandEntryToMessage(entry: RawEntry, context: { skipOutput: boolean }): MessageEntry | null {
    if (!this.matchesGoalLocalCommand(entry, context)) return null
    return {
      id: entry.uuid || crypto.randomUUID(),
      type: 'system',
      content: entry.content,
      timestamp: entry.timestamp || new Date().toISOString(),
      parentUuid: entry.parentUuid ?? undefined,
      isSidechain: entry.isSidechain,
    }
  }

  private extractAgentToolUseId(entry: RawEntry): string | undefined {
    const content = entry.message?.content
    if (!Array.isArray(content)) return undefined

    for (const block of content as Array<Record<string, unknown>>) {
      if (
        block.type === 'tool_use' &&
        (block.name === 'Agent' || block.name === 'Task') &&
        typeof block.id === 'string'
      ) {
        return block.id
      }
    }

    return undefined
  }

  private extractAgentToolUseIdsFromMessage(message: MessageEntry): string[] {
    if (message.type !== 'tool_use' || !Array.isArray(message.content)) {
      return []
    }

    return (message.content as ContentBlock[])
      .filter((block) =>
        block.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')
      )
      .flatMap((block) => (typeof block.id === 'string' ? [block.id] : []))
  }

  private extractTextFromContent(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''

    return (content as ContentBlock[])
      .flatMap((block) => (typeof block.text === 'string' ? [block.text] : []))
      .join('\n')
  }

  private extractAgentIdFromResultText(text: string): string | undefined {
    const match = text.match(/(?:^|\n)\s*agentId:\s*([A-Za-z0-9_-]+)/)
    return match?.[1]
  }

  private extractAgentResultLinks(messages: MessageEntry[]) {
    const agentToolUseIds = new Set(
      messages.flatMap((message) => this.extractAgentToolUseIdsFromMessage(message)),
    )
    if (!agentToolUseIds.size) return []

    const toolKey = createTrajectoryToolKey()
    const counts = new Map<string, number>()
    type Issuer = { launches: number; receipts: ContentBlock[] }
    const issuers = new Map<string, Issuer>()
    const calls: Array<{
      toolUseId: string
      ordinal: number
      messageId: string
      block: ContentBlock
      issuer: Issuer
    }> = []
    let position = 0

    for (const message of messages) {
      if (!Array.isArray(message.content)) continue
      const call = message.type === 'tool_use'
      if (!call && message.type !== 'tool_result') continue

      for (const block of message.content as ContentBlock[]) {
        if (block.type !== message.type) continue
        const toolUseId = call ? block.id : block.tool_use_id
        if (typeof toolUseId !== 'string' || !agentToolUseIds.has(toolUseId)) continue

        // A sidechain result may derive its parent from this very call.
        // parentUuid alone is a sequential link, never an issuer.
        const record = {
          type: call ? 'assistant' : 'user',
          uuid: message.id,
          sourceToolAssistantUUID: message.sourceToolAssistantUUID,
          isSidechain: message.isSidechain,
          parent_tool_use_id: message.isSidechain && message.parentToolUseId === toolUseId
            ? undefined : message.parentToolUseId,
        }
        const key = toolKey(toolUseId, record, position++)
        const issuer: Issuer = issuers.get(key) ?? { launches: 0, receipts: [] }
        issuers.set(key, issuer)
        if (!call) {
          issuer.receipts.push(block)
          continue
        }

        // A sourced result can precede its launch. Close that slot before
        // matching the next legacy result to a single outstanding call.
        if (issuer.receipts.length) {
          toolKey(toolUseId, { ...record, type: 'user', sourceToolAssistantUUID: message.id }, position)
        }
        issuer.launches++
        const ordinal = (counts.get(toolUseId) ?? 0) + 1
        counts.set(toolUseId, ordinal)
        if (block.name === 'Agent' || block.name === 'Task') {
          calls.push({ toolUseId, ordinal, messageId: message.id, block, issuer })
        }
      }
    }

    return calls.map(({ toolUseId, ordinal, messageId, block, issuer }) => {
      const ids = new Set<string>()
      for (const receipt of issuer.receipts) {
        const id = this.extractAgentIdFromResultText(this.extractTextFromContent(receipt.content))
        if (id) ids.add(id)
      }
      const agentId = issuer.launches === 1 && ids.size === 1 ? ids.values().next().value : undefined
      return {
        toolUseId, ordinal, messageId, block, receipts: issuer.receipts, agentId,
        reused: counts.get(toolUseId)! > 1,
      }
    })
  }

  private namespaceSubagentContentIds(content: unknown, namespace: string): unknown {
    if (!Array.isArray(content)) return content

    return (content as ContentBlock[]).map((block) => {
      if (!block || typeof block !== 'object') return block
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        return {
          ...block,
          id: `${namespace}/${block.id}`,
          original_tool_use_id: block.id,
        }
      }
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        return {
          ...block,
          tool_use_id: `${namespace}/${block.tool_use_id}`,
          original_tool_use_id: block.tool_use_id,
        }
      }
      return block
    })
  }

  private subagentTranscriptPath(
    projectDir: string,
    sessionId: string,
    agentId: string,
  ): string {
    const normalizedAgentId = agentId.startsWith('agent-') ? agentId : `agent-${agentId}`
    return path.join(
      this.getProjectsDir(),
      projectDir,
      sessionId,
      'subagents',
      `${normalizedAgentId}.jsonl`,
    )
  }

  private async loadSubagentToolMessages(
    projectDir: string,
    sessionId: string,
    parentToolUseId: string,
    agentId: string,
    omission?: TranscriptReadBudget,
  ): Promise<SubagentMessagesResult> {
    const filePath = this.subagentTranscriptPath(projectDir, sessionId, agentId)
    const { entries, exists, parseComplete } = await this.readJsonlFileWithDiagnostics(filePath, { omission })
    const namespace = `${parentToolUseId}/${agentId}`
    const messages: MessageEntry[] = []

    for (const entry of entries) {
      if (!entry.message?.role || entry.isMeta) continue
      if (this.shouldHideTranscriptEntry(entry)) continue
      if (entry.type !== 'user' && entry.type !== 'assistant' && entry.type !== 'system') {
        continue
      }

      const message = this.entryToMessage(
        {
          ...entry,
          message: {
            ...entry.message,
            content: this.namespaceSubagentContentIds(entry.message.content, namespace),
          },
        },
        parentToolUseId,
      )
      if (message && (message.type === 'tool_use' || message.type === 'tool_result')) {
        messages.push(message)
      }
    }

    return {
      messages,
      subagentEvidenceComplete: exists && parseComplete,
    }
  }

  private async appendSubagentToolMessages(
    projectDir: string,
    sessionId: string,
    messages: MessageEntry[],
    omission?: TranscriptReadBudget,
  ): Promise<SubagentMessagesResult> {
    const maxSubagentDepth = 16
    const maxSubagentTranscripts = 128
    const maxSubagentMessages = 20_000
    type PendingLink = {
      parentToolUseId: string
      agentId: string
      depth: number
      ancestry: Set<string>
    }
    const transcriptIdentity = (agentId: string) => {
      const transcriptPath = path.resolve(
        this.subagentTranscriptPath(projectDir, sessionId, agentId),
      )
      return process.platform === 'win32' ? transcriptPath.toLowerCase() : transcriptPath
    }

    const allMessages = [...messages]
    const loadedLinks = new Set<string>()
    let loadedTranscriptCount = 0
    let loadedMessageCount = 0
    let subagentEvidenceComplete = true
    let pendingLinks: PendingLink[] = []
    const enqueue = (batch: MessageEntry[], depth: number, ancestry: Set<string>) => {
      // A resumed agent can share a single transcript across several calls.
      // The file alone cannot attribute its writes to any one of those turns.
      const groups = Map.groupBy(this.extractAgentResultLinks(batch), link =>
        link.agentId && JSON.stringify([link.toolUseId, transcriptIdentity(link.agentId)]))
      for (const group of groups.values()) {
        const [link] = group
        if (group.length !== 1 || !link?.agentId) {
          subagentEvidenceComplete = false
          continue
        }
        let parentToolUseId = link.toolUseId
        if (link.reused) {
          // Checkpoints join on block.id and parentToolUseId. Scope both
          // ends in the merged view, including UUID-less legacy turns.
          parentToolUseId = scopedTrajectoryToolId(JSON.stringify([link.toolUseId, link.ordinal]))
          link.block.original_tool_use_id ??= link.toolUseId
          link.block.id = parentToolUseId
          for (const receipt of link.receipts) {
            receipt.original_tool_use_id ??= link.toolUseId
            receipt.tool_use_id = parentToolUseId
          }
        }
        pendingLinks.push({ parentToolUseId, agentId: link.agentId, depth, ancestry })
      }
    }
    enqueue(messages, 1, new Set())

    while (pendingLinks.length > 0) {
      const newLinks = pendingLinks.filter(({ parentToolUseId, agentId, depth, ancestry }) => {
        const identity = transcriptIdentity(agentId)
        if (ancestry.has(identity)) {
          return false
        }
        if (depth > maxSubagentDepth || loadedTranscriptCount >= maxSubagentTranscripts) {
          subagentEvidenceComplete = false
          return false
        }
        const key = `${parentToolUseId}\u0000${agentId}`
        if (loadedLinks.has(key)) return false
        loadedLinks.add(key)
        loadedTranscriptCount += 1
        return true
      })
      if (newLinks.length === 0) break

      const loadedChildren = await Promise.all(
        newLinks.map(async (link) => ({
          link,
          result: await this.loadSubagentToolMessages(
            projectDir,
            sessionId,
            link.parentToolUseId,
            link.agentId,
            omission,
          ),
        })),
      )
      pendingLinks = []
      for (const { link, result } of loadedChildren) {
        const childMessages = result.messages
        if (!result.subagentEvidenceComplete) subagentEvidenceComplete = false
        const remainingMessageCapacity = maxSubagentMessages - loadedMessageCount
        if (remainingMessageCapacity <= 0) {
          subagentEvidenceComplete = false
          break
        }
        const acceptedMessages = childMessages.slice(0, remainingMessageCapacity)
        if (acceptedMessages.length < childMessages.length) {
          subagentEvidenceComplete = false
        }
        loadedMessageCount += acceptedMessages.length
        allMessages.push(...acceptedMessages)

        const ancestry = new Set(link.ancestry)
        ancestry.add(transcriptIdentity(link.agentId))
        enqueue(acceptedMessages, link.depth + 1, ancestry)
      }
    }

    return { messages: allMessages, subagentEvidenceComplete }
  }

  private resolveParentToolUseId(
    entry: RawEntry,
    entriesByUuid: Map<string, RawEntry>,
    cache: Map<string, string | undefined>,
  ): string | undefined {
    if (
      typeof entry.parent_tool_use_id === 'string' &&
      entry.parent_tool_use_id.length > 0
    ) {
      return entry.parent_tool_use_id
    }

    if (entry.isSidechain !== true) {
      return undefined
    }

    const cacheKey = entry.uuid
    if (cacheKey && cache.has(cacheKey)) {
      return cache.get(cacheKey)
    }

    let resolved: string | undefined
    let currentParentUuid =
      typeof entry.parentUuid === 'string' ? entry.parentUuid : undefined
    const visited = new Set<string>()

    while (currentParentUuid && !visited.has(currentParentUuid)) {
      visited.add(currentParentUuid)
      const parentEntry = entriesByUuid.get(currentParentUuid)
      if (!parentEntry) break

      const directAgentToolUseId = this.extractAgentToolUseId(parentEntry)
      if (directAgentToolUseId) {
        resolved = directAgentToolUseId
        break
      }

      if (parentEntry.uuid && cache.has(parentEntry.uuid)) {
        resolved = cache.get(parentEntry.uuid)
        break
      }

      currentParentUuid =
        typeof parentEntry.parentUuid === 'string'
          ? parentEntry.parentUuid
          : undefined
    }

    if (cacheKey) {
      cache.set(cacheKey, resolved)
    }

    return resolved
  }

  // --------------------------------------------------------------------------
  // Title extraction
  // --------------------------------------------------------------------------

  private extractTitle(entries: RawEntry[]): string {
    // 1. Look for custom title entry (appended by renameSession) — highest priority
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!
      if (e.type === 'custom-title' && e.customTitle) {
        return e.customTitle
      }
    }

    // 2. Goal sessions should keep the original objective as the stable title.
    for (const e of entries) {
      const goalTitle = extractGoalCreationTitle(e)
      if (goalTitle) return goalTitle
    }

    // 3. Look for AI-generated title (written by titleService)
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!
      if (e.type === 'ai-title' && e.aiTitle) {
        const title = cleanSessionTitleSource(String(e.aiTitle))
        if (title) return title
      }
    }

    // 4. Look for first non-meta user message as title
    for (const e of entries) {
      if (e.type === 'user' && !e.isMeta && !e.isSynthetic && e.message?.role === 'user') {
        const title = extractTranscriptUserTitle(e.message.content)
        if (title) return title
      }
    }

    return 'Untitled Session'
  }

  // --------------------------------------------------------------------------
  // Session file discovery
  // --------------------------------------------------------------------------

  /**
   * Find all .jsonl session files across all project directories.
   * Returns an array of { filePath, projectDir, sessionId }.
   */
  private async discoverSessionFiles(projectFilter?: string, scope = this.getConfigDir()): Promise<
    Array<{ filePath: string; projectDir: string; sessionId: string }>
  > {
    const projectsDir = path.join(scope, 'projects')
    let projectDirs: string[]

    try {
      projectDirs = await fs.readdir(projectsDir)
    } catch {
      return []
    }

    // Optionally filter to a specific project
    if (projectFilter) {
      const sanitized = this.sanitizePath(normalizeDriveRootPathForPlatform(projectFilter))
      projectDirs = projectDirs.filter((d) => d === sanitized)
    }

    const results: Array<{ filePath: string; projectDir: string; sessionId: string }> = []

    for (const dir of projectDirs) {
      const dirPath = path.join(projectsDir, dir)

      // Ensure it's a directory
      try {
        const stat = await fs.stat(dirPath)
        if (!stat.isDirectory()) continue
      } catch {
        continue
      }

      let files: string[]
      try {
        files = await fs.readdir(dirPath)
      } catch {
        continue
      }

      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue
        const sessionId = file.replace('.jsonl', '')
        results.push({
          filePath: path.join(dirPath, file),
          projectDir: dir,
          sessionId,
        })
      }
    }

    return results
  }

  /**
   * Convert a sanitized directory name back to the original absolute path.
   * Reverses sanitizePath(): `-Users-nanmi-workspace` → `/Users/nanmi/workspace`.
   */
  desanitizePath(sanitized: string): string {
    // The sanitized form replaces all non-alphanumeric characters with '-'.
    // This fallback is necessarily lossy, but old Windows transcripts without
    // session-meta still need the drive separator restored well enough to resume.
    const windowsDrivePath = sanitized.match(/^([a-zA-Z])--(.+)$/)
    if (windowsDrivePath) {
      return `${windowsDrivePath[1]}:${path.win32.sep}${windowsDrivePath[2].replace(/-/g, path.win32.sep)}`
    }

    const windowsDriveRoot = sanitized.match(/^([a-zA-Z])--$/)
    if (windowsDriveRoot) {
      return `${windowsDriveRoot[1]}:${path.win32.sep}`
    }

    // On POSIX the original path starts with '/', so the sanitized form starts with '-'.
    // UNC-style Windows paths also recover to a leading double separator on Windows.
    return sanitized.replace(/-/g, path.sep)
  }

  /**
   * Find the .jsonl file for a given session ID.
   * Searches across all project directories since sessions may belong to any project.
   */
  private async validateIndexedTranscriptPath(
    filePath: string,
    projectDir: string,
    sessionId: string,
    projectsRoot: string,
  ): Promise<Stats> {
    const invalid = (): Error & { code: string } => Object.assign(
      new Error('Indexed transcript path failed scope validation'),
      { code: 'LOCAL_INDEX_PATH_INVALID' },
    )
    if (
      !this.isValidSessionId(sessionId) ||
      !projectDir ||
      path.basename(projectDir) !== projectDir ||
      path.basename(filePath) !== `${sessionId}.jsonl` ||
      path.basename(path.dirname(filePath)) !== projectDir
    ) {
      throw invalid()
    }

    const projectsDir = this.getProjectsDir()
    const expectedPath = path.join(projectsDir, projectDir, `${sessionId}.jsonl`)
    const indexedRealPath = await fs.realpath(filePath)
    const expectedRealPath = path.resolve(expectedPath) === path.resolve(filePath)
      ? indexedRealPath
      : await fs.realpath(expectedPath)
    const relativePath = path.relative(projectsRoot, indexedRealPath)
    if (
      expectedRealPath !== indexedRealPath ||
      relativePath === '..' ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      throw invalid()
    }

    const stat = await fs.stat(indexedRealPath)
    if (!stat.isFile()) throw invalid()
    return stat
  }

  private async findSessionFiles(
    sessionId: string
  ): Promise<Array<{ filePath: string; projectDir: string }>> {
    this.syncSharedMutationEpoch()
    if (!this.isValidSessionId(sessionId)) {
      return []
    }

    const indexMode = this.getUsableIndexMode()
    if (indexMode === 'on') {
      const indexedMutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
      try {
        const indexedMatches = this.localIndexGateway.findSessionFiles(sessionId)
        if (!this.indexStatusRemainsUsable()) {
          this.markIndexReadFailure()
        } else {
          const projectsRoot = indexedMatches.length > 0
            ? await fs.realpath(this.getProjectsDir())
            : null
          const hydratedMatches: Array<SessionFileMatch & { mtimeMs: number }> = []
          let hydrationFailed = false
          const failUnlessMissing = (error: unknown) =>
            (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'drop' as const : 'fail' as const
          for (const match of indexedMatches) {
            try {
              const stat = await this.validateIndexedTranscriptPath(
                match.filePath,
                match.projectDir,
                sessionId,
                projectsRoot!,
              )
              hydratedMatches.push({ ...match, mtimeMs: stat.mtimeMs })
            } catch (error) {
              if (failUnlessMissing(error) === 'fail') {
                hydrationFailed = true
                break
              }
            }
          }
          const rankedMatches = hydrationFailed
            ? null
            : await this.rankSessionFileMatches(hydratedMatches, failUnlessMissing)
          if (!rankedMatches) hydrationFailed = true
          if (
            rankedMatches &&
            rankedMatches.length > 0 &&
            indexedMutationEpoch === getSharedSessionMutationState(this.localIndexGateway).epoch
          ) {
            return rankedMatches.map(({ filePath, projectDir }) => ({ filePath, projectDir }))
          }
          if (hydrationFailed) this.markIndexReadFailure()
        }
      } catch {
        this.markIndexReadFailure()
      }
    }

    this.syncSharedMutationEpoch()
    const matches = await this.findSessionFilesFromFiles(sessionId)
    return matches.map(({ filePath, projectDir }) => ({ filePath, projectDir }))
  }

  private async findSessionFilesFromFiles(
    sessionId: string,
    strict = false,
  ): Promise<Array<SessionFileMatch & { stat: Stats }>> {
    const onReadError = (error: unknown): 'drop' => {
      if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return 'drop'
    }
    const projectsDir = this.getProjectsDir()
    let projectDirs: string[]

    try {
      projectDirs = await fs.readdir(projectsDir)
    } catch (error) {
      onReadError(error)
      return []
    }

    const matches: Array<SessionFileMatch & { mtimeMs: number; stat: Stats }> = []
    for (const dir of projectDirs) {
      const filePath = path.join(projectsDir, dir, `${sessionId}.jsonl`)
      try {
        // Project roots can contain ordinary files. They are not uncertain
        // directories, and must not turn a strict absence check into ENOTDIR.
        if (strict && !(await fs.stat(path.join(projectsDir, dir))).isDirectory()) continue
        const stat = await fs.stat(filePath)
        if (strict && !stat.isFile()) throw Object.assign(new Error('Session transcript is not a regular file'), { code: 'INVALID_SESSION_TRANSCRIPT' })
        matches.push({ filePath, projectDir: dir, mtimeMs: stat.mtimeMs, stat })
      } catch (error) {
        onReadError(error)
        continue
      }
    }

    // Strict callers need all candidates, never a content-based choice between originals.
    if (strict) return matches
    return (await this.rankSessionFileMatches(matches, onReadError))!
  }

  async findSessionFile(
    sessionId: string
  ): Promise<{ filePath: string; projectDir: string } | null> {
    if (isSideChatId(sessionId)) return null
    return (await this.findSessionFiles(sessionId))[0] ?? null
  }

  /** Authoritative absence for decision cleanup; UI/index fallbacks stay forgiving. */
  async hasSessionStrict(sessionId: string): Promise<boolean> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      return !!side && !side.closed
    }
    if (!this.isValidSessionId(sessionId)) return false
    return (await this.findSessionFilesFromFiles(sessionId, true)).length > 0
  }

  /** Only UUIDs name product transcripts. Legacy named WebSocket channels have no file. */
  isValidSessionId(id: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  }

  /**
   * `hints.autoCompactWindow` receives the fallback window of the provider the
   * session runs on, so the shown window can honour the same cap compaction does.
   */
  private async getProviderContextWindowForSession(
    sessionId: string,
    model: string,
    launchInfoOverride?: ProviderContextWindowHint | null,
    hints: { autoCompactWindow?: string } = {},
  ): Promise<number | undefined> {
    const launchInfo = launchInfoOverride ?? await this.getSessionLaunchInfo(sessionId).catch(() => null)
    const providerIds: string[] = []
    const recordedProviderId = launchInfo?.runtimeProviderId
    let activeProviderId: string | null | undefined

    const getActiveProviderId = async (): Promise<string | null> => {
      if (activeProviderId === undefined) {
        const { activeId } = await this.providerService.listProviders().catch(() => ({ activeId: null }))
        activeProviderId = activeId
      }
      return activeProviderId
    }

    if (typeof recordedProviderId === 'string') {
      providerIds.push(recordedProviderId)
    } else if (recordedProviderId !== null) {
      const activeId = await getActiveProviderId()
      if (activeId) providerIds.push(activeId)
    }

    // Provider env model keys — these are the configured model names that
    // should be used as fallback matching keys when the transcript model name
    // (from the API response) doesn't match the modelContextWindows keys.
    // Third-party APIs may return model names with provider-specific suffixes
    // (e.g. "LongCat-2.0-Preview-LongCatAI" instead of "LongCat-2.0-Preview").
    const providerEnvModelKeys = [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
    ] as const

    // The provider the session actually runs on is the first one that still
    // exists: a recorded provider that was deleted hands over to the active one.
    let sessionProviderAutoCompactWindow: string | undefined
    let sawSessionProvider = false
    for (const providerId of providerIds) {
      const env = await this.providerService.getProviderRuntimeEnv(providerId).catch(() => null)
      hints.autoCompactWindow = env?.[AUTO_COMPACT_WINDOW_ENV_KEY]
      if (env && !sawSessionProvider) {
        sawSessionProvider = true
        sessionProviderAutoCompactWindow = hints.autoCompactWindow
      }
      if (!env && providerId === recordedProviderId) {
        // The provider this session recorded no longer exists (deleted or
        // re-created under a new id). A resumed session is relaunched with the
        // default provider in that case, so resolve the window the same way.
        const activeId = await getActiveProviderId()
        if (activeId && !providerIds.includes(activeId)) providerIds.push(activeId)
      }
      const rawContextWindows = env?.[MODEL_CONTEXT_WINDOWS_ENV_KEY]
      // The selected route sets the usable context even if the response
      // names a backend with different limits. Other models keep direct matches.
      const contextWindow = getModelContextWindowFromEnvValue(
        model,
        rawContextWindows,
        launchInfo?.runtimeModelId,
      )
      if (contextWindow !== undefined) {
        if (contextWindow > MODEL_CONTEXT_WINDOW_DEFAULT && is1mContextDisabled()) {
          return MODEL_CONTEXT_WINDOW_DEFAULT
        }
        return contextWindow
      }

      // Step 2: Prefer the model this session actually launched with. Some
      // third-party APIs return provider-specific aliases, but Desktop persists
      // the requested runtime model in session metadata.
      if (launchInfo?.runtimeModelId) {
        const runtimeModelWindow = getModelContextWindowFromEnvValue(
          launchInfo.runtimeModelId,
          rawContextWindows,
        )
        if (runtimeModelWindow !== undefined) {
          if (runtimeModelWindow > MODEL_CONTEXT_WINDOW_DEFAULT && is1mContextDisabled()) {
            return MODEL_CONTEXT_WINDOW_DEFAULT
          }
          return runtimeModelWindow
        }
      }

      // Step 3: If transcript model name didn't match, try matching with
      // the provider's configured model names as fallback keys.
      // This handles the case where the API response returns a model name
      // that differs from the user-configured model name (e.g. provider
      // appends its own suffix like "-LongCatAI").
      if (env && rawContextWindows) {
        for (const envKey of providerEnvModelKeys) {
          const configuredModel = env[envKey]
          if (!configuredModel) continue
          if (!providerModelLooksRelated(model, configuredModel)) continue
          const fallbackWindow = getModelContextWindowFromEnvValue(
            configuredModel,
            rawContextWindows,
          )
          if (fallbackWindow !== undefined) {
            if (fallbackWindow > MODEL_CONTEXT_WINDOW_DEFAULT && is1mContextDisabled()) {
              return MODEL_CONTEXT_WINDOW_DEFAULT
            }
            return fallbackWindow
          }
        }
      }
    }

    // Nothing matched: the model is resolved without provider configuration, and
    // only the provider the session started on may cap it.
    hints.autoCompactWindow = sessionProviderAutoCompactWindow

    // A session without recorded provider metadata always infers from saved
    // providers. When a provider was recorded but could not tell us the window
    // (Claude Official, a stale id, or a provider that never configured this
    // model), a unique saved-provider match still beats the 200K default — but
    // only for models whose window is not already known (built-in table,
    // OpenAI catalog, ...), so an official session is never overridden by a
    // proxy provider's configuration.
    if (
      recordedProviderId === undefined ||
      !hasKnownContextWindow(model)
    ) {
      return this.getUniqueSavedProviderContextWindow(model)
    }

    return undefined
  }

  private async getUniqueSavedProviderContextWindow(model: string): Promise<number | undefined> {
    const { providers } = await this.providerService.listProviders().catch(() => ({ providers: [] }))
    const matches: number[] = []
    const providerEnvModelKeys = [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
    ] as const

    for (const provider of providers) {
      const env = await this.providerService.getProviderRuntimeEnv(provider.id).catch(() => null)
      const rawContextWindows = env?.[MODEL_CONTEXT_WINDOWS_ENV_KEY]
      // Step 1: Try matching the transcript model name directly
      const contextWindow = getModelContextWindowFromEnvValue(
        model,
        rawContextWindows,
      )
      if (contextWindow !== undefined) {
        matches.push(contextWindow)
        continue
      }

      // Step 2: Fallback to provider configured model names.
      if (env && rawContextWindows) {
        for (const envKey of providerEnvModelKeys) {
          const configuredModel = env[envKey]
          if (!configuredModel) continue
          if (!providerModelLooksRelated(model, configuredModel)) continue
          const fallbackWindow = getModelContextWindowFromEnvValue(
            configuredModel,
            rawContextWindows,
          )
          if (fallbackWindow !== undefined) {
            matches.push(fallbackWindow)
            break // One match per provider is enough
          }
        }
      }
    }

    if (matches.length === 0) {
      return undefined
    }

    const uniqueWindows = new Set(matches)
    if (uniqueWindows.size !== 1) {
      return undefined
    }

    const contextWindow = [...uniqueWindows][0]!
    if (
      contextWindow > MODEL_CONTEXT_WINDOW_DEFAULT &&
      is1mContextDisabled()
    ) {
      return MODEL_CONTEXT_WINDOW_DEFAULT
    }
    return contextWindow
  }

  async getSessionModelContextWindow(
    sessionId: string,
    model: string,
    launchInfo?: ProviderContextWindowHint | null,
  ): Promise<number> {
    const hints: { autoCompactWindow?: string } = {}
    const providerContextWindow = await this.getProviderContextWindowForSession(
      sessionId,
      model,
      launchInfo,
      hints,
    )
    if (providerContextWindow !== undefined) {
      return applyAutoCompactWindowLimit(providerContextWindow, hints.autoCompactWindow, true)
    }

    try {
      return applyAutoCompactWindowLimit(
        getContextWindowForModel(model),
        hints.autoCompactWindow,
        isModelWindowKnownForAutoCompact(model),
      )
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes('Config accessed before allowed')
      ) {
        return MODEL_CONTEXT_WINDOW_DEFAULT
      }
      throw err
    }
  }

  async getTranscriptMetadata(sessionId: string): Promise<TranscriptMetadataSnapshot | null> {
    return (await this.getInspectionTranscriptSnapshot(sessionId))?.metadata ?? null
  }

  private async buildTranscriptContextEstimate(
    sessionId: string,
    latest: {
      model: string
      inputTokens: number
      outputTokens: number
      cacheReadInputTokens: number
      cacheCreationInputTokens: number
    },
    estimatedTokensFromMessages: number,
    estimatedTokensAfterUsage: number,
    transcriptHasMediaInput: boolean,
    launchInfo?: ProviderContextWindowHint | null,
  ): Promise<TranscriptContextEstimate> {
    const rawMaxTokens = await this.getSessionModelContextWindow(sessionId, latest.model, launchInfo)
    const promptTokens = latest.inputTokens + latest.cacheReadInputTokens + latest.cacheCreationInputTokens
    const providerTokens = promptTokens + latest.outputTokens
    const hasProviderUsage = providerTokens > 0
    const estimatedTokens = estimatedTokensFromMessages || promptTokens
    const contextBudget = calculateContextBudget({
      estimatedTokens,
      contextWindow: rawMaxTokens,
      currentUsage: {
        input_tokens: latest.inputTokens,
        output_tokens: latest.outputTokens,
        cache_read_input_tokens: latest.cacheReadInputTokens,
        cache_creation_input_tokens: latest.cacheCreationInputTokens,
      },
      usageTrust: getProviderUsageTrust({
        isFirstPartyAnthropic: isFirstPartyAnthropicBaseUrl(),
      }),
      hasMediaInput: transcriptHasMediaInput,
    })
    const totalTokens =
      hasProviderUsage && !contextBudget.ignoredUsageReason
        ? Math.min(
            Math.max(
              contextBudget.usedTokens,
              providerTokens + estimatedTokensAfterUsage,
            ),
            rawMaxTokens,
          )
        : contextBudget.usedTokens
    const percentage = rawMaxTokens > 0 ? Math.round((totalTokens / rawMaxTokens) * 100) : 0
    const usageCategories: TranscriptContextEstimate['categories'] = [
      { name: 'Input tokens', tokens: latest.inputTokens, color: '#8f3217' },
      { name: 'Cache read', tokens: latest.cacheReadInputTokens, color: '#0f5c8f' },
      { name: 'Cache write', tokens: latest.cacheCreationInputTokens, color: '#7c3aed' },
      { name: 'Output tokens', tokens: latest.outputTokens, color: '#2f7d32' },
    ]
    const contextCategories: TranscriptContextEstimate['categories'] =
      totalTokens === providerTokens
        ? usageCategories
        : [{ name: 'Estimated context', tokens: totalTokens, color: '#8f3217' }]
    const categories: TranscriptContextEstimate['categories'] = [
      ...contextCategories,
      { name: 'Free space', tokens: Math.max(0, rawMaxTokens - totalTokens), color: '#a1a1aa', isDeferred: true },
    ].filter((category) => category.tokens > 0)

    const filledSquares = Math.max(0, Math.min(100, Math.round((totalTokens / Math.max(1, rawMaxTokens)) * 100)))
    const gridRows = Array.from({ length: 10 }, (_, row) =>
      Array.from({ length: 10 }, (_, col) => {
        const index = row * 10 + col
        const isFilled = index < filledSquares
        return {
          color: isFilled ? '#8f3217' : '#a1a1aa',
          isFilled,
          categoryName: isFilled ? 'Input context' : 'Free space',
          tokens: Math.round(rawMaxTokens / 100),
          percentage: 1,
          squareFullness: isFilled ? 1 : 0,
        }
      }),
    )

    return {
      categories,
      totalTokens,
      maxTokens: rawMaxTokens,
      rawMaxTokens,
      percentage,
      gridRows,
      model: latest.model,
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      apiUsage: {
        input_tokens: latest.inputTokens,
        output_tokens: latest.outputTokens,
        cache_creation_input_tokens: latest.cacheCreationInputTokens,
        cache_read_input_tokens: latest.cacheReadInputTokens,
      },
    }
  }

  async getTranscriptContextEstimate(sessionId: string): Promise<TranscriptContextEstimate | null> {
    return (await this.getInspectionTranscriptSnapshot(sessionId))?.contextEstimate ?? null
  }

  async getTranscriptUsage(sessionId: string): Promise<TranscriptUsageSnapshot | null> {
    return (await this.getInspectionTranscriptSnapshot(sessionId))?.usage ?? null
  }

  async getInspectionTranscriptSnapshot(sessionId: string): Promise<SessionInspectionTranscriptSnapshot | null> {
    const found = await this.findSessionFile(sessionId)
    if (!found) return null
    const stat = await fs.stat(found.filePath, { bigint: true })
    // The transcript is immutable between polls, but its interpreted token budget
    // also depends on editable provider settings and process-level overrides.
    const providers = await this.providerService.listProviders().catch(() => null)
    const contextRevision = createHash('sha256').update(JSON.stringify({
      activeId: providers?.activeId,
      providers: providers?.providers.map(provider => ({
        id: provider.id,
        models: provider.models,
        modelContextWindows: provider.modelContextWindows,
        model1mSupport: provider.model1mSupport,
        autoCompactWindow: provider.autoCompactWindow,
      })),
      env: [
        MODEL_CONTEXT_WINDOWS_ENV_KEY, 'CLAUDE_CODE_DISABLE_1M_CONTEXT',
        'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'USER_TYPE', 'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_AZURE_OPENAI',
      ].map(name => process.env[name] ?? null),
    })).digest('hex')
    const key = `${found.filePath}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${contextRevision}`
    const existing = this.inspectionSnapshots.get(key)
    if (existing) return existing
    const request = (async () => {
      const snapshot = await this.readInspectionTranscriptSnapshot(sessionId)
      const after = await fs.stat(found.filePath, { bigint: true })
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
        throw ApiError.conflict('Transcript changed during inspection; retry the request')
      }
      if (snapshot && Buffer.byteLength(JSON.stringify(snapshot)) > 1024 * 1024) {
        throw new ApiError(413, 'Transcript inspection exceeds its display budget', 'HISTORY_INSPECTION_LIMIT')
      }
      return snapshot
    })()
    this.inspectionSnapshots.set(key, request)
    while (this.inspectionSnapshots.size > 8) this.inspectionSnapshots.delete(this.inspectionSnapshots.keys().next().value!)
    try { return await request }
    catch (error) { this.inspectionSnapshots.delete(key); throw error }
  }

  private async readInspectionTranscriptSnapshot(sessionId: string): Promise<SessionInspectionTranscriptSnapshot | null> {
    const matches = await this.findSessionFiles(sessionId)
    const found = matches[0]
    if (!found) return null

    const execution: ExecutionMetadata = {}
    let latestWorkDir: string | null = null
    let latestCwd: string | null = null
    let repository: PreparedSessionWorkspace['repository'] | undefined
    let worktreeSession: PersistedWorktreeSession | null | undefined
    let additionalDirectories: string[] = []
    let agentProfile: 'standard' | 'lean' = 'standard'
    let permissionMode: string | undefined
    let provider: LaunchProvider = {}
    let runtimeModelId: string | undefined
    let effortLevel: string | undefined
    let modes: RuntimeModes = {}
    let customTitle: string | null = null
    let transcriptMessageCount = 0
    const metadata: TranscriptMetadataSnapshot = {}
    let runtimeUsage: z.infer<typeof runtimeUsageRecord> | undefined

    type ModelRow = Omit<TranscriptUsageSnapshot['models'][number], keyof CostDisplay>
    const models = new Map<string, ModelRow>()
    const modelRuntimeHints = new Map<string, ProviderContextWindowHint>()
    const totals: CostTotals = { costUSD: 0 }
    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalCacheReadInputTokens = 0
    let totalCacheCreationInputTokens = 0
    let totalWebSearchRequests = 0
    let firstUsageAt: number | null = null
    let lastUsageAt: number | null = null

    const contextState = createTranscriptContextAccumulator()
    const usageLedger: UsageLedger = new Map()

    // Price each request after its last block. A receipt can arrive after
    // the counters, replace an estimate or correct a previous currency.
    const addRequest = (tokens: UsageIncrement['total']) => {
      if (!tokens.cost && !usageUnits(tokens)) return
      const model = tokens.model ?? 'unknown'
      let modelUsage = models.get(model)
      if (!modelUsage) {
        modelUsage = {
          model,
          displayName: resolveModelCosts(model) ? normalizePricingModelId(model) : model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: 0,
          maxOutputTokens: getModelMaxOutputTokens(model).default,
        }
        models.set(model, modelUsage)
      }

      modelUsage.inputTokens += tokens.inputTokens
      modelUsage.outputTokens += tokens.outputTokens
      modelUsage.cacheReadInputTokens += tokens.cacheReadInputTokens
      modelUsage.cacheCreationInputTokens += tokens.cacheCreationInputTokens
      modelUsage.webSearchRequests += tokens.webSearchRequests
      addCosts(modelUsage, requestCosts(model, tokens))
      totalInputTokens += tokens.inputTokens
      totalOutputTokens += tokens.outputTokens
      totalCacheReadInputTokens += tokens.cacheReadInputTokens
      totalCacheCreationInputTokens += tokens.cacheCreationInputTokens
      totalWebSearchRequests += tokens.webSearchRequests
    }

    const addUsage = (entry: RawEntry, report: ReturnType<typeof usageReports>[number]) => {
      const claim = claimUsageRecord(entry, usageLedger, report)
      if (!claim) return
      const { key, increment } = claim
      const model = increment.total.model ?? report.model
      if (increment.isEmpty && !increment.total.cost && !usageUnits(increment.total)) return
      if (!modelRuntimeHints.has(model)) {
        if (modelRuntimeHints.size >= 64 || model.length > 512) throw new ApiError(413, 'Usage inspection exceeds its model budget', 'HISTORY_INSPECTION_LIMIT')
        // An advisor's context window is independent of the primary model.
        modelRuntimeHints.set(model, {
          runtimeProviderId: provider.runtimeProviderId,
          runtimeModelId: report.suffix ? undefined : runtimeModelId,
        })
      }
      if (key === null) addRequest(increment.total)

      if (!increment.isEmpty && entry.timestamp) {
        const time = Date.parse(entry.timestamp)
        if (!Number.isNaN(time)) {
          firstUsageAt = firstUsageAt === null ? time : Math.min(firstUsageAt, time)
          lastUsageAt = lastUsageAt === null ? time : Math.max(lastUsageAt, time)
        }
      }
    }

    await this.streamJsonlFile(found.filePath, (entry) => {
      if (entry.runtimeUsage && entry.sessionId === sessionId) {
        const parsed = runtimeUsageRecord.safeParse(entry.runtimeUsage)
        if (parsed.success) {
          // On resume some agents publish only a context window until the next billable turn.
          runtimeUsage = runtimeUsage?.nativeSessionId === parsed.data.nativeSessionId
            ? { ...runtimeUsage, ...parsed.data }
            : parsed.data
        }
      }
      if (typeof entry.message?.model === 'string') {
        metadata.model = entry.message.model
      }
      if (typeof entry.cwd === 'string') {
        metadata.cwd = entry.cwd
        latestCwd = normalizeDriveRootPathForPlatform(entry.cwd)
      }
      if (typeof entry.version === 'string') {
        metadata.version = entry.version
      }

      if (entry.type === 'session-meta') {
        if (entry.agentProfile === 'standard' || entry.agentProfile === 'lean') agentProfile = entry.agentProfile
        const record = entry as Record<string, unknown>
        applyExecutionMetadata(execution, record)
        if (record.additionalDirectories !== undefined) additionalDirectories = normalizeAdditionalDirectories(record.additionalDirectories)
        if (typeof record.workDir === 'string') {
          latestWorkDir = normalizeDriveRootPathForPlatform(record.workDir)
        }
        if (
          typeof entry.permissionMode === 'string' &&
          VALID_SESSION_PERMISSION_MODES.has(entry.permissionMode)
        ) {
          permissionMode = entry.permissionMode
        }
        provider = resolveLaunchProvider(record, provider)
        if (typeof record.runtimeModelId === 'string') {
          runtimeModelId = record.runtimeModelId
        }
        effortLevel = resolveSessionEffortLevel(record, effortLevel)
        modes = resolveSessionModes(record, modes)
      }

      const candidateRepository = (entry as Record<string, unknown>)?.repository
      if (candidateRepository && typeof candidateRepository === 'object') {
        repository = candidateRepository as PreparedSessionWorkspace['repository']
      }

      if (entry.type === 'worktree-state') {
        if (entry.worktreeSession === null) {
          worktreeSession = null
        } else if (
          entry.worktreeSession &&
          typeof entry.worktreeSession === 'object' &&
          typeof entry.worktreeSession.worktreePath === 'string' &&
          typeof entry.worktreeSession.worktreeName === 'string'
        ) {
          worktreeSession = entry.worktreeSession
        }
      }

      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
        customTitle = entry.customTitle
      }

      if (
        !entry.isMeta &&
        !!entry.message?.role &&
        (entry.type === 'user' || entry.type === 'assistant' || entry.type === 'system')
      ) {
        transcriptMessageCount += 1
      }

      accumulateTranscriptContext(contextState, entry)

      const usage = entry.message?.usage
      const model = entry.message?.model
      if (!usage || entry.type !== 'assistant') return

      // Advisor calls contribute to session costs, never to the primary
      // model's context window. Deduplicate their content blocks independently.
      for (const report of usageReports(model ?? 'unknown', usage)) addUsage(entry, report)
    })

    const workDir = latestWorkDir || latestCwd || this.desanitizePath(found.projectDir) || process.cwd()
    const launchInfo: SessionLaunchInfo = {
      ...await this.resolveExecutionBinding(sessionId, matches, workDir, execution.cliRuntimeId, execution.rawExecutionBinding),
      ...await this.placeholderProvider(matches, provider),
      additionalDirectories,
      filePath: found.filePath,
      projectDir: found.projectDir,
      workDir,
      repository,
      worktreeSession,
      transcriptMessageCount,
      customTitle,
      agentProfile,
      permissionMode,
      ...(provider.runtimeProviderId !== undefined && { runtimeProviderId: provider.runtimeProviderId }),
      ...(provider.runtimePreserveProvider !== undefined && { runtimePreserveProvider: provider.runtimePreserveProvider }),
      ...(provider.runtimeAccountRevision && { runtimeAccountRevision: provider.runtimeAccountRevision }),
      ...(runtimeModelId ? { runtimeModelId } : {}),
      ...(effortLevel ? { effortLevel } : {}),
      ...readRuntimeModes(modes),
    }

    for (const request of usageLedger.values()) addRequest(request)
    for (const modelUsage of models.values()) {
      addCosts(totals, modelUsage)
      modelUsage.contextWindow = await this.getSessionModelContextWindow(
        sessionId,
        modelUsage.model,
        modelRuntimeHints.get(modelUsage.model),
      )
    }

    const usage = models.size === 0
      ? null
      : {
          source: 'transcript' as const,
          totalCostUSD: totals.costUSD,
          ...displayCosts(totals),
          hasUnknownModelCost: Boolean(totals.costUnavailable),
          totalAPIDuration: 0,
          // Generation timings live only in the CLI process (and the resume snapshot it
          // writes to project config); a transcript has no per-response span to rebuild
          // them from, so callers must treat 0 as "unknown" rather than "instant".
          totalDecodeDuration: 0,
          totalTtftDuration: 0,
          totalDuration:
            firstUsageAt !== null && lastUsageAt !== null
              ? Math.max(0, Math.round((lastUsageAt - firstUsageAt) / 1000))
              : 0,
          totalLinesAdded: 0,
          totalLinesRemoved: 0,
          totalInputTokens,
          totalOutputTokens,
          totalCacheReadInputTokens,
          totalCacheCreationInputTokens,
          totalWebSearchRequests,
          models: Array.from(models.values(), row => ({ ...row, ...displayCosts(row) })),
        }
    const latestContextUsage = resolveTranscriptContextUsage(contextState)
    const contextEstimate = latestContextUsage
      ? await this.buildTranscriptContextEstimate(
          sessionId,
          latestContextUsage,
          contextState.estimatedTokensFromMessages,
          contextState.estimatedTokensAfterUsage,
          contextState.transcriptHasMediaInput,
          launchInfo,
        )
      : null

    const { nativeSessionId, ...usageFields } = runtimeUsage ?? {}
    return {
      launchInfo,
      metadata,
      ...(nativeSessionId && launchInfo.executionBinding?.nativeSessionId === nativeSessionId && { runtimeUsage: usageFields }),
      usage,
      contextEstimate,
    }
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /** Browse one logical project's history independently of the recent list. */
  async listProjectHistory(options: ProjectHistoryOptions): Promise<ProjectHistoryPage> {
    return this.projectHistory.list(options)
  }

  /** Load the newest few sessions for every logical project in one request. */
  async listProjectPreviews(perProjectLimit?: number): Promise<ProjectSessionPreviews> {
    return this.projectHistory.listPreviews(perProjectLimit)
  }

  private projectHistoryRevision(): string {
    this.syncSharedMutationEpoch()
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const indexed = this.getUsableIndexMode() === 'on'
    const status = indexed ? this.localIndexGateway.getPublicStatus() : null
    const degradedPlan = indexed ? null : this.getDegradedListPlan()
    const indexRevision = indexed || degradedPlan ? this.localIndexGateway.getSessionReadRevision?.() : null
    return JSON.stringify([scope, this.sessionListCacheGeneration,
      readSessionArchiveSnapshot(scope).revision,
      indexRevision,
      indexed && (status?.state === 'ready' || status?.state === 'building')
        ? ['indexed', indexRevision == null ? status.lastUpdatedAt : null]
        : degradedPlan
          ? ['degraded', degradedPlan.revision]
          : 'files'])
  }

  private async loadProjectHistoryRows(): Promise<ProjectHistoryRow[]> {
    const scope = this.getConfigDir()
    let indexedRows: IndexedSessionRow[] | null = null
    const unknownIds = new Set<string>()
    const indexed = this.getUsableIndexMode() === 'on'
    const degradedPlan = indexed ? null : this.getDegradedListPlan()
    if (indexed || degradedPlan) {
      const status = this.localIndexGateway.getPublicStatus()
      if (degradedPlan || status.state === 'ready' || status.state === 'building') {
        try {
          indexedRows = []
          // No await between index pages: a coordinator projection cannot shift
          // the order while this synchronous metadata snapshot is collected.
          for (let offset = 0; ; offset += 500) {
            const page = this.localIndexGateway.listSessions({ limit: 500, offset })
            if (degradedPlan ? !this.degradedListRemainsServable() : !this.indexStatusRemainsUsable()) {
              throw new Error('Index unavailable')
            }
            indexedRows.push(...degradedPlan
              ? page.sessions.filter(row => !degradedPlan.excludedPaths.has(path.resolve(row.transcriptPath)))
              : page.sessions)
            if (offset + page.sessions.length >= page.total) break
            if (page.sessions.length === 0) break
          }
          // A cold index can still carry an inline archive after its only
          // transcript was deleted. Such rows also feed sidebar archive IDs.
          const archive = readSessionArchiveSnapshot(scope)
          indexedRows = indexedRows.filter(row =>
            !resolveSessionArchive(archive, row.id, row.legacyArchived) || this.hasArchiveSource(row))
          if (degradedPlan) indexedRows.push(...await this.readExcludedTranscriptRows(degradedPlan, scope, undefined, unknownIds))
        } catch {
          this.markIndexReadFailure()
          indexedRows = null
        }
      }
    }
    if (indexedRows === null) {
      const indexMode = this.getUsableIndexMode()
      if (indexMode === 'on') {
        // Same rule as listSessions: never scan every JSONL just to fill history.
        return []
      }
      indexedRows = []
      // Files remain authoritative in off/shadow mode. Summaries are streamed
      // and shared with the existing list cache; messages never load.
      for (const file of await this.discoverSessionFiles(undefined, scope)) {
        try {
          const stat = await fs.stat(file.filePath)
          const summary = await this.getCachedSessionListSummary(file.filePath, file.projectDir, stat, scope)
          if (!summary.isTeamWorker) indexedRows.push({ ...summary, id: file.sessionId, projectPath: file.projectDir, transcriptPath: file.filePath })
        } catch { unknownIds.add(file.sessionId) }
      }
    }

    const roots = new Map<string, string | null>()
    const rows: ProjectHistoryRow[] = []
    for (const row of indexedRows) {
      // Thousands of sessions normally share a handful of workspaces. Resolve
      // each candidate once, preserving the same worktree/git boundary as list.
      const candidate = isMobileSidecar()
        ? row.workDir
        : row.worktreeSession?.originalCwd || row.repository?.repoRoot || row.workDir || this.desanitizePath(row.projectPath)
      const key = JSON.stringify([candidate, Boolean(row.workDir)])
      let root = roots.get(key)
      if (!roots.has(key)) {
        root = await this.resolveProjectRootFromSessionMetadata({
          worktreeSession: row.worktreeSession, repository: row.repository,
          workDir: row.workDir, fallbackProjectDir: row.projectPath,
        })
        roots.set(key, root)
      }
      rows.push({ ...row, legacyArchived: unknownIds.has(row.id) ? null : row.legacyArchived, logicalProjectRoot: root || row.workDir || row.projectPath || 'unknown' })
    }
    return rows
  }

  getSessionSuggestionMetadata(sessionIds: string[]): Array<{ id: string; title: string; workDir: string | null; projectPath: string; modifiedAt: string }> {
    this.syncSharedMutationEpoch()
    if (this.getUsableIndexMode() !== 'on') return []
    try {
      const rows = this.localIndexGateway.getSessionSuggestionMetadata?.(sessionIds.slice(0, 100)) ?? []
      if (!this.indexStatusRemainsUsable()) return []
      return rows.map(({ id, title, workDir, projectPath, modifiedAt }) => ({ id, title, workDir, projectPath, modifiedAt }))
    } catch { this.markIndexReadFailure(); return [] }
  }

  /** Metadata-only reference lookup: no per-result transcript or workspace hydration. */
  async searchSessionMetadata(query: string, options: {
    limit?: number; offset?: number; signal?: AbortSignal; deadlineMs?: number; allowedIds?: ReadonlySet<string>
  } = {}): Promise<{
    sessions: Array<{ id: string; title: string; workDir: string | null; projectPath: string; modifiedAt: string }>
    total: number; truncated?: boolean; missingIds?: ReadonlySet<string>
  }> {
    options.signal?.throwIfAborted()
    this.syncSharedMutationEpoch()
    const remaining = options.allowedIds && new Set(options.allowedIds)
    const limit = Math.min(remaining?.size ?? 100, Math.max(1, options.limit ?? 30))
    const offset = Math.max(0, options.offset ?? 0)
    const epoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    if (!remaining && this.getUsableIndexMode() === 'on') {
      try {
        const result = this.localIndexGateway.searchSessionMetadata?.(query, { limit, offset })
        if (result && epoch === getSharedSessionMutationState(this.localIndexGateway).epoch && this.indexStatusRemainsUsable()) {
          return { sessions: result.sessions.map(({ id, title, workDir, projectPath, modifiedAt }) => ({ id, title, workDir, projectPath, modifiedAt })), total: result.total }
        }
      } catch { this.markIndexReadFailure() }
    }
    // Scan the metadata projection once, rank before limiting, and reuse its
    // summary cache. Do not hydrate every workspace or repeatedly page lists.
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const rows: Array<{ id: string; title: string; workDir: string | null; projectPath: string; modifiedAt: string }> = []
    let truncated = false
    if (remaining && this.getUsableIndexMode() === 'on') {
      const ids = [...remaining]
      for (let start = 0; start < ids.length; start += 100) {
        options.signal?.throwIfAborted()
        if (options.deadlineMs !== undefined && Date.now() > options.deadlineMs) { truncated = true; break }
        for (const row of this.getSessionSuggestionMetadata(ids.slice(start, start + 100))) {
          if (remaining.delete(row.id)) rows.push(row)
        }
      }
    }
    options.signal?.throwIfAborted()
    const files = truncated || remaining?.size === 0 ? [] : await this.discoverSessionFiles(undefined, scope)
    for (const file of files) {
      options.signal?.throwIfAborted()
      if (remaining && !remaining.has(file.sessionId)) continue
      // The picker shares this process with every other request. Stop walking
      // transcripts once its budget is spent and return the rows already read.
      if (options.deadlineMs !== undefined && Date.now() > options.deadlineMs) { truncated = true; break }
      try {
        const summary = await this.getCachedSessionListSummary(file.filePath, file.projectDir, await fs.stat(file.filePath), scope)
        rows.push({ id: file.sessionId, title: summary.title, workDir: summary.workDir, projectPath: file.projectDir, modifiedAt: summary.modifiedAt })
      } catch { /* Match sidebar behavior for unreadable transcripts. */ }
    }
    options.signal?.throwIfAborted()
    const needle = query.trim().toLowerCase()
    const rank = (row: typeof rows[number]) => {
      if (!needle) return 0
      const names = [row.title.toLowerCase(), row.id.toLowerCase()]
      return names.includes(needle) ? 3 : names.some(value => value.startsWith(needle)) ? 2 : names.some(value => value.includes(needle)) ? 1 : 0
    }
    const missingIds = options.allowedIds && new Set(options.allowedIds)
    if (missingIds) rows.sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt) || left.projectPath.localeCompare(right.projectPath))
    const matches = rows.filter(row => (!missingIds || missingIds.delete(row.id)) &&
      [row.title, row.id, row.workDir ?? '', row.projectPath].some(value => value.toLowerCase().includes(needle)))
    matches.sort((a, b) => rank(b) - rank(a) || Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt) || a.id.localeCompare(b.id) || a.projectPath.localeCompare(b.projectPath))
    return { sessions: matches.slice(offset, offset + limit), total: matches.length, ...(truncated && { truncated }), ...(missingIds && { missingIds }) }
  }

  /** List all sessions, optionally filtered by physical project path. */
  async listSessions(options?: SessionListOptions): Promise<{ sessions: SessionListItem[]; total: number }> {
    const scope = this.getConfigDir()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const archiveRevision = readSessionArchiveSnapshot(scope).revision
      const result = await this.listSessionsOnce(options)
      // A storage switch belongs to subsequent requests. Repeating this scan
      // after a switch would replace its original scope with another config's sessions.
      if (scope !== this.getConfigDir() || archiveRevision === readSessionArchiveSnapshot(scope).revision) return result
    }
    throw new ApiError(409, 'Session archives changed during loading; retry', 'SESSION_LIST_CHANGED')
  }

  private async listSessionsOnce(options?: SessionListOptions): Promise<{ sessions: SessionListItem[]; total: number }> {
    this.syncSharedMutationEpoch()
    const routingMutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    const hasInvalidPagination = [options?.limit, options?.offset]
      .some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    if (hasInvalidPagination) return this.listSessionsFromFiles(options)

    const indexMode = this.getUsableIndexMode()
    if (indexMode === null) {
      const degradedPlan = this.getDegradedListPlan()
      if (degradedPlan) {
        const degraded = await this.tryListSessionsFromDegradedIndex(options, degradedPlan)
        if (degraded) return degraded
      }
      return this.listSessionsFromFiles(options)
    }

    if (indexMode === 'shadow') {
      const fileResult = await this.listSessionsFromFiles(options)
      if (
        routingMutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch
      ) {
        return this.listSessionsFromFiles(options)
      }
      let status: LocalIndexStatus
      try {
        status = this.localIndexGateway.getPublicStatus()
      } catch {
        this.markIndexReadFailure()
        return fileResult
      }
      if (status.state !== 'ready') return fileResult
      const indexedResult = await this.tryListSessionsFromIndex(options, true)
      if (
        routingMutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch
      ) {
        return this.listSessionsFromFiles(options)
      }
      if (indexedResult) {
        this.recordShadowComparisonIfNeeded(
          this.compareSessionLists(fileResult, indexedResult),
        )
      }
      return fileResult
    }

    return await this.tryListSessionsFromIndex(options) ?? this.listSessionsFromFiles(options)
  }

  private readArchiveFilteredIndexPage(options: SessionListOptions, snapshot: SessionArchiveSnapshot): { sessions: IndexedSessionRow[]; total: number } {
    return this.localIndexGateway.listSessions({
      ...options,
      archive: {
        ids: [...snapshot.ids],
        ordinaryIds: Object.keys(snapshot.state.sessions).filter(id => !snapshot.state.sessions[id]!.archived),
        migrationComplete: snapshot.migrationComplete,
        archived: Boolean(options.archived),
      },
    })
  }

  isSessionArchived(sessionId: string, legacyArchived?: boolean | null): boolean {
    const snapshot = readSessionArchiveSnapshot(this.getConfigDir())
    let archived = resolveSessionArchive(snapshot, sessionId, legacyArchived)
    if (archived === null && legacyArchived === undefined && this.getUsableIndexMode() === 'on') {
      archived = resolveSessionArchive(snapshot, sessionId, this.localIndexGateway.getSession?.(sessionId)?.legacyArchived)
    }
    if (archived === null) throw ApiError.conflict('Session archive state is not yet classified')
    return archived
  }

  private hasArchiveSource(row: IndexedSessionRow): boolean {
    try {
      return lstatSync(row.transcriptPath, { throwIfNoEntry: false })?.isFile() === true
    } catch {
      // Transient I/O failures are not proof of deletion.
      return true
    }
  }

  listArchivedSessionIds(): string[] {
    const catalog = this.projectHistory.listArchivedSessionIds()
    if (catalog) return catalog
    const snapshot = readSessionArchiveSnapshot(this.getConfigDir())
    const ids = new Set<string>()
    // Direct callers can ask before the sidebar has loaded its catalog. A
    // crash between unlink and archive cleanup can leave orphaned decisions.
    if (snapshot.ids.size) {
      const root = this.getProjectsDir()
      if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        for (const project of readdirSync(root, { withFileTypes: true })) {
          if (!project.isDirectory()) continue
          for (const file of readdirSync(path.join(root, project.name), { withFileTypes: true })) {
            if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
            const id = path.basename(file.name, '.jsonl')
            if (snapshot.ids.has(id)) ids.add(id)
          }
          if (ids.size === snapshot.ids.size) break
        }
      }
    }
    if (!snapshot.migrationComplete && this.getUsableIndexMode() === 'on') {
      for (let offset = 0; ; offset += 500) {
        const page = this.readArchiveFilteredIndexPage({ archived: true, limit: 500, offset }, snapshot)
        for (const row of page.sessions) {
          if (!ids.has(row.id) && this.hasArchiveSource(row)) ids.add(row.id)
        }
        if (offset + page.sessions.length >= page.total || !page.sessions.length) break
      }
    }
    return [...ids]
  }

  private async resolveRequestedSessionArchive(sessionId: string, matches: SessionFileMatch[]): Promise<boolean> {
    const scope = this.getConfigDir()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = readSessionArchiveSnapshot(scope)
      const explicit = resolveSessionArchive(snapshot, sessionId)
      if (explicit !== null) return explicit
      const rows = await Promise.all(matches.map(async match => {
        try {
          const summary = await this.getCachedSessionListSummary(match.filePath, match.projectDir, await fs.stat(match.filePath), scope)
          return { id: sessionId, legacyArchived: summary.legacyArchived }
        } catch { return { id: sessionId, legacyArchived: null } }
      }))
      if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
      if (snapshot.revision !== readSessionArchiveSnapshot(scope).revision) continue
      const archived = classifySessionArchives(snapshot, rows).get(sessionId)
      if (archived == null) throw ApiError.conflict('Session archive state is not yet classified')
      return archived
    }
    throw ApiError.conflict('Session archives changed during loading; retry')
  }

  async setSessionArchived(sessionId: string, archived: boolean, assertIdle: () => void = () => {}): Promise<void> {
    const scope = this.getConfigDir()
    await withSessionArchiveLock(scope, async () => {
      readSessionArchiveSnapshot(scope)
      const found = await this.findSessionFile(sessionId)
      if (!found) throw ApiError.notFound(`Session not found: ${sessionId}`)
      if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
      // No asynchronous boundary between the final check and the atomic state
      // write. Cleanup cannot remove the file checked under the same lock.
      if (archived) assertIdle()
      writeSessionArchive(scope, sessionId, archived)
      this.invalidateSessionListCache()
    })
  }

  private async listSessionsFromFiles(options?: SessionListOptions): Promise<{ sessions: SessionListItem[]; total: number }> {
    this.syncSharedMutationEpoch()
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const cacheKey = this.sessionListCacheKey(options, scope)
    const cached = this.sessionListCache.get(cacheKey)
    if (cached) {
      this.touchSessionListCacheEntry(cacheKey, cached)
      return this.cloneSessionListResult(cached.result)
    }

    const cacheGeneration = this.sessionListCacheGeneration
    const sharedMutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    const requestKey = `${cacheGeneration}:${sharedMutationEpoch}:${cacheKey}`
    const inFlight = this.sessionListRequests.get(requestKey)
    if (inFlight) {
      return this.cloneSessionListResult(await inFlight)
    }

    const request = this.loadSessionList(
      options,
      cacheKey,
      cacheGeneration,
      sharedMutationEpoch,
      scope,
    )
    this.sessionListRequests.set(requestKey, request)
    try {
      return this.cloneSessionListResult(await request)
    } finally {
      if (this.sessionListRequests.get(requestKey) === request) {
        this.sessionListRequests.delete(requestKey)
      }
    }
  }

  private async tryListSessionsFromIndex(options?: SessionListOptions, requireReady = false): Promise<{ sessions: SessionListItem[]; total: number } | null> {
    const indexedMutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    const archiveSnapshot = readSessionArchiveSnapshot(this.getConfigDir())
    try {
      const indexedPage = this.readArchiveFilteredIndexPage({
        ...(options?.project
          ? {
              project: this.sanitizePath(
                normalizeDriveRootPathForPlatform(options.project),
              ),
            }
          : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.offset !== undefined ? { offset: options.offset } : {}),
        archived: options?.archived,
      }, archiveSnapshot)
      if (!this.indexStatusRemainsUsable()) {
        this.markIndexReadFailure()
        return null
      }

      const status = this.localIndexGateway.getPublicStatus()
      if (requireReady && status.state !== 'ready') return null
      if (indexedPage.sessions.length === 0) {
        // A usable index owns empty pages too (including an exhausted offset,
        // a zero limit or a project without matches). Scanning history cannot
        // fill those pages and makes a cold empty query parse every transcript.
        return { sessions: [], total: indexedPage.total }
      }

      const sessions: SessionListItem[] = []
      const pathExists = this.createCachedPathExists()
      const projectsRoot = await fs.realpath(this.getProjectsDir())
      for (const row of indexedPage.sessions) {
        try {
          await this.validateIndexedTranscriptPath(
            row.transcriptPath,
            row.projectPath,
            row.id,
            projectsRoot,
          )
          sessions.push(await this.hydrateIndexedSession(row, pathExists, Boolean(options?.archived)))
        } catch {
          // Drop a single stale/unreadable row instead of scanning every JSONL.
        }
      }
      if (
        indexedMutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch
      ) {
        return null
      }
      if (sessions.length === 0) {
        return status.state === 'building'
          ? { sessions: [], total: indexedPage.total }
          : null
      }
      return { sessions, total: indexedPage.total }
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  /**
   * The index page for a degraded snapshot: every index row except the
   * excluded transcripts, plus those transcripts summarized from disk, merged
   * in the index's own order before paginating.
   */
  private async tryListSessionsFromDegradedIndex(
    options: SessionListOptions | undefined,
    plan: DegradedListPlan,
  ): Promise<{ sessions: SessionListItem[]; total: number } | null> {
    const mutationEpoch = getSharedSessionMutationState(this.localIndexGateway).epoch
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const project = options?.project
      ? this.sanitizePath(normalizeDriveRootPathForPlatform(options.project))
      : undefined
    const archiveSnapshot = readSessionArchiveSnapshot(scope)
    // Before import, copies in other projects can change an ID's classification.
    const classificationProject = archiveSnapshot.migrationComplete ? project : undefined
    try {
      const rows: IndexedSessionRow[] = []
      const unknownIds = new Set<string>()
      for (let offset = 0; ; offset += 500) {
        const page = this.localIndexGateway.listSessions({ project: classificationProject, limit: 500, offset })
        if (!this.degradedListRemainsServable()) {
          this.markIndexReadFailure()
          return null
        }
        rows.push(...page.sessions.filter(row => !plan.excludedPaths.has(path.resolve(row.transcriptPath))))
        if (offset + page.sessions.length >= page.total) break
        if (page.sessions.length < 500) return null
      }
      const emptyIndexRevision = rows.length === 0 && classificationProject !== undefined &&
        this.localIndexGateway.hasCompletedSessionDiscovery?.()
        ? this.localIndexGateway.getSessionReadRevision?.()
        : null
      rows.push(...await this.readExcludedTranscriptRows(plan, scope, classificationProject, unknownIds))
      if (rows.length === 0) {
        // Trust an empty project only if the index and overlay stayed complete across the disk read.
        if (unknownIds.size > 0 || emptyIndexRevision == null ||
          mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch ||
          this.getDegradedListPlan()?.revision !== plan.revision ||
          this.localIndexGateway.getSessionReadRevision?.() !== emptyIndexRevision) return null
        return { sessions: [], total: 0 }
      }
      const archiveStates = classifySessionArchives(archiveSnapshot, rows.map(row =>
        unknownIds.has(row.id) ? { ...row, legacyArchived: null } : row))
      const visibleRows = rows.filter(row =>
        (project === undefined || row.projectPath === project) && archiveStates.get(row.id) === Boolean(options?.archived))
      // Rows from other projects cannot prove that this project is empty during startup discovery.
      if (visibleRows.length === 0 && project !== undefined && !this.localIndexGateway.hasCompletedSessionDiscovery?.()) return null
      visibleRows.sort(compareIndexedListRows)

      // Same defaults as the index and file lists.
      const offset = options?.offset ?? 0
      const limit = options?.limit ?? 50
      const sessions: SessionListItem[] = []
      const pathExists = this.createCachedPathExists()
      const projectsRoot = await fs.realpath(this.getProjectsDir())
      for (const row of visibleRows.slice(offset, offset + limit)) {
        try {
          await this.validateIndexedTranscriptPath(row.transcriptPath, row.projectPath, row.id, projectsRoot)
          sessions.push(await this.hydrateIndexedSession(row, pathExists, Boolean(options?.archived)))
        } catch {
          // Drop a single stale/unreadable row, like the healthy index list.
        }
      }
      if (mutationEpoch !== getSharedSessionMutationState(this.localIndexGateway).epoch) return null
      if (sessions.length === 0 && visibleRows.length > 0) return null
      return { sessions, total: visibleRows.length }
    } catch {
      this.markIndexReadFailure()
      return null
    }
  }

  private async hydrateIndexedSession(
    row: IndexedSessionRow,
    pathExists = (targetPath: string | null) => this.pathExists(targetPath),
    archived = this.isSessionArchived(row.id, row.legacyArchived),
  ): Promise<SessionListItem> {
    const workDir = row.workDir
    const projectRoot = await this.resolveProjectRootFromSessionMetadata({
      worktreeSession: row.worktreeSession,
      repository: row.repository,
      workDir,
      fallbackProjectDir: row.projectPath,
    })
    const { workDirExists, workspaceState } = await this.resolveWorkspaceAvailability({
      workDir,
      projectRoot,
      worktreeSession: row.worktreeSession,
      repository: row.repository,
      pathExists,
    })
    return {
      id: row.id,
      ...(archived ? { archived: true } : {}),
      title: row.title,
      createdAt: row.createdAt,
      modifiedAt: row.modifiedAt,
      messageCount: row.messageCount,
      projectPath: row.projectPath,
      projectRoot,
      workDir,
      workDirExists,
      workspaceState,
      agentProfile: row.agentProfile ?? 'standard',
      permissionMode: row.permissionMode,
      ...(row.runtimeProviderId !== undefined
        ? { runtimeProviderId: row.runtimeProviderId }
        : {}),
      ...(row.runtimePreserveProvider !== undefined && { runtimePreserveProvider: row.runtimePreserveProvider }),
      ...(row.runtimeModelId ? { runtimeModelId: row.runtimeModelId } : {}),
      ...(row.effortLevel ? { effortLevel: row.effortLevel } : {}),
      ...readRuntimeModes(row),
    }
  }

  private compareSessionLists(
    fileResult: { sessions: SessionListItem[]; total: number },
    indexedResult: { sessions: SessionListItem[]; total: number },
  ): SessionListShadowComparison {
    const fieldHashes: SessionListShadowComparison['fieldHashes'] = []
    const fields: Array<keyof SessionListItem> = [
      'id',
      'title',
      'createdAt',
      'modifiedAt',
      'messageCount',
      'projectPath',
      'projectRoot',
      'workDir',
      'workDirExists',
      'workspaceState',
      'agentProfile',
      'permissionMode',
      'runtimeProviderId',
      'runtimePreserveProvider',
      'runtimeModelId',
      'effortLevel',
      'openAIFastMode',
      'claudeFastMode',
      'ultracode',
    ]
    const hash = (value: unknown): string => createHash('sha256')
      .update(JSON.stringify(value) ?? 'undefined')
      .digest('hex')
    const rowCount = Math.max(fileResult.sessions.length, indexedResult.sessions.length)
    let differenceCount = fileResult.total === indexedResult.total ? 0 : 1
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      for (const field of fields) {
        const fileSession = fileResult.sessions[rowIndex]
        const indexedSession = indexedResult.sessions[rowIndex]
        const fileField = {
          present: fileSession !== undefined && Object.hasOwn(fileSession, field),
          value: fileSession?.[field],
        }
        const indexedField = {
          present: indexedSession !== undefined && Object.hasOwn(indexedSession, field),
          value: indexedSession?.[field],
        }
        if (JSON.stringify(fileField) === JSON.stringify(indexedField)) continue
        differenceCount += 1
        if (fieldHashes.length < 16) {
          fieldHashes.push({
            field: `session_${rowIndex}.${field}`,
            fileHash: hash(fileField),
            indexedHash: hash(indexedField),
          })
        }
      }
    }
    return {
      matched: differenceCount === 0,
      fileTotal: fileResult.total,
      indexedTotal: indexedResult.total,
      fileCount: fileResult.sessions.length,
      indexedCount: indexedResult.sessions.length,
      differenceCount,
      fieldHashes,
    }
  }

  private recordShadowComparisonIfNeeded(comparison: SessionListShadowComparison): void {
    const signature = createHash('sha256')
      .update(JSON.stringify(comparison))
      .digest('hex')
    if (signature === this.lastShadowComparisonSignature) return
    const now = this.now()
    if (now - this.lastShadowComparisonRecordedAt < this.shadowComparisonMinIntervalMs) return
    this.lastShadowComparisonSignature = signature
    this.lastShadowComparisonRecordedAt = now
    this.recordShadowComparison(comparison)
  }

  private async loadSessionList(
    options: SessionListOptions | undefined,
    cacheKey: string,
    cacheGeneration: number,
    sharedMutationEpoch: number,
    scope: string,
  ): Promise<{ sessions: SessionListItem[]; total: number }> {
    const listStartedAt = this.now()
    let indexMode = 'unknown'
    let indexState = 'unknown'
    try {
      indexMode = this.localIndexGateway.getMode()
      indexState = this.localIndexGateway.getPublicStatus().state
    } catch {
      // A failing index is exactly why a file fallback can happen.
    }
    const discoveryStartedAt = this.now()
    const archiveSnapshot = readSessionArchiveSnapshot(scope)
    const sessionFiles = await this.discoverSessionFiles(archiveSnapshot.migrationComplete ? options?.project : undefined, scope)
    const discoveryMs = this.now() - discoveryStartedAt
    if (!options?.project && this.activeSessionListCacheScope === scope) {
      const discoveredPaths = new Set(sessionFiles.map(file => file.filePath))
      for (const filePath of this.sessionListSummaryCache.keys()) {
        if (!discoveredPaths.has(filePath)) this.sessionListSummaryCache.delete(filePath)
      }
    }
    const statStartedAt = this.now()
    const filesWithStats = (await Promise.all(sessionFiles.map(async (sessionFile) => {
      try {
        return {
          ...sessionFile,
          stat: await fs.stat(sessionFile.filePath),
        }
      } catch {
        return null
      }
    }))).filter((item): item is NonNullable<typeof item> => item !== null)
    const statMs = this.now() - statStartedAt

    const summaryStartedAt = this.now()
    const summarizedFiles: Array<{
      filePath: string
      projectDir: string
      sessionId: string
      stat: Stats
      summary: SessionListSummary
    }> = []
    let nextFile = 0
    const workerPaths = new Set<string>()
    const summarize = async () => {
      while (nextFile < filesWithStats.length) {
        const item = filesWithStats[nextFile++]
        try {
          const summary = await this.getCachedSessionListSummary(item.filePath, item.projectDir, item.stat, scope)
          if (!summary.isTeamWorker) summarizedFiles.push({ ...item, summary })
          else workerPaths.add(item.filePath)
        } catch {
          // Skip unreadable files
        }
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(SESSION_LIST_SUMMARY_CONCURRENCY, filesWithStats.length) },
      summarize,
    ))
    const summaryMs = this.now() - summaryStartedAt

    summarizedFiles.sort((a, b) => {
      const modifiedAtDifference =
        Date.parse(b.summary.modifiedAt) - Date.parse(a.summary.modifiedAt)
      if (modifiedAtDifference !== 0) return modifiedAtDifference
      const sessionIdDifference = a.sessionId.localeCompare(b.sessionId)
      return sessionIdDifference || a.filePath.localeCompare(b.filePath)
    })

    const legacyByPath = new Map(summarizedFiles.map(file => [file.filePath, file.summary.legacyArchived]))
    const archiveStates = classifySessionArchives(archiveSnapshot, sessionFiles.filter(file => !workerPaths.has(file.filePath)).map(file => ({
      id: file.sessionId, legacyArchived: legacyByPath.get(file.filePath),
    })))
    const project = options?.project ? this.sanitizePath(normalizeDriveRootPathForPlatform(options.project)) : undefined
    const visibleFiles = summarizedFiles.filter(file =>
      (project === undefined || file.projectDir === project) && archiveStates.get(file.sessionId) === Boolean(options?.archived))
    const total = visibleFiles.length
    const offset = options?.offset ?? 0
    const limit = options?.limit ?? 50
    const paginatedFiles = visibleFiles.slice(offset, offset + limit)

    // Build session list items with metadata from file stats & a streaming
    // transcript summary. Keep this sequential so large JSONL files are not
    // loaded into memory concurrently by the sidebar's frequent refresh.
    const items: SessionListItem[] = []
    const pathExists = this.createCachedPathExists()
    for (const { projectDir, sessionId, summary } of paginatedFiles) {
      try {
        const workDir = summary.workDir
        const projectRoot = await this.resolveProjectRootFromSessionMetadata({
          worktreeSession: summary.worktreeSession,
          repository: summary.repository,
          workDir,
          fallbackProjectDir: projectDir,
        })
        const { workDirExists, workspaceState } = await this.resolveWorkspaceAvailability({
          workDir,
          projectRoot,
          worktreeSession: summary.worktreeSession,
          repository: summary.repository,
          pathExists,
        })

        items.push({
          id: sessionId,
          ...(archiveStates.get(sessionId) ? { archived: true } : {}),
          title: summary.title,
          createdAt: summary.createdAt,
          modifiedAt: summary.modifiedAt,
          messageCount: summary.messageCount,
          projectPath: projectDir,
          projectRoot,
          workDir,
          workDirExists,
          workspaceState,
          agentProfile: summary.agentProfile ?? 'standard',
          permissionMode: summary.permissionMode,
          ...(summary.runtimeProviderId !== undefined
            ? { runtimeProviderId: summary.runtimeProviderId }
            : {}),
          ...(summary.runtimePreserveProvider !== undefined && { runtimePreserveProvider: summary.runtimePreserveProvider }),
          ...(summary.runtimeModelId ? { runtimeModelId: summary.runtimeModelId } : {}),
          ...(summary.effortLevel ? { effortLevel: summary.effortLevel } : {}),
          ...readRuntimeModes(summary),
        })
      } catch {
        // Skip unreadable files
      }
    }

    const result = { sessions: items, total }
    if (
      cacheGeneration === this.sessionListCacheGeneration &&
      sharedMutationEpoch === getSharedSessionMutationState(this.localIndexGateway).epoch &&
      this.activeSessionListCacheScope === scope
    ) {
      this.sessionListCache.set(cacheKey, {
        expiresAt: this.now() + this.sessionListCacheTtlMs,
        result: this.cloneSessionListResult(result),
      })
      this.enforceSessionListCacheCapacity()
    }
    const totalMs = this.now() - listStartedAt
    // The sidebar refreshes on every focus; a slow machine would otherwise
    // write a diagnostic event on every poll. Keep only aggregate evidence
    // (never session paths/ids) and rate-limit it so the log stays useful.
    if (totalMs >= SESSION_LIST_FALLBACK_SLOW_MS
      && this.now() > this.lastSessionListFallbackSlowAt + SESSION_LIST_FALLBACK_SLOW_COOLDOWN_MS) {
      this.lastSessionListFallbackSlowAt = this.now()
      void diagnosticsService.recordEvent({
        type: 'session_list_fallback_slow',
        severity: 'warn',
        summary: 'Session list fell back to a slow file scan',
        details: {
          indexMode,
          indexState,
          discoveryMs,
          statMs,
          summaryMs,
          totalMs,
          discovered: sessionFiles.length,
          included: total,
          includedRatio: sessionFiles.length === 0
            ? 0
            : total / sessionFiles.length,
        },
      })
    }
    return result
  }

  /** Resolve one session's list metadata without materializing its messages. */
  async getSessionSummary(sessionId: string): Promise<SessionListItem | null> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      return side && !side.closed ? sideChatSummary(side) : null
    }
    this.syncSharedMutationEpoch()
    const scope = this.getConfigDir()
    this.prepareSessionListCaches(scope)
    const matches = await this.findSessionFiles(sessionId)
    const found = matches[0]
    if (!found) return null
    const archived = await this.resolveRequestedSessionArchive(sessionId, matches)

    try {
      const { filePath, projectDir } = found
      const stat = await fs.stat(filePath)
      const summary = await this.getCachedSessionListSummary(filePath, projectDir, stat, scope)
      return await this.hydrateIndexedSession({
        ...summary,
        id: sessionId,
        projectPath: projectDir,
        transcriptPath: filePath,
      }, undefined, archived)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /**
   * Get full session detail including all messages.
   */
  async getSession(
    sessionId: string,
    options?: SessionMessagesOptions,
  ): Promise<SessionDetail | null> {
    const matches = await this.findSessionFiles(sessionId)
    const found = matches[0]
    if (!found) return null
    const archived = await this.resolveRequestedSessionArchive(sessionId, matches)

    const { filePath, projectDir } = found
    const stat = await fs.stat(filePath)
    const entries = await this.readJsonlFile(filePath)

    const rootMessages = this.entriesToMessages(entries, sessionId)
    const messages = options?.includeSubagents === false
      ? rootMessages
      : (await this.appendSubagentToolMessages(projectDir, sessionId, rootMessages)).messages
    const title = this.extractTitle(entries)
    const workDir = this.resolveWorkDirFromEntries(entries, projectDir)
    const agentProfile = entries.filter(e => e.type === 'session-meta' && (e.agentProfile === 'standard' || e.agentProfile === 'lean')).at(-1)?.agentProfile ?? 'standard'
    const permissionMode = this.resolvePermissionModeFromEntries(entries)
    const projectRoot = await this.resolveProjectRootFromEntries(entries, workDir, projectDir)
    const worktreeSession = this.resolveWorktreeSessionFromEntries(entries)
    const repository = this.resolveRepositoryFromEntries(entries)
    const { workDirExists, workspaceState } = await this.resolveWorkspaceAvailability({
      workDir,
      projectRoot,
      worktreeSession,
      repository,
    })

    let createdAt = stat.birthtime.toISOString()
    for (const e of entries) {
      if (e.timestamp) {
        createdAt = e.timestamp
        break
      }
    }

    return {
      id: sessionId,
      title,
      ...(archived ? { archived: true } : {}),
      createdAt,
      modifiedAt: this.resolveTranscriptModifiedAtFromEntries(entries) ?? stat.mtime.toISOString(),
      messageCount: messages.length,
      projectPath: projectDir,
      projectRoot,
      workDir,
      workDirExists,
      workspaceState,
      agentProfile,
      permissionMode,
      messages,
    }
  }

  /**
   * Read HTTP history and notifications together without merging child payloads.
   */
  async getSessionHistoryRecovery(sessionId: string, options: { signal?: AbortSignal } = {}): Promise<SessionHistoryRecovery> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side || side.closed) throw ApiError.notFound('Side chat expired')
      return { sourceVersion: 'ephemeral', status: 'ready', messages: [], taskNotifications: [], tokenUsage: null, omittedRecords: 0 }
    }
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      const key = this.memorySessionKey(sessionId)
      if (this.memoryLaunchInfo.has(key) || this.knownSessions.has(key)) {
        return { sourceVersion: 'memory', status: 'ready', messages: [], taskNotifications: [], tokenUsage: null, omittedRecords: 0 }
      }
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
    const stat = await fs.stat(found.filePath, { bigint: true })
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    const cacheKey = this.memorySessionKey(sessionId)
    const cached = this.historyRecoveryCache.get(cacheKey)
    if (cached?.sourceVersion === version) {
      this.historyRecoveryCache.delete(cacheKey)
      this.historyRecoveryCache.set(cacheKey, cached)
      return cached
    }
    const goalContext = { skipOutput: false }
    const recovery = await recoverBoundedSessionHistory({
      filePath: found.filePath,
      signal: options.signal,
      toMessage: (entry, owner) => {
        const raw = entry as RawEntry
        const goal = this.goalLocalCommandEntryToMessage(raw, goalContext)
        if (goal) return goal
        if (!this.isVisibleTranscriptMessageEntry(raw)) return null
        return this.entryToMessage(raw, owner)
      },
      notifications: entry => this.taskNotificationsFromEntries([entry as RawEntry]),
    })
    this.historyRecoveryCache.delete(cacheKey)
    this.historyRecoveryCache.set(cacheKey, recovery)
    while (this.historyRecoveryCache.size > 2) this.historyRecoveryCache.delete(this.historyRecoveryCache.keys().next().value!)
    return recovery
  }

  private async projectHistoryPageEntries(filePath: string, result: Awaited<ReturnType<typeof readBoundedHistoryPage>>, signal?: AbortSignal, includeUnownedSidechains = false) {
    const context = await readHistoryContexts({
      filePath,
      sourceVersion: result.page.sourceVersion,
      offsets: result.entries.map(item => item.byteStart),
      signal,
      includeUnownedSidechains,
      agentToolId: raw => this.extractAgentToolUseId(raw as RawEntry),
      observeLocalCommand: (raw, command) => this.matchesGoalLocalCommand(raw as RawEntry, command),
    })
    const visibleEntries = result.entries.flatMap(item => {
      const state = context.contexts.get(item.byteStart)!
      if (state.hidden && !this.matchesGoalLocalCommand(item.entry as RawEntry)) return []
      return [{ ...item.entry, ...(state.owner ? { parent_tool_use_id: state.owner } : {}) } as RawEntry]
    })
    const first = result.entries[0]
    const skipGoalOutput = first && context.contexts.get(first.byteStart)?.skipGoalOutput
    return { entries: visibleEntries, contextScanBytes: context.scannedBytes, skipGoalOutput }
  }

  async getSessionHistoryPage(sessionId: string, options: {
    cursor?: string; limit?: number; signal?: AbortSignal; full?: boolean; projectContext?: boolean
    budget?: HistoryPageBudget
    /** Replace tool-result image bytes with references and page by the projected size. */
    mediaRefs?: boolean
  } = {}): Promise<{
    messages: MessageEntry[]
    taskNotifications: SessionTaskNotification[]
    page: HistoryPageInfo
  }> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side || side.closed) throw ApiError.notFound('Side chat expired')
      return { messages: [], taskNotifications: [], page: { nextCursor: null, hasMore: false, historyComplete: true, sourceVersion: 'ephemeral', scannedBytes: 0, omittedOversizedEntries: 0 } }
    }
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      const key = this.memorySessionKey(sessionId)
      if (this.memoryLaunchInfo.has(key) || this.knownSessions.has(key)) {
        return { messages: [], taskNotifications: [], page: { nextCursor: null, hasMore: false, historyComplete: true, sourceVersion: 'memory', scannedBytes: 0, omittedOversizedEntries: 0 } }
      }
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }
    const mediaRefs = options.mediaRefs === true && !options.full
    const result = await readBoundedHistoryPage(found.filePath, {
      ...options, projectFileResults: true, measure: mediaRefs ? measureEntryWithMediaRefs : undefined,
    })
    // A referenced-session read only needs the records on this page. Building
    // the ownership index scans the transcript from the start, which is what
    // stalls the shared server while a model pages backward.
    const projection = options.projectContext === false
      ? { entries: result.entries.map(item => item.entry as RawEntry), contextScanBytes: 0, skipGoalOutput: false }
      : await this.projectHistoryPageEntries(found.filePath, result, options.signal)
    const entries = result.entries.map(item => item.entry as RawEntry)
    const messages = this.entriesToMessages(projection.entries, options.projectContext === false ? undefined : sessionId, projection.skipGoalOutput)
    const response = {
      messages: mediaRefs ? messages.map(message => projectMessageMedia(message, sessionId)) : messages,
      taskNotifications: this.taskNotificationsFromEntries(entries),
      page: { ...result.page, contextScanBytes: projection.contextScanBytes },
    }
    // The full-history path is already bounded by the reader's own byte budget,
    // so only the single-record page path needs the "one oversized record"
    // envelope check.
    if (!options.full && Buffer.byteLength(JSON.stringify(response)) > 2 * HISTORY_SEMANTIC_RECORD_BYTES + HISTORY_PAGE_BYTES) {
      throw new ApiError(413, 'History page exceeded its response budget', 'HISTORY_PAGE_TOO_LARGE')
    }
    return response
  }

  async getSessionHistory(sessionId: string): Promise<{
    messages: MessageEntry[]
    taskNotifications: SessionTaskNotification[]
  }> {
    const key = this.memorySessionKey(sessionId)
    const existing = this.sessionHistoryRequests.get(key)
    if (existing) return existing
    const request = (async () => {
      const found = await this.findSessionFile(sessionId)
      if (!found) {
        if (this.memoryLaunchInfo.has(key) || this.knownSessions.has(key)) {
          return { messages: [], taskNotifications: [] }
        }
        throw ApiError.notFound(`Session not found: ${sessionId}`)
      }
      const entries = await this.readJsonlFile(found.filePath)
      return {
        messages: this.entriesToMessages(entries, sessionId),
        taskNotifications: this.taskNotificationsFromEntries(entries),
      }
    })()
    this.sessionHistoryRequests.set(key, request)
    try {
      return await request
    } finally {
      // Coalesce overlapping requests only; retaining histories as a cache
      // would pin hundreds of MB per session after callers close their views.
      this.sessionHistoryRequests.delete(key)
    }
  }

  async getSessionMessages(
    sessionId: string,
    options?: SessionMessagesOptions,
  ): Promise<MessageEntry[]> {
    return (await this.getSessionMessagesWithEvidence(sessionId, options)).messages
  }

  async getSessionMessagesWithEvidence(
    sessionId: string,
    options?: SessionMessagesOptions,
  ): Promise<SessionMessagesWithEvidence> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side || side.closed) throw ApiError.notFound('Side chat expired')
      // Temporary history lives in the child process, not in a transcript.
      // Missing durable evidence must disable rewind rather than report a lost session.
      return { messages: [], transcriptEvidenceComplete: false }
    }
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      // Retention-zero sessions intentionally have no transcript. The desktop
      // still asks for turn checkpoints after each live reply; lack of saved
      // evidence is not a missing session, nor proof of an empty history.
      if (this.memoryLaunchInfo.has(this.memorySessionKey(sessionId)) ||
        this.knownSessions.has(this.memorySessionKey(sessionId))) {
        return { messages: [], transcriptEvidenceComplete: false }
      }
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }

    const omission = options?.omitToolOutputs
    const rootTranscript = await this.readJsonlFileWithDiagnostics(found.filePath, { omission })
    const rootMessages = this.entriesToMessages(rootTranscript.entries, sessionId)
    const rootEvidenceComplete = rootTranscript.exists && rootTranscript.parseComplete
    const subagentResult = options?.includeSubagents === false
      ? { messages: rootMessages, subagentEvidenceComplete: true }
      : await this.appendSubagentToolMessages(found.projectDir, sessionId, rootMessages, omission)
    if (omission) {
      // Link candidates have served their purpose, including any from ordinary tools.
      for (const message of subagentResult.messages) {
        if (message.type !== 'tool_result' || !Array.isArray(message.content)) continue
        for (const block of message.content) {
          if (block?.type === 'tool_result' && block.content) block.content = ''
        }
      }
    }
    return {
      messages: subagentResult.messages,
      transcriptEvidenceComplete: rootEvidenceComplete &&
        subagentResult.subagentEvidenceComplete,
    }
  }

  async getSubagentTranscriptMessages(
    sessionId: string,
    agentId: string,
  ): Promise<MessageEntry[]> {
    return (await this.getSubagentTranscript(sessionId, agentId)).messages
  }

  /** Read only the addressed Agent call and result. Ordinary transcript bodies
   * are parsed one bounded record at a time and never retained by card lookup. */
  async getSubagentRunLookup(sessionId: string, toolRef: string, agentId?: string): Promise<SubagentTranscript> {
    const found = await this.findSessionFile(sessionId)
    if (!found) throw ApiError.notFound(`Session not found: ${sessionId}`)
    const filePath = agentId ? this.subagentTranscriptPath(found.projectDir, sessionId, agentId) : found.filePath
    const leaf = toolRef.slice(toolRef.lastIndexOf('/') + 1)
    const ids = new Set([toolRef, leaf])
    const stat = await fs.stat(filePath, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!stat) return { messages: [], taskNotifications: [], historyComplete: true }
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    const key = JSON.stringify([filePath, toolRef])
    const cached = this.subagentLookupCache.get(key)
    if (cached?.version === version) return cached.transcript
    return withHistoryReadBudget(undefined, async () => {
      const entries: RawEntry[] = []
      const taskNotifications = new Map<string, SessionTaskNotification>()
      let bytes = 0
      let incomplete = false
      const scan = await streamBoundedHistory(filePath, raw => {
        const entry = raw as RawEntry
        const message = raw.message as { role?: string; content?: unknown } | undefined
        const content = Array.isArray(message?.content) ? message.content.filter((block: any) =>
          block?.type === 'tool_use' ? ids.has(block.id) : block?.type === 'tool_result' && ids.has(block.tool_use_id)) : []
        const notices = this.taskNotificationsFromEntries([entry]).filter(notice => ids.has(notice.toolUseId))
        const selected = content.length
          ? displayPreview({ ...entry, message: { ...message, content } }) : undefined
        if (selected?.bodyTruncated) incomplete = true
        const selectedBytes = (selected ? Buffer.byteLength(JSON.stringify(selected)) : 0) +
          (notices.length ? Buffer.byteLength(JSON.stringify(notices)) : 0)
        if (bytes + selectedBytes > 2 * 1024 * 1024 || entries.length + taskNotifications.size + (selected ? 1 : 0) + notices.length > 2048) {
          incomplete = true
          return
        }
        bytes += selectedBytes
        if (selected) entries.push(selected as RawEntry)
        // A terminal event can appear as the desktop's persisted notification
        // and again when the CLI queues/drains it. Match full-history replay's
        // owner/tool identity so these copies do not look like competing runs.
        for (const notice of notices) {
          taskNotifications.set(sessionTaskNotificationIdentity(notice), notice)
        }
      }, undefined, { maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES })
      // A skipped record may be unrelated to this Agent. Preserve the evidence
      // we did read without claiming that absence proves a missing run.
      const transcript = { messages: this.entriesToMessages(entries), taskNotifications: [...taskNotifications.values()], historyComplete: !incomplete && scan.omittedRecords === 0 }
      this.subagentLookupCache.delete(key)
      this.subagentLookupCache.set(key, { version, transcript })
      while (this.subagentLookupCache.size > 4) this.subagentLookupCache.delete(this.subagentLookupCache.keys().next().value!)
      return transcript
    }, 'metadata')
  }

  async getSubagentTranscript(
    sessionId: string,
    agentId: string,
    options: { bounded?: boolean; toolUseId?: string } = {},
  ): Promise<SubagentTranscript> {
    if (options.toolUseId) return this.getSubagentRunLookup(sessionId, options.toolUseId, agentId)
    const found = await this.findSessionFile(sessionId)
    if (!found) throw ApiError.notFound(`Session not found: ${sessionId}`)
    const filePath = this.subagentTranscriptPath(found.projectDir, sessionId, agentId)
    if (options.bounded) {
      try {
        // A byte-bounded small transcript can preserve the full Activity view,
        // including more than 1000 tiny records. Large files use the tail page.
        if ((await fs.stat(filePath)).size <= 1536 * 1024) {
          return await withHistoryReadBudget(undefined, async () => {
            const entries: RawEntry[] = []
            let retainedBytes = 0
            const scan = await streamBoundedHistory(filePath, entry => {
              retainedBytes += Buffer.byteLength(JSON.stringify(entry))
              if (retainedBytes > 2 * 1024 * 1024) throw new ApiError(413, 'Agent transcript changed beyond its viewing budget', 'SUBAGENT_RECORD_LIMIT')
              if (entries.length >= 10_000) throw new ApiError(413, 'Agent transcript exceeds its record budget', 'SUBAGENT_RECORD_LIMIT')
              entries.push(entry as RawEntry)
            }, undefined, { maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES })
            return { messages: this.entriesToMessages(entries), taskNotifications: this.taskNotificationsFromEntries(entries), historyComplete: scan.omittedRecords === 0 }
          })
        }
        const result = await readBoundedHistoryPage(filePath)
        const projection = await this.projectHistoryPageEntries(filePath, result, undefined, true)
        const entries = result.entries.map(item => item.entry as RawEntry)
        return {
          messages: this.entriesToMessages(projection.entries, undefined, projection.skipGoalOutput),
          taskNotifications: this.taskNotificationsFromEntries(entries),
          historyComplete: result.page.historyComplete,
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], taskNotifications: [], historyComplete: true }
        throw error
      }
    }
    const entries = await this.readJsonlFile(filePath)
    return { messages: this.entriesToMessages(entries), taskNotifications: this.taskNotificationsFromEntries(entries) }
  }

  /**
   * Resolve which subagent transcript belongs to an Agent tool call.
   *
   * The sidecar metadata is written before the agent's query loop starts, so
   * this resolves while the run is still in flight. The parent transcript's
   * `tool_result` — the other way to recover an agent id — only lands once the
   * agent has finished, which left live runs pointing at no transcript at all.
   * `expectedOwnerAgentId` is the physical parent transcript id; null denotes
   * a root-owned tool call.
   */
  private async readSubagentMetadata(filePath: string): Promise<Record<string, unknown>> {
    const handle = await fs.open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(64 * 1024 + 1)
      let length = 0
      while (length < buffer.length) {
        const read = await handle.read(buffer, length, buffer.length - length, length)
        if (!read.bytesRead) break
        length += read.bytesRead
      }
      if (length > 64 * 1024) throw new ApiError(413, 'Agent metadata exceeds its viewing budget', 'SUBAGENT_METADATA_LIMIT')
      return JSON.parse(buffer.subarray(0, length).toString('utf8')) as Record<string, unknown>
    } finally { await handle.close() }
  }

  /**
   * A subagent's launch metadata sidecar. What it carries only describes the
   * run, so an absent, unreadable or oversized sidecar reads as none rather
   * than failing the run view.
   */
  async getSubagentMetadata(sessionId: string, agentId: string): Promise<Record<string, unknown> | null> {
    const found = await this.findSessionFile(sessionId)
    if (!found) return null
    const transcriptPath = this.subagentTranscriptPath(found.projectDir, sessionId, agentId)
    try {
      return await this.readSubagentMetadata(transcriptPath.replace(/\.jsonl$/, '.meta.json'))
    } catch {
      return null
    }
  }

  async findSubagentAgentIdByToolUseId(
    sessionId: string,
    toolUseId: string,
    expectedOwnerAgentId: string | null,
  ): Promise<string | null> {
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }

    const subagentsDir = path.join(
      this.getProjectsDir(),
      found.projectDir,
      sessionId,
      'subagents',
    )
    const files = await fs.readdir(subagentsDir).catch(() => [])
    if (files.length > 4096) throw new ApiError(413, 'Agent directory exceeds its viewing budget', 'SUBAGENT_METADATA_LIMIT')
    const candidates: Array<{ agentId: string; ownerAgentId?: string }> = []
    let metadataComplete = true

    for (const metadataFile of files.filter((file) => file.endsWith('.meta.json'))) {
      try {
        const metadata = await this.readSubagentMetadata(path.join(subagentsDir, metadataFile))
        if (metadata.toolUseId !== toolUseId) continue
        const ownerAgentId = typeof metadata.ownerAgentId === 'string' && metadata.ownerAgentId
          ? metadata.ownerAgentId
          : undefined
        candidates.push({
          agentId: metadataFile.replace(/^agent-/, '').replace(/\.meta\.json$/, ''),
          ...(ownerAgentId ? { ownerAgentId } : {}),
        })
      } catch (error) {
        if (error instanceof ApiError) throw error
        // A half-written sidecar must not hide the other candidates.
        metadataComplete = false
      }
    }

    const exact = candidates.filter(candidate => expectedOwnerAgentId === null
      ? candidate.ownerAgentId === undefined
      : candidate.ownerAgentId === expectedOwnerAgentId)
    if (exact.length === 1) return exact[0]!.agentId
    if (exact.length > 1) return null

    // Metadata written before ownerAgentId existed can still resolve a nested
    // call, but only when the raw leaf identifies one sidecar in the complete
    // session. Picking the first of several legacy candidates recreates the
    // cross-parent collision this owner join is meant to prevent.
    if (
      expectedOwnerAgentId !== null &&
      metadataComplete &&
      candidates.length === 1 &&
      candidates[0]!.ownerAgentId === undefined
    ) {
      return candidates[0]!.agentId
    }

    return null
  }

  async getSubagentTranscriptFragmentsByAgentType(
    sessionId: string,
    agentType: string,
    options: { bounded?: boolean; toolUseId?: string } = {},
  ): Promise<SubagentTranscriptFragment[]> {
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }

    const subagentsDir = path.join(
      this.getProjectsDir(),
      found.projectDir,
      sessionId,
      'subagents',
    )
    const files = await fs.readdir(subagentsDir).catch(() => [])
    if (files.length > 4096) throw new ApiError(413, 'Agent directory exceeds its viewing budget', 'SUBAGENT_METADATA_LIMIT')
    const fragments: SubagentTranscriptFragment[] = []

    for (const metadataFile of files.filter((file) => file.endsWith('.meta.json'))) {
      try {
        const metadata = await this.readSubagentMetadata(path.join(subagentsDir, metadataFile))
        if (metadata.agentType !== agentType) continue

        const transcriptFile = metadataFile.replace(/\.meta\.json$/, '.jsonl')
        const transcriptPath = path.join(subagentsDir, transcriptFile)
        const [transcript, stat] = await Promise.all([
          this.getSubagentTranscript(sessionId, transcriptFile.replace(/^agent-/, '').replace(/\.jsonl$/, ''), options),
          fs.stat(transcriptPath),
        ])
        fragments.push({
          agentId: transcriptFile.replace(/^agent-/, '').replace(/\.jsonl$/, ''),
          ...transcript,
          modifiedAt: stat.mtimeMs,
        })
        if (options.bounded && (fragments.length > 16 || Buffer.byteLength(JSON.stringify(fragments)) > 4 * 1024 * 1024)) throw new ApiError(413, 'Agent fragments exceed their viewing budget', 'SUBAGENT_FRAGMENTS_LIMIT')
      } catch (error) {
        if (error instanceof ApiError) throw error
        // A partially persisted fragment must not hide the other resumable runs.
      }
    }

    return fragments.sort((left, right) => (
      left.modifiedAt - right.modifiedAt || left.agentId.localeCompare(right.agentId)
    ))
  }

  async getSessionMessagesSignature(sessionId: string): Promise<string | null> {
    const found = await this.findSessionFile(sessionId)
    if (!found) return null

    // This is an invalidation token, not a digest of message content. Trace
    // polling must not parse hundreds of MB merely to decide whether to reload.
    // Include every child transcript so in-flight agents (before their result
    // links are persisted) also invalidate; metadata writes may also invalidate.
    const hash = createHash('sha256')
    const addFile = async (filePath: string): Promise<void> => {
      try {
        const stat = await fs.stat(filePath, { bigint: true })
        hash.update(JSON.stringify([
          filePath, String(stat.dev), String(stat.ino), String(stat.size),
          String(stat.mtimeNs), String(stat.ctimeNs),
        ]))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hash.update(JSON.stringify([filePath, 'missing']))
      }
    }
    await addFile(found.filePath)
    const subagentsDir = path.join(path.dirname(found.filePath), sessionId, 'subagents')
    let children: string[]
    try {
      children = await fs.readdir(subagentsDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      children = []
    }
    // Sequential stats bound concurrent I/O even for sessions with many agents.
    for (const name of children.filter(name => /^agent-.*\.jsonl$/.test(name)).sort()) {
      await addFile(path.join(subagentsDir, name))
    }
    return hash.digest('hex')
  }

  /**
   * Create a new session file for the given working directory.
   */
  async createSession(
    workDir?: string,
    repositoryOptions?: CreateSessionRepositoryOptions,
    permissionMode?: string,
    agentProfile: 'standard' | 'lean' = 'standard',
    expertise?: ExpertiseSelection,
    request?: SessionCreationRequest,
  ): Promise<{ sessionId: string; workDir: string; agentProfile: 'standard' | 'lean' }> {
    const selection = parseExpertiseSelection(expertise)
    if (expertise !== undefined && (!selection || agentProfile !== 'standard')) {
      throw ApiError.badRequest('A valid expertise selection requires a standard session')
    }
    if (agentProfile === 'lean' && permissionMode === 'plan') throw new Error('Plan mode is unavailable in lean sessions. Choose another permission mode.')
    // Capture the launch choices before queuing. The authorization callbacks remain live.
    const repository = repositoryOptions && { ...repositoryOptions }
    const mobileInstanceId = request?.mobileInstanceId
    const scope = this.getConfigDir()
    const assertCurrent = () => {
      request?.assertCurrent()
      if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    }
    const create = async (creation?: CreationReceipt) => {
      const directory = mobileInstanceId ? await resolveMobileProject(workDir, { create: true }) : workDir
      return this.createPlaceholder(directory, repository, permissionMode, agentProfile, selection, assertCurrent, creation)
    }
    if (!request || (request.requestId === undefined && !request.recoverOnly)) {
      assertCurrent()
      const result = await create()
      assertCurrent()
      return result
    }
    const id = sessionCreationRequestId.safeParse(request.requestId)
    if (!id.success) throw ApiError.badRequest('requestId must be a UUID v4')
    const { recoverOnly, lanAuthorization } = request

    // A request ID names only a lock, never a session or filesystem path.
    const lock = `create:${id.data.toLowerCase()}`
    const key = createHash('sha256').update(this.memorySessionKey(lock)).digest('base64url')
    const fingerprint = createHash('sha256').update(JSON.stringify([
      mobileInstanceId, request.remoteDeviceId, !!request.remoteBrowser, workDir,
      repository?.branch, repository?.worktree ?? false, permissionMode, agentProfile, selection,
    ])).digest('hex')
    const result = await this.withMetadataMutation(lock, async () => {
      assertCurrent()
      const sessionId = SessionService.creationRequests.get(key)
      if (sessionId === null) throw ApiError.conflict('Session is no longer an unused placeholder')
      if (sessionId === undefined) {
        // Recovery must not recreate a project or session when the writer has restarted.
        if (recoverOnly) throw ApiError.conflict('Session creation could not be confirmed')
        return create({ key, fingerprint, lanAuthorization })
      }

      const receipt = this.knownSessions.get(this.memorySessionKey(sessionId))
      const creation = receipt?.creation
      if (!receipt || creation?.key !== key) throw ApiError.conflict('Session is no longer an unused placeholder')
      if (creation.fingerprint !== fingerprint || creation.lanAuthorization !== lanAuthorization) {
        throw ApiError.conflict('requestId was reused for a different session launch')
      }
      // Recheck the original directory without replanning the repository.
      const currentDirectory = mobileInstanceId
        ? await resolveMobileProject(workDir).catch(() => null)
        : await resolveSessionWorkspaceLaunch(workDir || os.homedir(), undefined, sessionId)
          .then(workspace => workspace.workDir, () => null)
      if (currentDirectory !== receipt.source.workDir) throw ApiError.conflict('Session project could not be verified')
      await this.withUnusedPlaceholder(sessionId, () => {
        assertCurrent()
        // The selector may have changed while the directory was being resolved.
        if (receipt.creation !== creation) throw ApiError.conflict('Session creation is no longer recoverable')
        assertCreationProject(currentDirectory, creation.project)
        request.assertUnused(sessionId)
      })
      return { sessionId, workDir: currentDirectory, agentProfile }
    })
    // A disconnect during write must not release the already committed key.
    assertCurrent()
    return result
  }

  private async createPlaceholder(
    workDir: string | undefined,
    repositoryOptions: CreateSessionRepositoryOptions | undefined,
    permissionMode: string | undefined,
    agentProfile: 'standard' | 'lean',
    selection: ExpertiseSelection | undefined,
    assertCurrent: () => void,
    creation?: CreationReceipt,
  ) {
    // Default to user home directory when no workDir specified
    const persist = this.shouldPersistSession()
    const resolvedWorkDir = workDir || os.homedir()
    const sessionId = crypto.randomUUID()

    // Resolve to absolute path. NOTE: path.resolve() uses process.cwd() to
    // expand relative paths — in bundled sidecar mode the server's cwd is
    // typically '/'. Callers (IM adapters) already send absolute realPath,
    // but we log here so cwd regressions are caught early.
    const preparedWorkspace = await resolveSessionWorkspaceLaunch(
      resolvedWorkDir,
      repositoryOptions,
      sessionId,
    )
    const absWorkDir = preparedWorkspace.workDir
    let proof: PlaceholderReceipt['creation']
    if (creation) {
      const project = await statFileIdentity(absWorkDir)
      if (!project) throw ApiError.conflict('Session project could not be verified')
      proof = { ...creation, project }
    }
    const { additionalDirectories: configuredDirectories } = await new DesktopUiPreferencesService().getProjectDirectories(absWorkDir)
    const additionalDirectories = await validateProjectAdditionalDirectories(absWorkDir, configuredDirectories)
    assertCurrent()
    console.log(
      `[SessionService] createSession: requested workDir=${JSON.stringify(
        workDir,
      )}, resolved=${absWorkDir}, repository=${JSON.stringify(
        preparedWorkspace.repository ?? null,
      )} (process.cwd()=${process.cwd()})`,
    )

    const sanitized = this.sanitizePath(absWorkDir)
    const dirPath = path.join(this.getProjectsDir(), sanitized)

    // Ensure the project directory exists
    if (persist && this.shouldPersistSession()) await fs.mkdir(dirPath, { recursive: true })

    const filePath = path.join(dirPath, `${sessionId}.jsonl`)
    const now = new Date().toISOString()

    // Write an initial file-history-snapshot entry (matches CLI behavior)
    const initialEntry = {
      type: 'file-history-snapshot',
      messageId: crypto.randomUUID(),
      snapshot: {
        messageId: crypto.randomUUID(),
        trackedFileBackups: {},
        timestamp: now,
      },
      isSnapshotUpdate: false,
    }

    // Store actual workDir for later retrieval
    const metaEntry = {
      type: 'session-meta',
      isMeta: true,
      additionalDirectories,
      workDir: absWorkDir,
      agentProfile,
      ...(selection && { expertise: selection }),
      repository: preparedWorkspace.repository,
      ...(permissionMode && VALID_SESSION_PERMISSION_MODES.has(permissionMode)
        ? { permissionMode }
        : {}),
      timestamp: now,
    }

    const key = this.memorySessionKey(sessionId)
    // Provisioning the directory can outlive the device authorization.
    assertCurrent()
    if (proof) assertCreationProject(absWorkDir, proof.project)
    registerCanonicalFilesystemAccessRoot(absWorkDir)
    const repoRoot = preparedWorkspace.repository?.repoRoot
    if (repoRoot && repoRoot !== absWorkDir) registerCanonicalFilesystemAccessRoot(repoRoot)
    // A failed write may leave bytes behind. Reserve the key before writing.
    if (proof) SessionService.creationRequests.set(proof.key, null)
    let source: PlaceholderReceipt['source']
    if (persist && this.shouldPersistSession()) {
      const content = JSON.stringify(initialEntry) + '\n' + JSON.stringify(metaEntry) + '\n'
      await fs.writeFile(filePath, content, 'utf-8')
      source = {
        bytes: Buffer.byteLength(content),
        filePath,
        workDir: absWorkDir,
        hash: createHash('sha256').update(content),
      }
    } else {
      source = {
        filePath, projectDir: sanitized, workDir: absWorkDir, additionalDirectories,
        repository: preparedWorkspace.repository, transcriptMessageCount: 0,
        customTitle: null,
        agentProfile,
        ...(selection && { expertise: selection }),
        ...(permissionMode && VALID_SESSION_PERMISSION_MODES.has(permissionMode)
          ? { permissionMode } : {}),
      }
      this.memoryLaunchInfo.set(key, source)
    }
    this.knownSessions.set(key, { source, creation: proof })
    if (proof) SessionService.creationRequests.set(proof.key, sessionId)
    this.invalidateSessionListCache()

    return { sessionId, workDir: absWorkDir, agentProfile }
  }

  private assertTranscriptDirectory(filePath: string): void {
    if (!lstatSync(this.getProjectsDir(), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(path.dirname(filePath), { throwIfNoEntry: false })?.isDirectory()) {
      throw ApiError.conflict('Session project directory changed or is linked')
    }
  }

  private async mutationSource(sessionId: string, scope: string): Promise<TranscriptSource | null> {
    if (!this.isValidSessionId(sessionId)) throw ApiError.notFound(`Session not found: ${sessionId}`)
    if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    const matches = await this.findSessionFilesFromFiles(sessionId, true)
    if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    if (matches.length > 1) throw ApiError.conflict('Multiple transcripts share this session ID')
    const file = matches[0]
    if (!file) return null
    this.assertTranscriptDirectory(file.filePath)
    const version = lstatSync(file.filePath, { bigint: true, throwIfNoEntry: false })
    if (!version?.isFile() || Number(version.dev) !== file.stat.dev || Number(version.ino) !== file.stat.ino) {
      throw ApiError.conflict('Session transcript changed or is linked outside its project')
    }
    return { scope, sessionId, filePath: file.filePath, projectDir: file.projectDir, version }
  }

  private assertCurrentTranscript(source: TranscriptSource, operation: 'delete' | 'clear' | 'rewind'): void {
    if (source.scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    const { version } = source
    const stat = lstatSync(source.filePath, { bigint: true, throwIfNoEntry: false })
    if (!stat && operation === 'clear') throw ApiError.notFound(`Session not found: ${source.sessionId}`)
    this.assertTranscriptDirectory(source.filePath)
    if ((operation === 'rewind' && SessionService.pendingAppends.has(source.filePath)) ||
        !stat?.isFile() || !isSameFileIdentity(version, stat) || stat.birthtimeNs !== version.birthtimeNs ||
        stat.size !== version.size || stat.mtimeNs !== version.mtimeNs || stat.ctimeNs !== version.ctimeNs) {
      if (operation === 'rewind') {
        throw new ApiError(409, 'The session changed. Review the rewind preview again.', 'REWIND_PREVIEW_CHANGED')
      }
      throw ApiError.conflict('Session transcript changed; retry')
    }
  }

  private mutationArchive(scope: string): SessionArchiveSnapshot {
    if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    try {
      return readSessionArchiveSnapshot(scope)
    } catch {
      throw ApiError.conflict('Session archive state is unavailable or unsupported')
    }
  }

  private async legacyArchiveChoice(filePath: string): Promise<boolean | undefined> {
    let archived: boolean | null = false
    let found = false
    const scan = await streamSessionMetadata(filePath, (entry, completeLine) => {
      if (entry.type !== 'session-archive' && !(entry.type === 'session-meta' && Object.hasOwn(entry, 'archived'))) return
      found = true
      archived = completeLine ? reduceLegacyArchive(archived, entry) : null
    })
    if (archived === null || scan.omittedRecords > 0) throw ApiError.conflict('Session archive state is not yet classified')
    return found ? archived : undefined
  }

  async deleteSession(
    sessionId: string,
    reserve?: ReserveSessionDeletion,
    onArchiveFailure?: (id: string) => void,
  ): Promise<void> {
    const scope = this.getConfigDir()
    return this.withMetadataMutation(sessionId, async () => {
      const file = await this.mutationSource(sessionId, scope)
      if (!file && !this.hasSessionLifetime(sessionId)) throw ApiError.notFound(`Session not found: ${sessionId}`)

      // Validate any inline decision before taking the shared lock. An explicit
      // deletion can retire an archived session, unlike retention cleanup.
      const legacy = file && resolveSessionArchive(this.mutationArchive(scope), sessionId) === null
      if (legacy) await this.legacyArchiveChoice(file.filePath)
      const { reservePendingSessionDeletion } = await import('../../services/storageMigration.js')
      let committed = false
      try {
        await withSessionArchiveLock(scope, async () => {
          const cancelExclusion = await reservePendingSessionDeletion(scope, sessionId)
          let rollback: (() => void) | undefined
          let archive: SessionArchiveSnapshot
          try {
            const current = await this.mutationSource(sessionId, scope)
            if (current?.filePath !== file?.filePath) throw ApiError.conflict('Session transcript changed; retry')
            archive = this.mutationArchive(scope)
            if (file) {
              if (!legacy && resolveSessionArchive(archive, sessionId) === null) throw ApiError.conflict('Session archives changed; retry')
              this.assertCurrentTranscript(file, 'delete')
            }
            assertHeld()
            rollback = reserve?.(sessionId)
            if (file) {
              assertHeld()
              await fs.unlink(file.filePath)
            }
          } catch (error) {
            try {
              rollback?.()
            } finally {
              await cancelExclusion?.()
            }
            throw error
          }
          committed = true
          this.forgetDeletedSession(sessionId, scope, file?.filePath)
          // Referenced tool results and subagent files remain owned by retention.
          removeSessionArchive(scope, sessionId, archive)
        })
      } catch (error) {
        if (!committed) throw error
        // An archive write or lock release may fail after unlink. Never undo the
        // deletion fence or tell the caller to repeat the destructive operation.
        console.warn(`[Sessions] Deleted ${sessionId}, but archive cleanup failed`)
        onArchiveFailure?.(sessionId)
      }
    })
  }

  claimPlaceholder(sessionId: string): void {
    const key = this.memorySessionKey(sessionId)
    const receipt = this.knownSessions.get(key)
    if (!receipt) return
    this.spendCreation(receipt)
    this.knownSessions.set(key, null)
  }

  private spendCreation(receipt: PlaceholderReceipt | null | undefined): void {
    if (!receipt?.creation) return
    SessionService.creationRequests.set(receipt.creation.key, null)
    delete receipt.creation
  }

  private setMemoryMetadata(key: string, updated: SessionLaunchInfo): void {
    const receipt = this.knownSessions.get(key)
    if (receipt && this.memoryLaunchInfo.get(key) === receipt.source) receipt.source = updated
    this.memoryLaunchInfo.set(key, updated)
  }

  private async appendMetadataEntry(
    key: string,
    filePath: string,
    fields: Record<string, unknown>,
    options: { current?: () => boolean; expectedVersion?: string; prependNewline?: boolean; relocating?: boolean } = {},
  ): Promise<void> {
    const source = this.knownSessions.get(key)?.source
    const line = await this.appendJsonlEntry(filePath, {
      type: 'session-meta', isMeta: true, ...fields, timestamp: new Date().toISOString(),
    }, undefined, options.current, options.expectedVersion, options)
    // Extend only by our own bytes. A title, notification or user turn added
    // independently must still invalidate the original placeholder receipt.
    if (line && source && 'hash' in source && source.filePath === filePath &&
        this.knownSessions.get(key)?.source === source) {
      source.hash.update(line)
      source.bytes += Buffer.byteLength(line)
    }
  }

  // A renderer may still see an empty session after another window has written
  // the first turn or bound a runtime. Check the source under the writer lock.
  async discardPlaceholder(sessionId: string, assertUnused: () => void): Promise<void> {
    await this.withUnusedPlaceholder(sessionId, assertUnused, filePath => {
      if (filePath) unlinkSync(filePath)
      this.forgetDeletedSession(sessionId, this.getConfigDir(), filePath)
    })
  }

  private async withUnusedPlaceholder(
    sessionId: string,
    assertUnused: () => void,
    commit?: (filePath: string | undefined) => void,
  ): Promise<void> {
    if (!this.isValidSessionId(sessionId)) throw ApiError.notFound('Session not found')
    const scope = this.getConfigDir()
    const key = this.memorySessionKey(sessionId)
    const claimed = ApiError.conflict('Session is no longer an unused placeholder')
    await this.withMetadataMutation(sessionId, async () => {
      const initial = this.knownSessions.get(key)?.source
      if (!initial) throw claimed
      const matches = await this.findSessionFilesFromFiles(sessionId, true)
      const file = matches[0]
      let version: BigIntStats | undefined
      if ('hash' in initial) {
        if (!file || file.filePath !== initial.filePath || matches.length !== 1 || this.memoryLaunchInfo.has(key)) throw claimed
        version = await fs.lstat(file.filePath, { bigint: true })
        if (!version.isFile() || version.size !== BigInt(initial.bytes)) throw claimed
        const digest = createHash('sha256')
        for await (const chunk of createReadStream(file.filePath, { end: initial.bytes - 1 })) digest.update(chunk)
        if (digest.digest('hex') !== initial.hash.copy().digest('hex')) throw claimed
      } else if (file || this.memoryLaunchInfo.get(key) !== initial) {
        throw claimed
      }
      await withSessionArchiveLock(scope, async () => {
        if (scope !== this.getConfigDir() || this.pendingTaskNotificationWrites.has(sessionId) ||
            this.isSessionArchived(sessionId, false)) throw claimed
        assertUnused()
        if (this.knownSessions.get(key)?.source !== initial) throw claimed
        // No async gap between the last activity/version checks and unlink.
        if (file && version) {
          this.assertTranscriptDirectory(file.filePath)
          const stat = lstatSync(file.filePath, { bigint: true })
          if (!stat.isFile() || stat.dev !== version.dev || stat.ino !== version.ino ||
              stat.size !== version.size || stat.mtimeNs !== version.mtimeNs || stat.ctimeNs !== version.ctimeNs) throw claimed
        }
        assertHeld()
        commit?.(file?.filePath)
      })
    })
  }

  private forgetDeletedSession(sessionId: string, scope: string, filePath?: string): void {
    const key = this.memorySessionKey(sessionId, scope)
    for (const ref of SessionService.instances) {
      const reader = ref.deref()
      if (!reader) continue
      reader.spendCreation(reader.knownSessions.get(key))
      reader.knownSessions.delete(key)
      reader.memoryLaunchInfo.delete(key)
      reader.privateTitles.delete(key)
      reader.historyRecoveryCache.delete(key)
      if (filePath) reader.sessionListSummaryCache.delete(filePath)
      // Inline archives have no side-table revision to invalidate a warm
      // catalog on a different gateway. Keep each gateway's epoch independent.
      if (reader.localIndexGateway !== this.localIndexGateway && reader.activeSessionListCacheScope === scope) {
        reader.sessionListCache.clear()
        reader.sessionListCacheGeneration++
      }
    }
    this.invalidateSessionListCache()
  }

  async deleteSessions(
    sessionIds: string[],
    reserve?: ReserveSessionDeletion,
    onArchiveFailure?: (id: string) => void,
  ): Promise<DeleteSessionsResult> {
    const successes: string[] = []
    const failures: DeleteSessionFailure[] = []

    const results = await Promise.all(sessionIds.map(async (sessionId) => {
      try {
        await this.deleteSession(sessionId, reserve, onArchiveFailure)
        return { type: 'success' as const, sessionId }
      } catch (error) {
        return {
          type: 'failure' as const,
          sessionId,
          message: error instanceof Error ? error.message : 'Unknown delete failure',
          code: error instanceof ApiError ? error.code : undefined,
        }
      }
    }))

    for (const result of results) {
      if (result.type === 'success') {
        successes.push(result.sessionId)
      } else {
        failures.push({
          sessionId: result.sessionId,
          message: result.message,
          code: result.code,
        })
      }
    }

    return { successes, failures }
  }

  /**
   * Rename a session by appending a custom-title entry to its JSONL file.
   */
  async renameSession(sessionId: string, title: string): Promise<void> {
    if (!title || typeof title !== 'string') {
      throw ApiError.badRequest('title is required')
    }

    return this.withMetadataMutation(sessionId, async () => {
      const persist = this.shouldPersistSession()
      const info = await this.getSessionLaunchInfo(sessionId)
      if (!info) throw ApiError.notFound(`Session not found: ${sessionId}`)
      if (!persist || !this.shouldPersistSession() || this.memoryLaunchInfo.has(this.memorySessionKey(sessionId))) {
        this.memoryLaunchInfo.set(this.memorySessionKey(sessionId), { ...info, customTitle: title })
      }
      if (!persist || !this.shouldPersistSession()) {
        this.rememberPrivateTitle(sessionId, title)
        return
      }
      const found = await this.findSessionFile(sessionId)
      if (!found || !this.canPersistTitle(sessionId, title)) return

      const entry = {
        type: 'custom-title',
        customTitle: title,
        timestamp: new Date().toISOString(),
      }

      await this.appendJsonlEntry(found.filePath, entry)
      this.syncIndexedSessionTitle(sessionId, title)
      this.invalidateSessionListCache()
    })
  }

  /**
   * Append an AI-generated title entry to a session's JSONL file.
   */
  async appendAiTitle(sessionId: string, title: string, persist = this.shouldPersistSession()): Promise<void> {
    if (isSideChatId(sessionId)) return
    if (!persist || !this.shouldPersistSession()) {
      this.rememberPrivateTitle(sessionId, title)
      return
    }
    const found = await this.findSessionFile(sessionId)
    if (!found || !this.canPersistTitle(sessionId, title)) return

    await this.appendJsonlEntry(found.filePath, {
      type: 'ai-title',
      aiTitle: title,
      timestamp: new Date().toISOString(),
    })
    this.syncIndexedSessionTitle(sessionId, title)
    this.invalidateSessionListCache()
  }

  async getCustomTitle(sessionId: string): Promise<string | null> {
    if (isSideChatId(sessionId)) return getSideChat(sessionId)?.launchInfo.customTitle ?? null
    const memory = this.memoryLaunchInfo.get(this.memorySessionKey(sessionId))
    if (memory?.customTitle) return memory.customTitle
    const found = await this.findSessionFile(sessionId)
    if (!found) return null

    return (await this.getMetadataProjection(found.filePath, found.projectDir)).customTitle
  }

  /**
   * Get the actual working directory for a session.
   * Only desktop sessions can fall back to a decoded storage folder name.
   */
  async getSessionWorkDir(sessionId: string): Promise<string | null> {
    if (isSideChatId(sessionId)) return getSideChat(sessionId)?.launchInfo.workDir ?? null
    const memory = this.memoryLaunchInfo.get(this.memorySessionKey(sessionId))
    if (memory) return memory.workDir
    const found = await this.findSessionFile(sessionId)
    if (!found) return null

    if (this.getUsableIndexMode() === 'on' && this.localIndexGateway.getSessionSummaryCandidate) {
      const { filePath, projectDir } = found
      const stat = await fs.stat(filePath)
      const key = `${filePath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      let request = this.indexedWorkDirs.get(key)
      if (!request) {
        request = this.readIndexedListSummary(filePath, projectDir, stat, 'workDir')
          .then(summary => summary?.workDir ?? null)
        this.indexedWorkDirs.set(key, request)
        if (this.indexedWorkDirs.size > 32) this.indexedWorkDirs.delete(this.indexedWorkDirs.keys().next().value!)
      }
      const workDir = await request
      if (workDir) return workDir
      if (this.indexedWorkDirs.get(key) === request) this.indexedWorkDirs.delete(key)
    }
    const projection = await this.getMetadataProjection(found.filePath, found.projectDir)
    return projection.launchInfo.workDir || null
  }

  async matchesMobileSessionProject(info: SessionLaunchInfo | null, workDir: string): Promise<boolean> {
    if (!info?.workDir || info.workDir !== workDir || info.repository || info.worktreeSession ||
        info.projectDir !== this.sanitizePath(workDir)) return false
    const directory = await resolveMobileProject(workDir).catch(() => null)
    return directory === workDir
  }

  /**
   * Directory a resumed CLI has to start in. `--resume <id>` only looks in the
   * project folder of the CLI's startup directory, but a CLI that entered a
   * worktree mid-session (EnterWorktree) keeps writing to the folder it started
   * in while system/init, and so workDir, reports the worktree. Starting from a
   * directory the transcript recorded that maps to its folder lets the CLI find
   * the conversation and re-enter the worktree from its worktree-state record.
   */
  async resolveResumeLaunchDir(sessionId: string, workDir: string): Promise<string> {
    const found = await this.findSessionFile(sessionId)
    const transcript = found ? await statFileIdentity(found.filePath) : null
    if (!found || !transcript) return workDir
    // Compare file identity rather than folder names: case-insensitive volumes
    // can spell the same folder differently.
    const holdsTranscript = async (directory: string) => {
      const resolved = await fs.realpath(directory).catch(() => null)
      if (!resolved) return false
      const folder = this.sanitizePath(normalizeDriveRootPathForPlatform(resolved.normalize('NFC')))
      return isSameFileIdentity(transcript, await statFileIdentity(path.join(this.getProjectsDir(), folder, `${sessionId}.jsonl`)))
    }
    if (await holdsTranscript(workDir)) return workDir

    const recorded = new Set<string>()
    await this.streamJsonlFile(found.filePath, (entry) => {
      const record = entry as Record<string, unknown>
      if (typeof record.cwd === 'string') recorded.add(record.cwd)
      if (entry.type === 'session-meta' && typeof record.workDir === 'string') recorded.add(record.workDir)
    }).catch((error) => {
      // Oversized records are still read past; keep the directories seen.
      console.warn(`[SessionService] resolveResumeLaunchDir: transcript scan for ${sessionId} incomplete:`, error)
    })
    for (const directory of recorded) {
      if (directory !== workDir && await holdsTranscript(directory)) return directory
    }
    return workDir
  }

  async getSessionMessageCwd(
    sessionId: string,
    messageId: string,
  ): Promise<string | null> {
    const found = await this.findSessionFile(sessionId)
    if (!found) return null

    // The id appears in its JSON-escaped form on the line that records it.
    const encodedMessageId = JSON.stringify(messageId).slice(1, -1)
    const { entries } = await this.readJsonlFileWithDiagnostics(found.filePath, {
      mayContainEntry: (line) => line.includes(encodedMessageId),
    })
    const entry = entries.find((candidate) => candidate.uuid === messageId)
    return typeof entry?.cwd === 'string' && entry.cwd.trim() ? entry.cwd : null
  }

  async getSessionStatusMetadata(sessionId: string): Promise<Pick<SessionMetadataProjection, 'launchInfo' | 'transcriptMetadata'> | null> {
    const matches = await this.findSessionFiles(sessionId)
    const found = matches[0]
    if (!found) return null
    const { launchInfo, transcriptMetadata, rawExecutionBinding } = await this.getMetadataProjection(found.filePath, found.projectDir)
    const selection = await this.resolveExecutionBinding(sessionId, matches, launchInfo.workDir, launchInfo.cliRuntimeId, rawExecutionBinding)
    return { launchInfo: { ...await this.placeholderProvider(matches, launchInfo), ...launchInfo, ...selection }, transcriptMetadata }
  }

  private async resolveExecutionBinding(
    sessionId: string,
    matches: Array<{ filePath: string; projectDir: string }>,
    workDir: string,
    cliRuntimeId?: ClaudeCodeRuntimeId,
    rawBinding?: unknown,
  ) {
    // The CLI may have started a worktree transcript before transferring the launch metadata.
    if (cliRuntimeId === undefined && rawBinding === undefined) {
      for (const match of matches.slice(1)) {
        const candidate = await this.getMetadataProjection(match.filePath, match.projectDir)
        // The ranking scan conservatively counts oversized metadata as a turn.
        // Use the validated projection for both the CLI pin and its expertise.
        if (candidate.hasConversation) continue
        if (candidate.launchInfo.cliRuntimeId !== undefined || candidate.rawExecutionBinding !== undefined) {
          return readExecutionBinding(sessionId, workDir, candidate.launchInfo.cliRuntimeId, candidate.rawExecutionBinding)
        }
      }
    }
    return readExecutionBinding(sessionId, workDir, cliRuntimeId, rawBinding)
  }

  /**
   * Inspect how a session should be launched.
   * Placeholder desktop-created sessions have zero transcript messages.
   */
  async getSessionLaunchInfo(sessionId: string): Promise<SessionLaunchInfo | null> {
    return (await this.readSessionLaunch(sessionId))?.launchInfo ?? null
  }

  // The CLI can write its first worktree turn before system/init moves the
  // session metadata. Only inherit a protected route until the new file owns it.
  private async placeholderProvider(
    matches: SessionFileMatch[],
    current: LaunchProvider,
  ) {
    if (current.runtimePreserveProvider !== undefined || current.runtimeProviderId === null) return
    for (const match of matches.slice(1)) {
      const candidate = await this.getMetadataProjection(match.filePath, match.projectDir)
      const { runtimeProviderId, runtimeModelId, runtimePreserveProvider, runtimeAccountRevision } = candidate.launchInfo
      if (candidate.hasConversation || !runtimePreserveProvider) continue
      if (current.runtimeProviderId !== undefined && current.runtimeProviderId !== runtimeProviderId) continue
      return { runtimeProviderId, runtimeModelId, runtimePreserveProvider, runtimeAccountRevision }
    }
  }

  private async placeholderExpertise(matches: SessionFileMatch[], target: string): Promise<unknown> {
    for (const match of matches) {
      if (match.filePath === target) continue
      const candidate = await this.getMetadataProjection(match.filePath, match.projectDir)
      if (!candidate.hasConversation && candidate.rawExpertise !== undefined) return candidate.rawExpertise
    }
  }

  private async readSessionLaunch(sessionId: string): Promise<{
    launchInfo: SessionLaunchInfo
    source?: SessionMetadataProjection
  } | null> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side || side.closed) return null
      return { launchInfo: structuredClone({ ...side.launchInfo, additionalDirectories: side.launchInfo.additionalDirectories ?? [] }) }
    }
    const memory = this.memoryLaunchInfo.get(this.memorySessionKey(sessionId))
    const matches = await this.findSessionFiles(sessionId)
    const found = matches[0]
    if (!found) {
      if (!memory) return null
      return { launchInfo: structuredClone({
        ...memory, expertise: memory.expertise ?? { version: 1, ids: [] },
        additionalDirectories: memory.additionalDirectories ?? [], transcriptMessageCount: 0,
      }) }
    }

    let projection = await this.getMetadataProjection(found.filePath, found.projectDir)
    if (projection.rawExpertise === undefined && matches.length > 1) {
      projection = { ...projection, rawExpertise: await this.placeholderExpertise(matches, found.filePath) }
    }
    // Only absent fields mean general assistance. Preserve unreadable selections
    // for metadata transfer and clear while allowing unrelated session operations.
    const expertise: ExpertiseSelection | undefined = projection.rawExpertise === undefined
      ? { version: 1, ids: [] }
      : parseExpertiseSelection(projection.rawExpertise)
    const projected = projection.launchInfo
    const launchInfo = {
      ...await this.placeholderProvider(matches, projected),
      ...projected,
      ...memory,
      expertise: expertise && memory?.expertise ? structuredClone(memory.expertise) : expertise,
      additionalDirectories: [...(memory?.additionalDirectories ?? projected.additionalDirectories ?? [])],
      transcriptMessageCount: projected.transcriptMessageCount,
    }
    const selection = await this.resolveExecutionBinding(
      sessionId, matches, launchInfo.workDir, launchInfo.cliRuntimeId, memory?.executionBinding ?? projection.rawExecutionBinding,
    )
    return { launchInfo: { ...launchInfo, ...selection }, source: projection }
  }

  async updateSessionExpertise(sessionId: string, input: unknown, previous: unknown): Promise<ExpertiseSelection> {
    const expertise = parseExpertiseSelection(input)
    const expected = parseExpertiseSelection(previous)
    if (!expertise || !expected) throw ApiError.badRequest('Valid expertise and previous selections are required')
    const key = this.memorySessionKey(sessionId)
    const persist = this.shouldPersistSession()
    return this.withMetadataMutation(sessionId, async () => {
      const state = await this.readSessionLaunch(sessionId)
      if (!state) throw ApiError.notFound('Session not found')
      if (key !== this.memorySessionKey(sessionId)) throw ApiError.conflict('Session storage changed; retry')
      const { launchInfo, source } = state
      const binding = launchInfo.executionBinding
      if (isSideChatId(sessionId) || launchInfo.isTeamWorker || launchInfo.agentProfile === 'lean' ||
          launchInfo.cliRuntimeId === 'installed' || (binding && binding.driverId !== 'legacy-echoflow-runtime')) {
        throw new ApiError(409, 'Expertise requires the bundled standard CLI.', 'EXPERTISE_UNAVAILABLE')
      }
      const current = launchInfo.expertise
      if (!current) throw ApiError.conflict('Invalid or unsupported session expertise')
      if (isDeepStrictEqual(current, expertise)) return expertise
      if (!isDeepStrictEqual(current, expected)) throw ApiError.conflict('Session expertise changed')

      const writeToDisk = source && persist && this.shouldPersistSession()
      if (writeToDisk) {
        // Compare and append to the same file, including for legacy unbound transcripts.
        const stored = source.rawExpertise as Record<string, unknown> | undefined
        const { sourceVersion, nextOffset, scannedBytes, omittedRecords } = source.scan
        if (nextOffset < scannedBytes && omittedRecords) throw ApiError.conflict('Incomplete session record')
        await this.appendMetadataEntry(key, source.launchInfo.filePath, { expertise: { ...stored, ...expertise } }, {
          current: () => key === this.memorySessionKey(sessionId),
          expectedVersion: sourceVersion,
          prependNewline: nextOffset < scannedBytes,
        })
      }
      if (!writeToDisk || this.memoryLaunchInfo.has(key)) {
        // Once an explicit edit is durable, later writers own the disk selection.
        this.setMemoryMetadata(key, { ...launchInfo, expertise: writeToDisk ? undefined : structuredClone(expertise) })
      }
      // Selector edits keep cleanup eligibility but invalidate the original launch options.
      this.spendCreation(this.knownSessions.get(key))
      return expertise
    })
  }

  async deleteSessionFile(sessionId: string): Promise<void> {
    return this.withMetadataMutation(sessionId, async () => {
      const found = await this.findSessionFile(sessionId)
      if (!found) return
      await fs.unlink(found.filePath)
      this.invalidateSessionListCache()
    })
  }

  async clearSessionTranscript(
    sessionId: string,
    fallbackWorkDir?: string,
    preservedPermissionMode?: string,
    preservedCustomTitle?: string | null,
  ): Promise<void> {
    const scope = this.getConfigDir()
    return this.withMetadataMutation(sessionId, () => this.clearTranscriptUnderLock(
      sessionId, scope, fallbackWorkDir, preservedPermissionMode, preservedCustomTitle,
    ))
  }

  private async clearTranscriptUnderLock(
    sessionId: string,
    scope: string,
    fallbackWorkDir?: string,
    preservedPermissionMode?: string,
    preservedCustomTitle?: string | null,
  ): Promise<void> {
    if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
    if (isSideChatId(sessionId)) throw ApiError.conflict('Open a new side chat to clear temporary history')
    const persist = this.shouldPersistSession()
    const nextEpoch = (this.taskNotificationMutationEpochs.get(sessionId) ?? 0) + 1
    this.taskNotificationMutationEpochs.set(sessionId, nextEpoch)
    this.clearingTaskNotificationSessions.add(sessionId)
    const pendingWrites = [...(this.pendingTaskNotificationWrites.get(sessionId) ?? [])]
    for (const pending of pendingWrites) pending.controller.abort()
    let committed = false

    try {
      await Promise.allSettled(pendingWrites.map((pending) => pending.promise))

      const found = persist ? await this.mutationSource(sessionId, scope) : null
      const stored = await this.readSessionLaunch(sessionId)
      const storedInfo = stored?.launchInfo
      if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
      if (!storedInfo && !this.hasSessionLifetime(sessionId)) throw ApiError.notFound(`Session not found: ${sessionId}`)
      const executionBinding = clearedExecutionBinding(storedInfo?.executionBinding)
      // An open tab can outlast retention. A fallback directory alone cannot
      // authorize creating another transcript for it.
      if (!persist || !this.shouldPersistSession() || (!found && this.hasSessionLifetime(sessionId))) {
        const workDir = fallbackWorkDir && normalizeDriveRootPathForPlatform(fallbackWorkDir)
        const projectDir = workDir && this.sanitizePath(workDir)
        const info = storedInfo ?? (workDir && projectDir ? {
          filePath: path.join(this.getProjectsDir(), projectDir, `${sessionId}.jsonl`),
          projectDir, workDir, transcriptMessageCount: 0, customTitle: null,
        } : null)
        if (info) {
          this.memoryLaunchInfo.set(this.memorySessionKey(sessionId), {
            ...info,
            ...(executionBinding ? { executionBinding } : {}),
            transcriptMessageCount: 0,
            customTitle: preservedCustomTitle?.trim() || null,
            ...(preservedPermissionMode && VALID_SESSION_PERMISSION_MODES.has(preservedPermissionMode)
              ? { permissionMode: preservedPermissionMode } : {}),
          })
        }
        return
      }
      if (!found) throw ApiError.notFound(`Session not found: ${sessionId}`)
      await withSessionArchiveLock(scope, async () => {
        this.assertCurrentTranscript(found, 'clear')
        const archive = this.mutationArchive(scope)
        const legacyArchived = resolveSessionArchive(archive, sessionId) === null
          ? await this.legacyArchiveChoice(found.filePath) : undefined

        // Only the newest metadata survives a clear. Walk the transcript one
        // record at a time so a large session is not parsed into one array.
        const preserved = { workDir: undefined as string | undefined, cwd: undefined as string | undefined,
          repository: undefined as PreparedSessionWorkspace['repository'] | undefined,
          agentProfile: 'standard' as 'standard' | 'lean',
          extra: Object.create(null) as Record<string, unknown>,
          permissionMode: undefined as string | undefined,
          runtime: {} as LaunchProvider & Pick<SessionLaunchInfo, 'cliRuntimeId' | 'runtimeModelId' | 'effortLevel'> & RuntimeModes }
        const rawFields = new Map<string, MetadataFieldRange>()
        let indexBytes = 0
        const runtimeFields = new Set([
          'cliRuntimeId', 'executionBinding', 'runtimeProviderId', 'runtimePreserveProvider', 'runtimeAccountRevision', 'runtimeModelId', 'effortLevel',
          'openAIFastMode', 'claudeFastMode', 'ultracode',
        ])
        const preserve = (entry: Record<string, unknown>, fields?: Map<string, MetadataFieldRange>) => {
          const record = entry as RawEntry
          if (record.type === 'session-meta') {
            // Unknown extension fields merge as patches. The runtime selection does
            // not: a complete selection without effortLevel means auto, so it is
            // reduced exactly like the launch metadata projection instead.
            for (const key of fields?.keys() ?? Object.keys(entry)) {
              if (runtimeFields.has(key)) continue
              const range = fields?.get(key)
              const cost = 64 + Buffer.byteLength(key)
              if (range) {
                if (!rawFields.has(key)) indexBytes += cost
                if (indexBytes > HISTORY_PAGE_BYTES) throw ApiError.conflict('Oversized session metadata index exceeds its budget')
                rawFields.set(key, range)
                delete preserved.extra[key]
              } else {
                if (rawFields.delete(key)) indexBytes -= cost
                preserved.extra[key] = entry[key]
              }
            }
            const { cliRuntimeId, runtimeModelId } = entry
            if (cliRuntimeId === 'bundled' || cliRuntimeId === 'installed') preserved.runtime.cliRuntimeId = cliRuntimeId
            Object.assign(preserved.runtime, resolveLaunchProvider(entry, preserved.runtime))
            if (typeof runtimeModelId === 'string') preserved.runtime.runtimeModelId = runtimeModelId
            preserved.runtime.effortLevel = resolveSessionEffortLevel(entry, preserved.runtime.effortLevel)
            Object.assign(preserved.runtime, resolveSessionModes(entry, preserved.runtime))
            if (record.agentProfile === 'standard' || record.agentProfile === 'lean') preserved.agentProfile = record.agentProfile
            if (typeof (record as Record<string, unknown>).workDir === 'string') preserved.workDir = (record as Record<string, unknown>).workDir as string
            if (typeof record.permissionMode === 'string' && VALID_SESSION_PERMISSION_MODES.has(record.permissionMode)) preserved.permissionMode = record.permissionMode
          }
          if (typeof record.cwd === 'string' && record.cwd.trim()) preserved.cwd = record.cwd
          const repository = (record as Record<string, unknown>).repository
          if (repository && typeof repository === 'object') preserved.repository = repository as PreparedSessionWorkspace['repository']
        }
        const validated = stored?.source?.scan
        const history = await streamBoundedHistory(found.filePath, entry => preserve(entry), undefined, {
          maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES,
          onOversizedObject: async ({ byteStart, byteEnd, type, fields }) => {
            // Launch already validated every byte. Only re-project metadata or
            // check individual records if the launch scan reported a parse gap.
            if (type !== 'session-meta' && validated?.omittedRecords === 0) return
            let projected: Record<string, unknown> | undefined
            const scan = await streamSessionMetadata(found.filePath, entry => { projected = entry }, undefined, {
              startOffset: byteStart, endOffset: byteEnd,
            })
            if (scan.sourceVersion !== validated?.sourceVersion || scan.omittedRecords || projected?.type !== type) {
              throw ApiError.conflict('Cannot classify oversized session record during clear')
            }
            if (type === 'session-meta') preserve(projected, fields)
          },
        })
        if (history.oversizedRecords && history.sourceVersion !== validated?.sourceVersion) {
          throw ApiError.conflict('Session changed during clear')
        }
        const workDir = (preserved.workDir && normalizeDriveRootPathForPlatform(preserved.workDir))
          || (preserved.cwd && normalizeDriveRootPathForPlatform(preserved.cwd))
          || this.desanitizePath(found.projectDir) || fallbackWorkDir || process.cwd()
        const repository = preserved.repository
        const permissionMode = (
          preservedPermissionMode &&
          VALID_SESSION_PERMISSION_MODES.has(preservedPermissionMode)
        )
          ? preservedPermissionMode
          : preserved.permissionMode
        const { runtime } = preserved
        const now = new Date().toISOString()

        const initialEntry = {
          type: 'file-history-snapshot',
          messageId: crypto.randomUUID(),
          snapshot: {
            messageId: crypto.randomUUID(),
            trackedFileBackups: {},
            timestamp: now,
          },
          isSnapshotUpdate: false,
        }

        const metaEntry = {
          ...preserved.extra,
          // The CLI stamps the worker entrypoint on turns removed by clear.
          ...(storedInfo?.isTeamWorker && { entrypoint: TEAM_WORKER_ENTRYPOINT }),
          ...(!rawFields.has('expertise') && stored?.source?.rawExpertise !== undefined && { expertise: stored.source.rawExpertise }),
          ...(legacyArchived !== undefined ? { archived: legacyArchived } : {}),
          agentProfile: preserved.agentProfile,
          type: 'session-meta',
          isMeta: true,
          workDir,
          repository,
          ...(permissionMode ? { permissionMode } : {}),
          ...(runtime.cliRuntimeId ? { cliRuntimeId: runtime.cliRuntimeId } : {}),
          ...(executionBinding ? { executionBinding: { ...executionBinding, cwd: workDir } } : {}),
          ...(runtime.runtimeProviderId !== undefined ? { runtimeProviderId: runtime.runtimeProviderId } : {}),
          ...(runtime.runtimePreserveProvider !== undefined && { runtimePreserveProvider: runtime.runtimePreserveProvider }),
          ...(runtime.runtimeAccountRevision && { runtimeAccountRevision: runtime.runtimeAccountRevision }),
          ...(runtime.runtimeModelId ? { runtimeModelId: runtime.runtimeModelId } : {}),
          ...(runtime.effortLevel ? { effortLevel: runtime.effortLevel } : {}),
          ...readRuntimeModes(runtime),
          timestamp: now,
        }

        const customTitleEntry = preservedCustomTitle?.trim()
          ? {
              type: 'custom-title',
              customTitle: preservedCustomTitle.trim(),
              timestamp: now,
            }
          : null

        if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
        if (!this.shouldPersistSession()) return
        // Replace the inode so delayed CLI writes and already-open append
        // handles cannot put old entries back into the cleared transcript.
        const tempPath = `${found.filePath}.clear-${crypto.randomUUID()}.tmp`
        const temp = await fs.open(tempPath, 'wx', Number(found.version.mode))
        try {
          try {
            const header = JSON.stringify(initialEntry) + '\n' + JSON.stringify(metaEntry)
            const tail = customTitleEntry ? '\n' + JSON.stringify(customTitleEntry) + '\n' : '\n'
            if (rawFields.size) {
              await fs.writeFile(temp, header.slice(0, -1))
              await appendMetadataFields(found, temp, rawFields, metaEntry)
              await temp.writeFile('}' + tail)
            } else await fs.writeFile(temp, header + tail, 'utf-8')
          } finally {
            await temp.close()
          }
          if (rawFields.size) await verifyClearedMetadata(tempPath)
          const current = await this.mutationSource(sessionId, scope)
          if (current?.filePath !== found.filePath) throw ApiError.conflict('Session changed during clear')
          if (!this.shouldPersistSession()) return
          if (this.mutationArchive(scope).revision !== archive.revision) throw ApiError.conflict('Session archives changed; retry')
          this.assertCurrentTranscript(found, 'clear')
          assertHeld()
          renameSync(tempPath, found.filePath)
          committed = true
        } finally {
          if (!committed) await fs.rm(tempPath, { force: true })
        }
        this.memoryLaunchInfo.delete(this.memorySessionKey(sessionId))
        this.invalidateSessionListCache()
        if (customTitleEntry) {
          this.syncIndexedSessionTitle(sessionId, customTitleEntry.customTitle)
        }
      })
    } catch (error) {
      if (committed) {
        // Replaying aborted notifications after publication would undo clear.
        console.warn(`[Sessions] Cleared ${sessionId}, but post-clear cleanup failed`)
        return
      }
      // Clear aborts old-generation appends so none can land after a successful
      // transcript replacement. If replacement itself fails, restore any
      // terminal notification that the barrier interrupted; otherwise a
      // previously persisted running Agent can reappear after restart.
      this.clearingTaskNotificationSessions.delete(sessionId)
      await Promise.allSettled(
        pendingWrites
          .filter((pending) => !pending.persisted)
          .map((pending) =>
            this.appendSessionTaskNotification(sessionId, pending.notification)),
      )
      throw error
    } finally {
      this.clearingTaskNotificationSessions.delete(sessionId)
    }
  }

  async getNativeDelivery(sessionId: string, messageUuid: string): Promise<NativeDelivery | undefined> {
    const info = await this.getSessionLaunchInfo(sessionId)
    const binding = info?.executionBinding
    if (!info || binding?.driverId !== 'dsh-native' || !binding.nativeSessionId ||
        !info[runtimeTranscriptVersion] || !info[nativeHistory]) throw new NativeHistoryMismatchError()
    const history = info[nativeHistory]
    if (history.staged === messageUuid) return { messageUuid, state: 'unknown' }
    if (history.last?.messageUuid === messageUuid) return history.last
    if (history.prepared === messageUuid || history.unsent === messageUuid) return { messageUuid, state: 'not_sent' }
    const reader = nativeHistoryReader(binding.nativeSessionId, messageUuid)
    const scan = await streamSessionMetadata(info.filePath, reader.consume)
    if (scan.sourceVersion !== info[runtimeTranscriptVersion] || scan.omittedRecords || scan.projectedRecords ||
        scan.scannedBytes !== scan.nextOffset) throw new NativeHistoryMismatchError()
    return reader.finish().found
  }

  async appendNativeInput(
    sessionId: string,
    owner: RuntimeSession,
    input: { text: string; uuid: string },
    phase: () => 'writing' | 'stopped' | undefined,
  ) {
    const messageUuid = input.uuid
    await this.appendRuntimeMessage(sessionId, owner, input, () => phase() === 'writing')
    return () => this.appendRuntimeMessage(sessionId, owner, {
      delivery: { messageUuid, state: 'not_sent' },
      [stoppedBeforeDispatch]: true,
    }, () => phase() === 'stopped')
  }

  async appendRuntimeMessage(
    sessionId: string,
    owner: Pick<RuntimeSession, 'nativeSessionId' | 'accountFingerprint' | 'modelId'>,
    message: { text: string; uuid: string; content?: Record<string, unknown>[] } |
      { dispatch: string } |
      { delivery: NativeReceipt; [stoppedBeforeDispatch]?: true } |
      { blocks: RuntimeTranscriptBlock[]; parentUuid?: string; usage?: RuntimeUsage; fileHistory?: FileHistorySnapshot;
        compactBoundary?: { preTokens?: number; contextUsed?: number; contextSize?: number } },
    current?: () => boolean,
  ): Promise<string | undefined> {
    return this.withMetadataMutation(sessionId, async () => {
      const launch = await this.getSessionLaunchInfo(sessionId)
      const binding = launch?.executionBinding
      if (!launch || !binding || !usesRuntimeTranscript(binding.driverId) || !owner.accountFingerprint || (current && !current()) ||
          binding.accountFingerprint !== owner.accountFingerprint || binding.nativeSessionId !== owner.nativeSessionId) {
        throw ApiError.conflict('Runtime no longer owns this session')
      }
      const native = binding.driverId === 'dsh-native'
      const version = launch[runtimeTranscriptVersion]
      if (native && (!version || !ownsNativeBinding(sessionId, owner, binding) || owner.modelId !== binding.modelId ||
          launch.runtimeTail?.inherited || isSideChatId(sessionId) || !this.shouldPersistSession())) {
        throw ApiError.conflict('Native runtime no longer owns this session')
      }
      const expectedVersion = native ? version : undefined
      const history = launch[nativeHistory]
      if ('dispatch' in message) {
        if (!native || !expectedVersion || !current || !history?.staged || history.staged !== message.dispatch ||
            launch.runtimeTail?.uuid !== message.dispatch) throw new NativeHistoryMismatchError()
        await this.appendJsonlEntry(launch.filePath, {
          type: 'native-dispatch', schemaVersion: 1, nativeSessionId: binding.nativeSessionId,
          messageUuid: message.dispatch, timestamp: new Date().toISOString(),
        }, undefined, current, expectedVersion)
        return
      }
      if (history?.staged && !('delivery' in message && message.delivery.state === 'not_sent' &&
          message.delivery.messageUuid === history.staged)) throw new NativeHistoryMismatchError()
      if ('delivery' in message) {
        if (!native || !history || !expectedVersion) throw new NativeHistoryMismatchError()
        const { messageUuid, state, requiresDispatch } = message.delivery
        if (requiresDispatch && state !== 'prepared') throw new NativeHistoryMismatchError()
        if (state === 'prepared') {
          if ((history.tracked && history.last && !terminalDelivery(history.last.state)) ||
              await this.getNativeDelivery(sessionId, messageUuid)) throw new NativeHistoryMismatchError()
        } else {
          if (history.unsent || (state === 'not_sent' && (!message[stoppedBeforeDispatch] || !current ||
              (!history.tracked && !history.staged) || launch.runtimeTail?.uuid !== messageUuid))) throw new NativeHistoryMismatchError()
          if (!history.staged) validateReceipt(history.last, { messageUuid, state })
        }
        await this.appendJsonlEntry(launch.filePath, {
          type: 'native-delivery', schemaVersion: 1, nativeSessionId: binding.nativeSessionId,
          messageUuid, state, requiresDispatch, timestamp: new Date().toISOString(),
        }, undefined, current, expectedVersion)
        return
      }
      if (native && !('text' in message) && (message.compactBoundary || message.blocks.some(block => block.type !== 'text') ||
          history?.unsent || (history?.last && terminalDelivery(history.last.state)) ||
          (message.parentUuid !== undefined && message.parentUuid !== launch.runtimeTail?.uuid))) {
        throw ApiError.conflict('Native runtime output does not match the active transcript')
      }
      if (isSideChatId(sessionId)) {
        const side = getSideChat(sessionId)
        if (!side?.runtime || side.closed) throw ApiError.conflict('Side chat has closed')
        if (!('text' in message)) return
        await verifyRuntimeWorkspace(sessionId, launch)
        if (!side.runtime || side.closed || (current && !current())) throw ApiError.conflict('Side chat has closed')
        const context = side.runtime.context
        side.runtime.context = undefined
        side.started = true
        return context
      }
      const base = { sessionId, cwd: launch.workDir, timestamp: new Date().toISOString(), isSidechain: false }
      if ('text' in message) {
        if (native) {
          if ((history?.prepared && history.prepared !== message.uuid) ||
              (history?.tracked && history.last && !terminalDelivery(history.last.state))) throw new NativeHistoryMismatchError()
          await verifyNativeWorkspace(launch.workDir)
          if (message.content || !message.text.trim()) throw ApiError.conflict('Native runtime requires plain text')
          if (!message.uuid || (history?.prepared !== message.uuid && launch.transcriptMessageCount &&
              await this.getSessionMessageCwd(sessionId, message.uuid))) {
            throw ApiError.conflict('Missing or duplicate native input identity')
          }
        }
        await verifyRuntimeWorkspace(sessionId, launch)
        // The first non-inherited user record consumes the seed, even if the
        // process subsequently exits or the turn is interrupted after output.
        const tail = launch.runtimeTail
        const seed = tail?.inherited ? await readRuntimeHistory(launch.filePath, sessionId, tail.uuid) : undefined
        if (current && !current()) throw ApiError.conflict('Stopped before runtime admission')
        if (seed && !this.shouldPersistSession()) throw ApiError.conflict('Cannot checkpoint inherited history')
        await this.appendJsonlEntry(launch.filePath, {
          ...base, type: 'user', uuid: message.uuid, parentUuid: tail?.uuid ?? null,
          message: { role: 'user', content: message.content ?? message.text },
        }, undefined, current, expectedVersion)
        this.invalidateSessionListCache()
        return seed?.text
      } else if (message.compactBoundary && !message.blocks.length && !message.usage) {
        await verifyRuntimeWorkspace(sessionId, launch)
        const compactMetadata = {
          trigger: 'manual',
          ...(message.compactBoundary.preTokens !== undefined && message.compactBoundary.preTokens > 0
            ? { preTokens: message.compactBoundary.preTokens } : {}),
          ...(message.compactBoundary.contextUsed !== undefined ? { contextUsed: message.compactBoundary.contextUsed } : {}),
          ...(message.compactBoundary.contextSize !== undefined ? { contextSize: message.compactBoundary.contextSize } : {}),
        }
        const boundaryEntry = {
          ...base, type: 'system', subtype: 'compact_boundary',
          uuid: crypto.randomUUID(), parentUuid: message.parentUuid ?? launch.runtimeTail?.uuid ?? null,
          level: 'info', content: 'Conversation compacted',
          message: { role: 'system', content: 'Conversation compacted' },
          compactMetadata,
          compact_metadata: { trigger: 'manual', ...(typeof compactMetadata.preTokens === 'number' ? { pre_tokens: compactMetadata.preTokens } : {}) },
        }
        await this.appendJsonlEntry(launch.filePath, boundaryEntry)
        // Persist post-compact usage in the same record so an offline reload or
        // an inspection before the next turn never falls back to pre-compact usage.
        await this.appendJsonlEntry(launch.filePath, {
          ...base, type: 'runtime-usage', uuid: crypto.randomUUID(),
          runtimeUsage: runtimeUsageRecord.parse({
            nativeSessionId: owner.nativeSessionId,
            ...(message.compactBoundary.contextUsed !== undefined ? { contextUsed: message.compactBoundary.contextUsed } : {}),
            ...(message.compactBoundary.contextSize !== undefined ? { contextSize: message.compactBoundary.contextSize } : {}),
            usageUpdatedAt: Date.now(),
          }),
        })
      } else {
        let parentUuid = message.parentUuid ?? launch.runtimeTail?.uuid ?? null
        const entries: RawEntry[] = message.blocks.map(({ uuid, parentToolUseId, ...block }) => {
          if (block.type === 'guide') {
            const entry = { ...base, type: 'user', uuid, parentUuid, message: { role: 'user', content: block.content } }
            parentUuid = uuid
            return entry
          }
          const role = block.type === 'tool_result' ? 'user' : 'assistant'
          const entry = {
            ...base, type: role, uuid, parentUuid,
            ...(parentToolUseId && { parent_tool_use_id: parentToolUseId }),
          }
          parentUuid = uuid
          if (block.type === 'tool_result') {
            const { sourceToolAssistantUUID, ...result } = block
            return {
              ...entry, ...toolResultSource(sourceToolAssistantUUID),
              message: { role, content: [result] },
            }
          }
          return { ...entry, message: { role, type: 'message', id: uuid, content: [block] } }
        })
        if (message.usage) {
          // Keep cumulative ACP totals out of message.usage, which is billed per request.
          const usage = runtimeUsageRecord.parse({ ...message.usage, nativeSessionId: owner.nativeSessionId })
          const last = entries.at(-1)
          if (last) last.runtimeUsage = usage
          else entries.push({ ...base, type: 'runtime-usage', runtimeUsage: usage })
        }
        const records: Record<string, unknown>[] = entries
        if (message.fileHistory) {
          if (!this.shouldPersistSession()) throw ApiError.conflict('File history requires persistence')
          records.push({ ...base, type: 'file-history-snapshot', messageId: message.fileHistory.messageId, snapshot: message.fileHistory })
        }
        if (records.length) await this.appendJsonlEntry(launch.filePath, records, undefined, current, expectedVersion)
      }
      this.invalidateSessionListCache()
      return undefined
    })
  }

  async appendSessionMetadata(
    sessionId: string,
    metadata: RuntimeModes & {
      workDir: string
      cliRuntimeId?: ClaudeCodeRuntimeId
      executionBinding?: SessionExecutionBinding
      customTitle?: string | null
      additionalDirectories?: string[]
      repository?: PreparedSessionWorkspace['repository']
      permissionMode?: string
      runtimeProviderId?: string | null
      runtimePreserveProvider?: boolean
      runtimeAccountRevision?: string
      runtimeModelId?: string
      effortLevel?: string
    },
    expectedRuntime?: Pick<SessionLaunchInfo, 'workDir' | 'executionBinding' | 'transcriptMessageCount' | 'repository' | typeof runtimeTranscriptVersion> & {
      currentOwner?: () => boolean
      openingCurrent?: () => boolean
      nativeOwner?: RuntimeSession
    },
    source?: 'prewarm',
  ): Promise<void> {
    return this.withMetadataMutation(sessionId, async () => {
      if (expectedRuntime?.openingCurrent && !expectedRuntime.openingCurrent()) throw ApiError.conflict('Runtime installation changed')
      const requested = metadata.executionBinding
      const native = requested?.driverId === 'dsh-native'
      if (native && !ownsNativeBinding(sessionId, expectedRuntime?.nativeOwner, requested)) {
        throw ApiError.conflict('Native binding requires a verified runtime')
      }
      if (isSideChatId(sessionId)) {
        const side = getSideChat(sessionId)
        if (expectedRuntime && (!side?.runtime || side.closed ||
            (expectedRuntime.currentOwner ? !expectedRuntime.currentOwner() : side.started) ||
            metadata.executionBinding?.driverId !== 'antigravity-acp' ||
            !isDeepStrictEqual(expectedRuntime.executionBinding, side.launchInfo.executionBinding))) {
          throw ApiError.conflict('Side chat cannot claim this runtime binding')
        }
        if (side && !side.closed) {
          const selection = updateExecutionBinding(side.cliSessionId, metadata.workDir, side.launchInfo, metadata)
          Object.assign(side.launchInfo, metadata, {
            ...resolveLaunchProvider(metadata, side.launchInfo),
            cliRuntimeId: selection.cliRuntimeId,
            executionBinding: selection.executionBinding,
            effortLevel: resolveSessionEffortLevel(metadata, side.launchInfo.effortLevel),
            ...resolveSessionModes(metadata, side.launchInfo),
          })
        }
        return
      }
      const persist = this.shouldPersistSession()
      const storedInfo = await this.getSessionLaunchInfo(sessionId)
      const version = storedInfo?.[runtimeTranscriptVersion]
      if (native && (!persist || !this.shouldPersistSession() || !version || version !== expectedRuntime?.[runtimeTranscriptVersion])) {
        throw ApiError.conflict('Native runtime binding requires the original persisted session')
      }
      // A clear can replace an empty transcript without changing its message count.
      if (expectedRuntime) {
        if (!storedInfo || storedInfo.workDir !== expectedRuntime.workDir || storedInfo.cliRuntimeId ||
            (expectedRuntime.currentOwner ? !expectedRuntime.currentOwner()
              : storedInfo.transcriptMessageCount !== expectedRuntime.transcriptMessageCount) ||
            !isDeepStrictEqual(storedInfo.repository, expectedRuntime.repository) ||
            !isDeepStrictEqual(storedInfo.executionBinding, expectedRuntime.executionBinding)) {
          throw ApiError.conflict('Session binding changed during runtime startup')
        }
        if (expectedRuntime.executionBinding?.nativeSessionId && !expectedRuntime.currentOwner) {
          const recovery = expectedRuntime.nativeOwner?.nativeRecovery
          if (!native || !version) return
          const history = storedInfo[nativeHistory]
          if (!history) throw new NativeHistoryMismatchError()
          const { last, staged } = history
          if (staged) {
            // The original worker has verified the prefix. A guarded input without
            // its dispatch record could not have been passed to host.send.
            if (storedInfo.runtimeTail?.uuid !== staged || last?.messageUuid !== recovery?.messageUuid ||
                last?.state !== recovery?.outcome || recovery?.missingText) throw new NativeHistoryMismatchError()
            await this.appendJsonlEntry(storedInfo.filePath, {
              type: 'native-delivery', schemaVersion: 1, nativeSessionId: requested.nativeSessionId,
              messageUuid: staged, state: 'not_sent', timestamp: new Date().toISOString(),
            }, undefined, expectedRuntime.openingCurrent, version)
            return
          }
          if (!recovery) return
          const { messageUuid, outcome, missingText } = recovery
          if (!last || last.messageUuid !== messageUuid || (missingText && outcome !== 'completed')) {
            throw new NativeHistoryMismatchError()
          }
          if (terminalDelivery(last.state)) {
            if (last.state !== outcome || missingText) throw new NativeHistoryMismatchError()
            return
          }
          // The worker verified the entire input sequence and the saved reply prefix.
          // Append under the same version check as the binding, before publishing the session.
          const timestamp = new Date().toISOString()
          const entries: Record<string, unknown>[] = []
          if (missingText) {
            const uuid = crypto.randomUUID()
            const sessionUsage = expectedRuntime.nativeOwner?.snapshot?.sessionUsage
            entries.push({
              type: 'assistant', sessionId, cwd: storedInfo.workDir, timestamp, isSidechain: false,
              uuid, parentUuid: storedInfo.runtimeTail?.uuid,
              message: { role: 'assistant', type: 'message', id: uuid, content: [{ type: 'text', text: missingText }] },
              ...(sessionUsage && { runtimeUsage: runtimeUsageRecord.parse({ nativeSessionId: requested.nativeSessionId, sessionUsage }) }),
            })
          }
          entries.push({
            type: 'native-delivery', schemaVersion: 1, nativeSessionId: requested.nativeSessionId,
            messageUuid, state: outcome, recovered: true, timestamp,
          })
          await this.appendJsonlEntry(storedInfo.filePath, entries, undefined, expectedRuntime.openingCurrent, version)
          this.invalidateSessionListCache()
          return
        }
      }
      let additionalDirectories = normalizeAdditionalDirectories(metadata.additionalDirectories ?? storedInfo?.additionalDirectories)
      if (storedInfo?.agentProfile === 'lean' && metadata.permissionMode === 'plan') throw new Error('Plan mode is unavailable in lean sessions. Choose another permission mode.')
      if (storedInfo && !this.knownSessions.has(this.memorySessionKey(sessionId))) {
        this.knownSessions.set(this.memorySessionKey(sessionId), null)
      }
      const workDir = normalizeDriveRootPathForPlatform(metadata.workDir)
      const selection = updateExecutionBinding(sessionId, workDir, storedInfo, metadata)
      const binding = selection.executionBinding
      if (binding?.driverId === 'dsh-native' &&
          ((metadata.runtimeProviderId !== undefined && metadata.runtimeProviderId !== binding.providerId) ||
           (metadata.runtimeModelId !== undefined && metadata.runtimeModelId !== binding.modelId))) {
        throw ApiError.conflict('Model selection conflicts with the native runtime binding')
      }
      const key = this.memorySessionKey(sessionId)
      const prewarm = source === 'prewarm' && !expectedRuntime && !binding && !metadata.customTitle &&
        !metadata.repository && storedInfo?.workDir === workDir && !storedInfo.customTitle &&
        !storedInfo.repository && storedInfo.transcriptMessageCount === 0 &&
        isDeepStrictEqual(additionalDirectories, storedInfo.additionalDirectories ?? [])
      if (!prewarm) {
        this.claimPlaceholder(sessionId)
      } else if (metadata.permissionMode && metadata.permissionMode !== (storedInfo.permissionMode ?? 'default')) {
        this.spendCreation(this.knownSessions.get(key))
      }
      const projectDir = this.sanitizePath(workDir)
      const previousInfo = storedInfo ?? (!persist && this.hasSessionLifetime(sessionId) ? {
        filePath: path.join(this.getProjectsDir(), projectDir, `${sessionId}.jsonl`),
        projectDir, workDir, transcriptMessageCount: 0, customTitle: null,
      } : null)
      if (previousInfo && (!persist || !this.shouldPersistSession() || this.memoryLaunchInfo.has(this.memorySessionKey(sessionId)))) {
        const normalizedWorkDir = normalizeDriveRootPathForPlatform(metadata.workDir)
        const projectDir = this.sanitizePath(normalizedWorkDir)
        const updated = {
          ...previousInfo,
          ...selection,
          additionalDirectories,
          workDir: normalizedWorkDir, projectDir,
          filePath: path.join(this.getProjectsDir(), projectDir, `${sessionId}.jsonl`),
          ...(metadata.repository ? { repository: metadata.repository } : {}),
          ...(metadata.customTitle ? { customTitle: metadata.customTitle } : {}),
          ...(metadata.permissionMode && VALID_SESSION_PERMISSION_MODES.has(metadata.permissionMode)
            ? { permissionMode: metadata.permissionMode } : {}),
          ...resolveLaunchProvider(metadata, previousInfo),
          ...(metadata.runtimeModelId ? { runtimeModelId: metadata.runtimeModelId } : {}),
          effortLevel: resolveSessionEffortLevel(metadata, previousInfo.effortLevel),
          ...resolveSessionModes(metadata, previousInfo),
        }
        this.setMemoryMetadata(key, updated)
      }
      if (!persist || !this.shouldPersistSession()) {
        if (metadata.customTitle) this.rememberPrivateTitle(sessionId, metadata.customTitle)
        return
      }
      const matches = await this.findSessionFiles(sessionId)
      if (expectedRuntime && !matches.length) throw ApiError.conflict('Session disappeared during runtime binding')
      if (matches.length === 0) return

      let repository = metadata.repository
      if (!repository) {
        for (const match of matches) {
          const candidate = (await this.getMetadataProjection(match.filePath, match.projectDir)).launchInfo.repository
          if (candidate) {
            repository = candidate
            break
          }
        }
      }

      const normalizedWorkDir = normalizeDriveRootPathForPlatform(metadata.workDir)
      const targetProjectDir = this.sanitizePath(normalizedWorkDir)
      const requestedFilePath = path.join(this.getProjectsDir(), targetProjectDir, `${sessionId}.jsonl`)
      // A session has one transcript. Startup can still name the directory it was
      // launched from after the CLI has moved into its worktree and written the
      // conversation there; metadata belongs on that file, not on a second copy.
      // Bound runtimes use the product transcript. Keep the original snapshot and
      // unknown metadata in the same file when binding a new checkout.
      let targetFilePath = storedInfo && (expectedRuntime || usesRuntimeTranscript(binding?.driverId))
        ? storedInfo.filePath : requestedFilePath
      for (const match of matches) {
        if (match.filePath === requestedFilePath) continue
        const entries = await this.readJsonlFile(match.filePath)
        if (this.hasConversationTranscript(entries)) {
          targetFilePath = match.filePath
          break
        }
      }

      // The CLI can create its worktree transcript before system/init arrives.
      // That conversation wins file selection, but its launch snapshot still lives
      // in the placeholder until this write transfers it before placeholder cleanup.
      const target = matches.find((match) => match.filePath === targetFilePath)
      const projection = target ? await this.getMetadataProjection(target.filePath, target.projectDir) : undefined
      const targetLaunchInfo = projection?.launchInfo
      const providerNeedsTransfer = storedInfo?.runtimePreserveProvider === true &&
        targetLaunchInfo?.runtimePreserveProvider === undefined &&
        (targetLaunchInfo?.runtimeProviderId === undefined || targetLaunchInfo.runtimeProviderId === storedInfo.runtimeProviderId) &&
        (metadata.runtimeProviderId === undefined || metadata.runtimeProviderId === storedInfo.runtimeProviderId)
      if (providerNeedsTransfer) {
        metadata = {
          ...metadata,
          runtimeProviderId: storedInfo.runtimeProviderId,
          runtimeModelId: metadata.runtimeModelId ?? storedInfo.runtimeModelId,
          runtimePreserveProvider: metadata.runtimePreserveProvider ?? true,
          runtimeAccountRevision: metadata.runtimeAccountRevision ?? storedInfo.runtimeAccountRevision,
        }
      }
      const { cliRuntimeId } = selection
      const targetSelection = targetLaunchInfo && readExecutionBinding(
        sessionId, targetLaunchInfo.workDir, targetLaunchInfo.cliRuntimeId, projection?.rawExecutionBinding,
      )
      const runtimeNeedsTransfer = !isDeepStrictEqual(selection.executionBinding, targetSelection?.executionBinding)
      const expertise = projection?.rawExpertise === undefined
        ? await this.placeholderExpertise(matches, targetFilePath) : undefined
      const targetDirectories = targetLaunchInfo?.additionalDirectories
      let scopeNeedsTransfer = metadata.additionalDirectories !== undefined && targetDirectories === undefined
      if (metadata.additionalDirectories === undefined) {
        if (targetDirectories !== undefined) {
          additionalDirectories = [...targetDirectories]
        } else {
          for (const match of matches) {
            const candidate = (await this.getMetadataProjection(match.filePath, match.projectDir)).launchInfo.additionalDirectories
            if (candidate !== undefined) {
              additionalDirectories = [...candidate]
              scopeNeedsTransfer = true
              break
            }
          }
        }
      }

      // Startup names the directory the session was launched from, so a
      // collaboration title can land on that placeholder. Once the conversation
      // lives in another transcript, keep the title with the file that survives
      // placeholder cleanup instead of letting the only copy be deleted.
      let customTitle = metadata.customTitle ?? null
      if (!customTitle) {
        const target = matches.find((match) => match.filePath === targetFilePath)
        const targetTitle = target
          ? (await this.getMetadataProjection(target.filePath, target.projectDir)).customTitle
          : null
        if (!targetTitle) {
          for (const match of matches) {
            if (match.filePath === targetFilePath) continue
            const title = (await this.getMetadataProjection(match.filePath, match.projectDir)).customTitle
            if (title) {
              customTitle = title
              break
            }
          }
        }
      }

      if (!scopeNeedsTransfer && !runtimeNeedsTransfer && !providerNeedsTransfer && expertise === undefined && !customTitle && !this.memoryLaunchInfo.has(this.memorySessionKey(sessionId))) {
        if (this.metadataMatchesLaunchInfo(previousInfo, {
          ...metadata,
          cliRuntimeId,
          additionalDirectories,
          workDir: normalizedWorkDir,
          repository,
        })) {
          return
        }
      }

      if (!target) await fs.mkdir(path.dirname(targetFilePath), { recursive: true })
      if ((expectedRuntime?.currentOwner && !expectedRuntime.currentOwner()) ||
          (expectedRuntime?.openingCurrent && !expectedRuntime.openingCurrent())) {
        throw ApiError.conflict('Runtime changed during configuration')
      }

      await this.appendMetadataEntry(key, targetFilePath, {
        workDir: normalizedWorkDir,
        additionalDirectories,
        ...selection,
        agentProfile: storedInfo?.agentProfile ?? 'standard',
        ...(expertise !== undefined && { expertise }),
        repository,
        ...(metadata.permissionMode && VALID_SESSION_PERMISSION_MODES.has(metadata.permissionMode)
          ? { permissionMode: metadata.permissionMode }
          : {}),
        ...(metadata.runtimeProviderId !== undefined
          ? { runtimeProviderId: metadata.runtimeProviderId }
          : {}),
        ...(typeof metadata.runtimePreserveProvider === 'boolean' && { runtimePreserveProvider: metadata.runtimePreserveProvider }),
        ...(metadata.runtimePreserveProvider !== false && metadata.runtimeAccountRevision && {
          runtimeAccountRevision: metadata.runtimeAccountRevision,
        }),
        ...(metadata.runtimeModelId ? { runtimeModelId: metadata.runtimeModelId } : {}),
        ...(metadata.effortLevel && VALID_SESSION_EFFORT_LEVELS.has(metadata.effortLevel)
          ? { effortLevel: metadata.effortLevel }
          : {}),
        ...readRuntimeModes(metadata),
      }, native ? { current: expectedRuntime?.openingCurrent, expectedVersion: version } : { relocating: !target })

      if (customTitle && this.canPersistTitle(sessionId, customTitle)) {
        await this.appendJsonlEntry(targetFilePath, {
          type: 'custom-title',
          customTitle,
          timestamp: new Date().toISOString(),
        })
        this.syncIndexedSessionTitle(sessionId, customTitle)
      }
      this.invalidateSessionListCache()
    })
  }

  async deletePlaceholderSessionFiles(
    sessionId: string,
    keepWorkDir: string,
  ): Promise<number> {
    return this.withMetadataMutation(sessionId, async () => {
      if (!this.isValidSessionId(sessionId)) return 0

      const projectsDir = this.getProjectsDir()
      let projectDirs: import('node:fs').Dirent[]
      try {
        projectDirs = await fs.readdir(projectsDir, { withFileTypes: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw err
      }

      const keepProjectDir = this.sanitizePath(normalizeDriveRootPathForPlatform(keepWorkDir))
      // Windows and default macOS volumes are case-insensitive: `D--repo` and
      // `d--repo` are one folder, and readdir reports whichever spelling created
      // it. Compare file identity so the CLI's own transcript, still metadata-only
      // when init arrives, is never mistaken for a stray placeholder.
      const keepFile = await statFileIdentity(path.join(projectsDir, keepProjectDir, `${sessionId}.jsonl`))
      let removed = 0
      for (const projectDir of projectDirs) {
        if (!projectDir.isDirectory()) continue
        if (projectDir.name === keepProjectDir) continue
        const filePath = path.join(projectsDir, projectDir.name, `${sessionId}.jsonl`)
        const entries = await this.readJsonlFile(filePath)
        if (entries.length === 0) continue

        if (this.hasConversationTranscript(entries)) continue
        // A prewarmed CLI may deliver init after a different runtime has claimed the placeholder.
        if (entries.some(entry => {
          if (entry.type !== 'session-meta' || entry.executionBinding === undefined) return false
          const binding = entry.executionBinding as Partial<SessionExecutionBinding> | null
          return binding?.schemaVersion !== 1 || binding.driverId !== 'legacy-echoflow-runtime'
        })) continue
        if (keepFile && isSameFileIdentity(keepFile, await statFileIdentity(filePath))) continue

        await fs.rm(filePath, { force: true })
        removed += 1
      }
      if (removed > 0) this.invalidateSessionListCache()
      return removed
    })
  }

  async getRewindSource(sessionId: string, beforeStop?: TranscriptSource): Promise<TranscriptSource> {
    const source = await this.mutationSource(sessionId, beforeStop?.scope ?? this.getConfigDir())
    if (!source) throw ApiError.notFound(`Session not found: ${sessionId}`)
    // Shutdown may finish appending a turn, but only on the selected original.
    if (beforeStop && (source.filePath !== beforeStop.filePath || !isSameFileIdentity(source.version, beforeStop.version) ||
        source.version.birthtimeNs !== beforeStop.version.birthtimeNs)) {
      throw ApiError.conflict('Session changed while stopping the runtime')
    }
    this.mutationArchive(source.scope)
    return source
  }

  assertRewindSource(source: TranscriptSource): void {
    this.mutationArchive(source.scope)
    this.assertCurrentTranscript(source, 'rewind')
  }

  async trimSessionMessagesFrom(
    sessionId: string,
    startMessageId: string,
    options: TrimSessionOptions = {},
  ): Promise<TrimSessionResult> {
    const scope = this.getConfigDir()
    return this.withMetadataMutation(sessionId, async () => {
      options.signal?.throwIfAborted()
      if (scope !== this.getConfigDir()) throw ApiError.conflict('Session storage changed; retry')
      const source = await this.getRewindSource(sessionId, options.expected)
      if (options.expected) this.assertRewindSource(options.expected)
      return this.trimSessionUnderLock(source, startMessageId, options)
    })
  }

  private taskOwnersForTrim(messages: MessageEntry[], removedIds: Set<string>) {
    const root = messages.filter(message => !message.isSidechain && !message.parentToolUseId)
    const calls = new Set<string>()
    const retainedCalls = new Set<string>()
    const unresolvedRetainedCalls = new Set<string>()
    const agents = new Set<string>()
    const retainedAgents = new Set<string>()
    const tasks = new Map<string, Set<string>>()
    const addTask = (toolUseId: string, task: string) => {
      const existing = tasks.get(toolUseId)
      if (existing) existing.add(task)
      else tasks.set(toolUseId, new Set([task]))
    }
    let retainedAgentCalls = false
    // Match before splitting the transcript: a result after the cut may
    // belong to an earlier launch, even when a later call reused its id.
    for (const { messageId, toolUseId, agentId } of this.extractAgentResultLinks(root)) {
      if (!removedIds.has(messageId)) {
        retainedAgentCalls = true
        if (agentId) retainedAgents.add(agentId)
        else unresolvedRetainedCalls.add(toolUseId)
      } else if (agentId) {
        agents.add(agentId)
        addTask(toolUseId, agentId)
      }
    }
    for (const message of root) {
      if (!Array.isArray(message.content)) continue
      const removed = removedIds.has(message.id)
      if (message.type === 'tool_use') {
        for (const block of message.content as ContentBlock[]) {
          if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
          if (removed) calls.add(block.id)
          else {
            retainedCalls.add(block.id)
            if (block.name !== 'Agent' && block.name !== 'Task') unresolvedRetainedCalls.add(block.id)
          }
        }
      } else if (removed && message.type === 'tool_result' && message.toolUseResult && typeof message.toolUseResult === 'object') {
        const result = message.toolUseResult as Record<string, unknown>
        const task = result.backgroundTaskId
        const results = message.content.filter(block => block?.type === 'tool_result')
        if (typeof task === 'string' && results.length === 1 && !results[0].is_error && typeof results[0].tool_use_id === 'string') {
          addTask(results[0].tool_use_id, task)
        }
      }
    }
    for (const id of retainedCalls) calls.delete(id)
    for (const id of unresolvedRetainedCalls) tasks.delete(id)
    for (const id of retainedAgents) agents.delete(id)
    return { calls, agents, tasks, retainedAgentCalls }
  }

  private async trimSessionUnderLock(
    found: TranscriptSource,
    startMessageId: string,
    { signal, beforeCommit }: TrimSessionOptions,
  ): Promise<TrimSessionResult> {
    const { sessionId } = found
    const trimLineNumbers: number[] = []
    const { entries } = await this.readJsonlFileWithDiagnostics(found.filePath, { signal, trimLineNumbers })
    const activeMessages = this.entriesToMessages(entries, sessionId)
    const startIndex = activeMessages.findIndex((message) => message.id === startMessageId)
    const targetRow = entries.findLastIndex(entry => entry.uuid === startMessageId)

    if (startIndex < 0 || targetRow < 0) {
      throw ApiError.badRequest(`Message not found in active session chain: ${startMessageId}`)
    }

    const removedMessageIds = activeMessages
      .slice(startIndex)
      .map((message) => message.id)
    const remainingMessageIds = new Set(
      activeMessages
        .slice(0, startIndex)
        .map((message) => message.id),
    )
    // The visible messages are not the whole chain: entries the history view
    // hides (isMeta skill prompts, the "No response requested." sentinel a
    // resumed CLI writes) still sit in the parentUuid chain. Dropping them
    // strands every later message, and --resume then loses all history above
    // the gap. Keep everything the rewind target was built on.
    const entriesByUuid = new Map(
      entries.flatMap((entry) => typeof entry.uuid === 'string' ? [[entry.uuid, entry] as const] : []),
    )
    const parentOf = (entry: RawEntry | undefined) =>
      entry && entriesByUuid.get(entry.parentUuid ?? entry.logicalParentUuid ?? '')
    const visited = new Set<string>()
    for (
      let ancestor = parentOf(entriesByUuid.get(startMessageId));
      ancestor?.uuid && !visited.has(ancestor.uuid);
      ancestor = parentOf(ancestor)
    ) {
      visited.add(ancestor.uuid)
      remainingMessageIds.add(ancestor.uuid)
    }

    if (removedMessageIds.length === 0) {
      return { removedCount: 0, removedMessageIds: [] }
    }

    const removedIds = new Set(removedMessageIds)
    // Notifications can arrive several turns late. Only discard a notice
    // when its originating call or agent belongs exclusively to the cut.
    const removed = this.taskOwnersForTrim(activeMessages, removedIds)
    const kept = (entry: RawEntry, index: number): boolean => {
      // Resume replays these records even when their parent was removed.
      // Session settings, titles and unrecognized extensions are independent.
      if (index > targetRow && (
        (entry.type === 'system' && (entry.subtype === 'compact_boundary' || entry.snipMetadata !== undefined)) ||
        entry.type === 'marble-origami-commit' || entry.type === 'marble-origami-snapshot' ||
        entry.type === 'last-prompt' || entry.type === 'task-summary'
      )) return false
      if (entry.type === 'attribution-snapshot') return !removedIds.has(entry.messageId ?? '')
      if (entry.type === 'summary' && typeof entry.leafUuid === 'string') return !removedIds.has(entry.leafUuid)
      if (index > targetRow && (entry.type === 'queue-operation' || entry.type === 'attachment' ||
          (entry.type && TASK_NOTIFICATION_ENTRY_TYPES.has(entry.type)))) {
        const [notice] = this.taskNotificationsFromEntries([entry])
        if (notice?.ownerAgentId) {
          if (removed.agents.has(notice.ownerAgentId)) return false
        } else if (notice) {
          // A shared tool id needs an explicit, exclusively discarded agent.
          // Legacy nested notices can also carry a bare root tool id.
          const exclusiveCall = removed.calls.has(notice.toolUseId)
          const tasks = removed.tasks.get(notice.toolUseId)
          const bare = notice.taskId === notice.toolUseId
          if (tasks?.has(notice.taskId) && (exclusiveCall || (!bare && removed.agents.has(notice.taskId)))) return false
          if (exclusiveCall && !removed.retainedAgentCalls && (!tasks || bare)) return false
        }
      }
      if (entry.type === 'file-history-snapshot') {
        // Updates may be keyed by a tool call while the nested snapshot
        // identifies the prompt. Neither may survive removal of its owner.
        return !removedIds.has(entry.snapshot?.messageId ?? '') && !removedIds.has(entry.messageId ?? '')
      }
      if (typeof entry.uuid !== 'string') return true
      if (removedIds.has(entry.uuid)) return false
      if (
        entry.message?.role &&
        (entry.type === 'user' || entry.type === 'assistant' || entry.type === 'system')
      ) {
        return remainingMessageIds.has(entry.uuid)
      }
      return true
    }
    const removedLines = new Set<number>()
    entries.forEach((entry, index) => {
      if (!kept(entry, index)) removedLines.add(trimLineNumbers[index]!)
    })
    const tempFilePath = `${found.filePath}.rewind-${crypto.randomUUID()}.tmp`
    let staged = false
    let committed = false
    const output = createWriteStream(tempFilePath, { flags: 'wx', mode: Number(found.version.mode) })
    output.once('open', () => { staged = true })
    try {
      await pipeline(retainedTranscriptBytes(found.filePath, removedLines, signal), output, { signal })
      await withSessionArchiveLock(found.scope, async () => {
        signal?.throwIfAborted()
        const current = await this.mutationSource(sessionId, found.scope)
        if (current?.filePath !== found.filePath) {
          throw new ApiError(409, 'The session changed. Review the rewind preview again.', 'REWIND_PREVIEW_CHANGED')
        }
        if (!this.shouldPersistSession()) {
          if (beforeCommit) throw ApiError.conflict('History retention changed during rewind.')
          return
        }
        if (beforeCommit) {
          await beforeCommit()
          if (!this.shouldPersistSession()) throw ApiError.conflict('History retention changed during rewind.')
        }
        signal?.throwIfAborted()
        // Checking agent transcripts may yield to another writer. Revalidate
        // the parent and lease synchronously before publishing the trim.
        this.assertRewindSource(found)
        assertHeld()
        renameSync(tempFilePath, found.filePath)
        committed = true
        this.invalidateSessionListCache()
      })
      if (!committed) return { removedCount: 0, removedMessageIds: [] }
    } catch (error) {
      if (!committed) throw error
      // Propagating release failure would roll back the workspace alone.
      console.warn(`[Sessions] Rewound ${sessionId}, but archive lock cleanup failed`)
    } finally {
      if (staged && !committed) await fs.rm(tempFilePath, { force: true })
    }

    return {
      removedCount: removedMessageIds.length,
      removedMessageIds,
    }
  }

  /**
   * Bounded readers only need each tracked path's earliest backup, but every
   * snapshot repeats all files tracked so far. Pass one fixes each message's
   * order and final record (updates replace a message's snapshot in place);
   * pass two keeps, per path, the backup from the earliest message whose final
   * snapshot holds it. Memory follows messages plus paths, not their product.
   * A rewind replaces the transcript by rename, which would shift the line
   * numbers pass one recorded; appends only add lines after them. A result
   * read across a replacement is discarded and read again.
   */
  private async reduceFileHistoryBaselines(filePath: string): Promise<RawEntry[]> {
    const identity = () => fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await identity()
      if (!before) return []
      const baselines = await this.reduceFileHistoryBaselinesOnce(filePath)
      const after = await identity()
      if (after && after.dev === before.dev && after.ino === before.ino && after.size >= before.size) {
        return baselines
      }
    }
    throw new Error('Transcript kept changing while reading file history')
  }

  private async reduceFileHistoryBaselinesOnce(filePath: string): Promise<RawEntry[]> {
    const snapshotMessageIdOf = (entry: RawEntry) =>
      entry.type !== 'file-history-snapshot' || !entry.snapshot
        ? null
        : typeof entry.snapshot.messageId === 'string'
          ? entry.snapshot.messageId
          : typeof entry.messageId === 'string' ? entry.messageId : null
    const orderByMessageId = new Map<string, number>()
    const finalLineByMessageId = new Map<string, number>()
    await this.forEachSnapshotLine(filePath, (entry, lineNumber) => {
      const messageId = snapshotMessageIdOf(entry)
      if (!messageId) return
      if (!orderByMessageId.has(messageId)) orderByMessageId.set(messageId, orderByMessageId.size)
      finalLineByMessageId.set(messageId, lineNumber)
    })

    const earliest = new Map<string, { order: number; backup: unknown }>()
    await this.forEachSnapshotLine(filePath, (entry, lineNumber) => {
      const messageId = snapshotMessageIdOf(entry)
      if (!messageId || finalLineByMessageId.get(messageId) !== lineNumber) return
      const backups = entry.snapshot!.trackedFileBackups
      if (!backups || typeof backups !== 'object' || Array.isArray(backups)) return
      const order = orderByMessageId.get(messageId)!
      for (const [trackingPath, backup] of Object.entries(backups)) {
        const current = earliest.get(trackingPath)
        if (!current || order < current.order) earliest.set(trackingPath, { order, backup })
      }
      if (earliest.size > MAX_FILE_HISTORY_BASELINE_PATHS) {
        throw new ApiError(413, 'File history exceeds its viewing budget', 'HISTORY_WORKSPACE_LIMIT')
      }
    })
    const firstMessageId = orderByMessageId.keys().next().value
    if (earliest.size === 0 || firstMessageId === undefined) return []
    return [{
      type: 'file-history-snapshot',
      snapshot: {
        messageId: firstMessageId,
        trackedFileBackups: Object.fromEntries([...earliest].map(([trackingPath, { backup }]) => [trackingPath, backup])),
      },
    }]
  }

  /** Parses only lines that can hold a snapshot, numbering every line from the start. */
  private async forEachSnapshotLine(
    filePath: string,
    onEntry: (entry: RawEntry, lineNumber: number, line: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const stream = createReadStream(filePath, { encoding: 'utf8' })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    let lineNumber = 0
    try {
      for await (const line of lines) {
        signal?.throwIfAborted()
        lineNumber++
        if (!line.includes('file-history-snapshot')) continue
        let entry: RawEntry
        try {
          entry = JSON.parse(line) as RawEntry
        } catch {
          continue
        }
        onEntry(entry, lineNumber, line)
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    } finally {
      lines.close()
      stream.destroy()
    }
  }

  async getSessionFileHistorySnapshots(
    sessionId: string,
    options: {
      bounded?: boolean
      /** Charge every snapshot kept, since each repeats all tracked files. */
      budget?: TranscriptReadBudget
    } = {},
  ): Promise<FileHistorySnapshot[]> {
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side || side.closed) throw ApiError.notFound('Side chat expired')
      return []
    }
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }

    let entries: RawEntry[]
    if (options.bounded) {
      const stat = await fs.stat(found.filePath, { bigint: true })
      // The transcript is immutable between polls, but its interpreted token budget
    // also depends on editable provider settings and process-level overrides.
    const providers = await this.providerService.listProviders().catch(() => null)
    const contextRevision = createHash('sha256').update(JSON.stringify({
      activeId: providers?.activeId,
      providers: providers?.providers.map(provider => ({
        id: provider.id,
        models: provider.models,
        modelContextWindows: provider.modelContextWindows,
        model1mSupport: provider.model1mSupport,
        autoCompactWindow: provider.autoCompactWindow,
      })),
      env: [
        MODEL_CONTEXT_WINDOWS_ENV_KEY, 'CLAUDE_CODE_DISABLE_1M_CONTEXT',
        'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'USER_TYPE', 'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_AZURE_OPENAI',
      ].map(name => process.env[name] ?? null),
    })).digest('hex')
    const key = `${found.filePath}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${contextRevision}`
      let request = this.uiFileHistoryReads.get(key)
      if (!request) {
        request = withHistoryReadBudget(undefined, () => this.reduceFileHistoryBaselines(found.filePath), 'recovery')
        this.uiFileHistoryReads.set(key, request)
        while (this.uiFileHistoryReads.size > 8) this.uiFileHistoryReads.delete(this.uiFileHistoryReads.keys().next().value!)
      }
      try { entries = await request }
      catch (error) { this.uiFileHistoryReads.delete(key); throw error }
    } else if (options.budget) {
      // The index would materialize every snapshot before it could be charged.
      const budget = options.budget
      entries = []
      await this.forEachSnapshotLine(found.filePath, (entry, _lineNumber, line) => {
        if (entry.type !== 'file-history-snapshot') return
        chargeRetained(budget, line.length)
        entries.push(entry)
      }, budget.signal)
    } else {
      entries = await this.readTargetedJsonlEntries(found, ['file-history-snapshot']) ??
        (await this.readJsonlFileWithDiagnostics(found.filePath, {
          mayContainEntry: (line) => line.includes('file-history-snapshot'),
        })).entries
    }
    const snapshotsByMessageId = new Map<string, FileHistorySnapshot>()

    for (const entry of entries) {
      if (entry.type !== 'file-history-snapshot' || !entry.snapshot) continue

      const snapshotMessageId =
        typeof entry.snapshot.messageId === 'string'
          ? entry.snapshot.messageId
          : typeof entry.messageId === 'string'
            ? entry.messageId
            : null

      if (!snapshotMessageId) continue

      const beforeMapValid = !!entry.snapshot.trackedFileBackups && typeof entry.snapshot.trackedFileBackups === 'object' && !Array.isArray(entry.snapshot.trackedFileBackups)
      snapshotsByMessageId.set(snapshotMessageId, migrateFileHistorySnapshot({
        messageId: snapshotMessageId as FileHistorySnapshot['messageId'],
        trackedFileBackups: beforeMapValid ? entry.snapshot.trackedFileBackups as FileHistorySnapshot['trackedFileBackups'] : {},
        ...(!beforeMapValid ? { [malformedFileHistoryBefore]: true } : {}),
        // A corrupt completion marker must not become a legacy before-only
        // record that can silently fall through to another turn's boundary.
        ...(Object.prototype.hasOwnProperty.call(entry.snapshot, 'completedFileBackups') ? {
          completedFileBackups: entry.snapshot.completedFileBackups && typeof entry.snapshot.completedFileBackups === 'object' && !Array.isArray(entry.snapshot.completedFileBackups)
            ? entry.snapshot.completedFileBackups as FileHistorySnapshot['completedFileBackups']
            : {},
        } : {}),
        timestamp: new Date(
          entry.snapshot.timestamp || entry.timestamp || new Date().toISOString(),
        ),
      }))
    }

    return [...snapshotsByMessageId.values()]
  }

  async appendSessionTaskNotification(
    sessionId: string,
    notification: SessionTaskNotification,
  ): Promise<void> {
    const normalized = this.parsePersistedTaskNotification(
      notification,
      notification.timestamp ?? new Date(this.now()).toISOString(),
    )
    if (!normalized || this.clearingTaskNotificationSessions.has(sessionId)) return
    this.claimPlaceholder(sessionId)
    if (!this.shouldPersistSession()) return

    const epoch = this.taskNotificationMutationEpochs.get(sessionId) ?? 0
    const controller = new AbortController()
    const pending = {
      controller,
      promise: Promise.resolve(),
      notification: normalized,
      persisted: false,
    }
    const write = (async () => {
      const found = await this.findSessionFile(sessionId)
      if (
        !found ||
        controller.signal.aborted ||
        this.clearingTaskNotificationSessions.has(sessionId) ||
        (this.taskNotificationMutationEpochs.get(sessionId) ?? 0) !== epoch
      ) {
        return
      }

      await this.appendJsonlEntry(found.filePath, {
        type: PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE,
        isMeta: true,
        taskNotification: normalized,
        timestamp: normalized.timestamp,
      }, controller.signal)
      pending.persisted = true
      this.invalidateSessionListCache()
    })()
    pending.promise = write

    let writes = this.pendingTaskNotificationWrites.get(sessionId)
    if (!writes) {
      writes = new Set()
      this.pendingTaskNotificationWrites.set(sessionId, writes)
    }
    writes.add(pending)
    try {
      await write
    } finally {
      writes.delete(pending)
      if (writes.size === 0) this.pendingTaskNotificationWrites.delete(sessionId)
    }
  }

  async getSessionTaskNotifications(
    sessionId: string,
  ): Promise<SessionTaskNotification[]> {
    const found = await this.findSessionFile(sessionId)
    if (!found) {
      throw ApiError.notFound(`Session not found: ${sessionId}`)
    }

    const entries = await this.readTargetedJsonlEntries(
      found,
      ['user', 'attachment', 'queue-operation', ...TASK_NOTIFICATION_ENTRY_TYPES],
    ) ?? await this.readJsonlFile(found.filePath)
    return this.taskNotificationsFromEntries(entries)
  }

  private taskNotificationsFromEntries(
    entries: RawEntry[],
  ): SessionTaskNotification[] {
    const notifications = new Map<string, SessionTaskNotification>()
    for (const entry of entries) {
      const notification = entry.type && TASK_NOTIFICATION_ENTRY_TYPES.has(entry.type)
        ? this.parsePersistedTaskNotification(entry.taskNotification, entry.timestamp)
        : entry.message?.role === 'user'
          ? this.parseTaskNotificationContent(entry.message.content, entry.timestamp)
          : this.parseQueuedTaskNotification(entry)
      if (notification) {
        notifications.set(sessionTaskNotificationIdentity(notification), notification)
      }
    }
    return [...notifications.values()]
  }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  private entriesToMessages(entries: RawEntry[], sessionId?: string, skipGoalOutput = false): MessageEntry[] {
    const messages: MessageEntry[] = []
    const goalContext = { skipOutput: skipGoalOutput }
    const entriesByUuid = new Map<string, RawEntry>()
    const parentToolUseIdCache = new Map<string, string | undefined>()

    for (const entry of entries) {
      if (typeof entry.uuid === 'string' && entry.uuid.length > 0) {
        entriesByUuid.set(entry.uuid, entry)
      }
    }

    for (const entry of entries) {
      // Overlapping transcript writes can leave repeated UUIDs on disk. The
      // latest record already owns parent resolution above; project it once
      // too, so history cannot create duplicate desktop message/row identities.
      if (typeof entry.uuid === 'string' && entry.uuid && entriesByUuid.get(entry.uuid) !== entry) continue

      // Interactive transcripts store a system message. Headless saves are
      // metadata, since they can arrive after the next user prompt.
      if (entry.type === 'memory-saved' || (entry.type === 'system' && entry.subtype === 'memory_saved' && !entry.message)) {
        if (!sessionId || (entry.sessionId !== undefined && entry.sessionId !== sessionId) ||
            entry.isSidechain || entry.forkedFrom || !entry.uuid || !Array.isArray(entry.writtenPaths)) continue
        const writtenPaths = entry.writtenPaths.filter((path): path is string => typeof path === 'string' && Boolean(path.trim()))
        if (!writtenPaths.length) continue
        messages.push({
          id: entry.uuid, type: 'system', timestamp: entry.timestamp ?? new Date().toISOString(),
          content: {
            subtype: 'memory_saved', writtenPaths,
            ...(entry.verb === 'Improved' && { verb: entry.verb }),
            ...(typeof entry.teamCount === 'number' && Number.isSafeInteger(entry.teamCount) &&
              entry.teamCount >= 0 && { teamCount: entry.teamCount }),
          },
        })
        continue
      }

      const goalLocalCommandMessage = this.goalLocalCommandEntryToMessage(entry, goalContext)
      if (goalLocalCommandMessage) {
        messages.push(goalLocalCommandMessage)
        continue
      }

      // Only process transcript entries (user / assistant / system with messages)
      if (!entry.message?.role) continue

      // Checked before the isMeta skip: the batch of settled agents is isMeta.
      const backgroundContinue = this.backgroundContinueEntryToMessage(entry)
      if (backgroundContinue) {
        messages.push(backgroundContinue)
        continue
      }

      // Skip meta entries (CLI internal bookkeeping). Collaboration deliveries
      // are the exception: the isMeta prompt carries a real cross-session
      // message that must render as an ordinary user-position bubble.
      if (entry.isMeta && !parseSessionCollaborationEnvelope(entry.message.content)) continue

      // Anything else hidden here is system plumbing. What the assistant does in
      // response to a projected notification is ordinary conversation, so it is
      // never dropped with it.
      if (this.shouldHideTranscriptEntry(entry)) continue

      // Skip non-transcript entry types
      const entryType = entry.type
      if (
        entryType !== 'user' &&
        entryType !== 'assistant' &&
        entryType !== 'system'
      ) {
        continue
      }

      const parentToolUseId = this.resolveParentToolUseId(
        entry,
        entriesByUuid,
        parentToolUseIdCache,
      )
      const msg = this.entryToMessage(entry, parentToolUseId)
      if (msg) {
        messages.push(msg)
      }
    }
    return messages
  }

  private async pathExists(targetPath: string | null): Promise<boolean> {
    if (!targetPath) return false

    try {
      const stat = await fs.stat(targetPath)
      return stat.isDirectory()
    } catch {
      return false
    }
  }

  private createCachedPathExists(): (targetPath: string | null) => Promise<boolean> {
    const cache = new Map<string, Promise<boolean>>()
    return (targetPath) => {
      if (!targetPath) return Promise.resolve(false)
      const key = targetPath.normalize('NFC')
      const cached = cache.get(key)
      if (cached) return cached
      const pending = this.pathExists(targetPath)
      cache.set(key, pending)
      return pending
    }
  }

  private async resolveWorkspaceAvailability({
    workDir,
    projectRoot,
    worktreeSession,
    repository,
    pathExists = (targetPath: string | null) => this.pathExists(targetPath),
  }: {
    workDir: string | null
    projectRoot: string | null
    worktreeSession?: PersistedWorktreeSession | null
    repository?: PreparedSessionWorkspace['repository']
    pathExists?: (targetPath: string | null) => Promise<boolean>
  }): Promise<{ workDirExists: boolean; workspaceState: SessionWorkspaceState }> {
    const workDirExists = await pathExists(workDir)
    if (workDirExists) {
      return { workDirExists: true, workspaceState: 'available' }
    }

    const projectRootIsDifferent = !this.sameWorkspacePath(workDir, projectRoot)
    const projectRootExists = projectRootIsDifferent && await pathExists(projectRoot)
    const removedPersistedWorktree = projectRootExists && this.matchesPersistedWorktree({
      workDir,
      projectRoot,
      worktreeSession,
      repository,
    })

    return {
      workDirExists: false,
      workspaceState: removedPersistedWorktree ? 'worktree_removed' : 'missing',
    }
  }

  private matchesPersistedWorktree({
    workDir,
    projectRoot,
    worktreeSession,
    repository,
  }: {
    workDir: string | null
    projectRoot: string | null
    worktreeSession?: PersistedWorktreeSession | null
    repository?: PreparedSessionWorkspace['repository']
  }): boolean {
    if (!workDir || !projectRoot) return false
    if (this.sameWorkspacePath(workDir, worktreeSession?.worktreePath)) return true
    if (
      repository?.worktree &&
      this.sameWorkspacePath(workDir, repository.worktreePath)
    ) {
      return true
    }

    const normalizedWorkDir = this.normalizeWorkspacePath(workDir)
    const marker = '/.claude/worktrees/'
    const markerIndex = normalizedWorkDir.indexOf(marker)
    if (markerIndex <= 0) return false
    return this.sameWorkspacePath(
      normalizedWorkDir.slice(0, markerIndex),
      projectRoot,
    )
  }

  private sameWorkspacePath(
    left: string | null | undefined,
    right: string | null | undefined,
  ): boolean {
    if (!left || !right) return false
    return this.normalizeWorkspacePath(left) === this.normalizeWorkspacePath(right)
  }

  private normalizeWorkspacePath(targetPath: string): string {
    const normalized = normalizeDriveRootPathForPlatform(targetPath)
      .normalize('NFC')
      .replace(/\\/g, '/')
    const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
    return /^[a-zA-Z]:\//.test(trimmed) || trimmed.startsWith('//') ? trimmed.toLowerCase() : trimmed
  }
}

// Singleton instance for shared use across API handlers
export const sessionService = new SessionService()
