import { randomUUID, type UUID } from 'crypto'
import { linkSync, statSync } from 'node:fs'
import { open, readFile, readdir, stat, unlink } from 'node:fs/promises'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  AttributionSnapshotMessage,
  Entry,
  PersistedWorktreeSession,
  SerializedMessage,
  TranscriptMessage,
} from '../types/logs.js'
import type { SystemCompactBoundaryMessage } from '../types/message.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import { parseJSONL } from './json.js'
import { isCompactBoundaryMessage } from './messages.js'
import { buildConversationChain, isTranscriptMessage, loadTranscriptFile } from './sessionStorage.js'
import { jsonStringify } from './slowOperations.js'
import { escapeRegExp } from './stringUtils.js'

type SessionMetaEntry = {
  type: 'session-meta'
  isMeta?: boolean
  workDir?: string
  repository?: unknown
  timestamp?: string
  [key: string]: unknown
}

type WorktreeStateEntry = {
  type: 'worktree-state'
  sessionId: string
  worktreeSession: PersistedWorktreeSession | null
  [key: string]: unknown
}

type ModeEntry = {
  type: 'mode'
  sessionId: string
  mode: string
  [key: string]: unknown
}

type PrLinkEntry = {
  type: 'pr-link'
  sessionId: string
  prNumber: number
  prUrl: string
  prRepository: string
  timestamp: string
  [key: string]: unknown
}

type FileHistorySnapshotEntry = {
  type: 'file-history-snapshot'
  messageId: string
  snapshot?: {
    messageId?: string
    trackedFileBackups?: Record<string, unknown>
    timestamp?: string
  }
  [key: string]: unknown
}

type ContentReplacementEntry = {
  type: 'content-replacement'
  sessionId: string
  replacements: ContentReplacementRecord[]
  [key: string]: unknown
}

type TranscriptEntry = TranscriptMessage & {
  forkedFrom?: {
    sessionId: string
    messageUuid: UUID
  }
}

type RawEntry =
  | TranscriptEntry
  | SessionMetaEntry
  | WorktreeStateEntry
  | ModeEntry
  | PrLinkEntry
  | FileHistorySnapshotEntry
  | AttributionSnapshotMessage
  | ContentReplacementEntry
  | Record<string, unknown>

export type SessionBranchResult = {
  sessionId: UUID
  title: string
  forkPath: string
  workDir: string | null
  serializedMessages: SerializedMessage[]
  contentReplacementRecords: ContentReplacementRecord[]
}

export type CreateSessionBranchOptions = {
  sourceSessionId: string
  sourceTranscriptPath: string
  title?: string
  targetMessageId?: string
  sourceWorkDir?: string | null
  sourceRepository?: unknown
  sourceWorktreeSession?: PersistedWorktreeSession | null
  /** Recheck the requesting device and cancellation at the publication boundary. */
  assertCurrent?: () => void
  /** Only the session service can supply a validated, independent ACP binding. */
  antigravity?: {
    original: Record<string, unknown>
    child: Record<string, unknown>
  }
}

export class SessionBranchingError extends Error {
  constructor(
    readonly code:
      | 'SOURCE_NOT_FOUND'
      | 'SOURCE_CHANGED'
      | 'UNSUPPORTED_BINDING'
      | 'INVALID_TARGET'
      | 'NO_BRANCHABLE_MESSAGES',
    message: string,
  ) {
    super(message)
    this.name = 'SessionBranchingError'
  }
}

type BranchHistory = {
  chain: TranscriptMessage[]
  replacements: ContentReplacementRecord[]
  cutoff?: number
}

function isTranscriptEntry(entry: RawEntry): entry is TranscriptEntry & { isSynthetic?: boolean } {
  return 'uuid' in entry && typeof entry.uuid === 'string' && isTranscriptMessage(entry as Entry)
}

function isSessionMetaEntry(entry: RawEntry): entry is SessionMetaEntry {
  return entry.type === 'session-meta'
}

function isWorktreeStateEntry(entry: RawEntry): entry is WorktreeStateEntry {
  return entry.type === 'worktree-state'
}

function isModeEntry(entry: RawEntry): entry is ModeEntry {
  return entry.type === 'mode'
}

function isPrLinkEntry(entry: RawEntry): entry is PrLinkEntry {
  return entry.type === 'pr-link'
}

function isFileHistorySnapshotEntry(entry: RawEntry): entry is FileHistorySnapshotEntry {
  return entry.type === 'file-history-snapshot'
}

function isAttributionSnapshotEntry(entry: RawEntry): entry is AttributionSnapshotMessage {
  return entry.type === 'attribution-snapshot'
}

function getSnapshotMessageId(entry: FileHistorySnapshotEntry): string | null {
  if (typeof entry.snapshot?.messageId === 'string') return entry.snapshot.messageId
  if (typeof entry.messageId === 'string') return entry.messageId
  return null
}

function getAttributionMessageId(entry: AttributionSnapshotMessage): string | null {
  return typeof entry.messageId === 'string' ? entry.messageId : null
}

function findLatestActiveLeaf(
  messages: Map<UUID, TranscriptMessage>,
  leafUuids: Set<UUID>,
): TranscriptMessage | undefined {
  let latest: TranscriptMessage | undefined
  let latestTimestamp = -Infinity

  const candidates = leafUuids.size > 0
    ? [...leafUuids]
      .map((uuid) => messages.get(uuid))
      .filter((message): message is TranscriptMessage => !!message)
    : [...messages.values()]

  for (const message of candidates) {
    if (message.isSidechain) continue
    const timestamp = Date.parse(message.timestamp)
    if (timestamp >= latestTimestamp) {
      latest = message
      latestTimestamp = timestamp
    }
  }

  return latest
}

function extractToolResultIds(message: TranscriptMessage): string[] {
  if (message.type !== 'user' || !Array.isArray(message.message.content)) {
    return []
  }

  return message.message.content.flatMap((block) => (
    block.type === 'tool_result' && typeof block.tool_use_id === 'string'
      ? [block.tool_use_id]
      : []
  ))
}

function isSourceEntry(entry: RawEntry, sourceId: string): boolean {
  return !('isSidechain' in entry && entry.isSidechain) &&
    (!('sessionId' in entry) || !entry.sessionId || entry.sessionId === sourceId)
}

function invalidHistory(): never {
  throw new SessionBranchingError('INVALID_TARGET', 'Cannot branch an incomplete or cyclic conversation history')
}

// A retained segment was written before the boundary, with its original parents.
// Only the last boundary at the selected point can splice it into the new chain.
function restoreBranchSegment(
  messages: Map<UUID, TranscriptMessage>,
  boundary: TranscriptEntry & SystemCompactBoundaryMessage,
) {
  const segment = boundary.compactMetadata?.preservedSegment
  // Forks already store the retained rows in chain order. A nested fork
  // inside this segment may legitimately precede its original tail.
  if (segment && boundary.forkedFrom && !messages.has(segment.tailUuid)) return
  const kept = new Set<UUID>()
  if (segment) {
    const { headUuid, tailUuid, anchorUuid } = segment
    let current = messages.get(tailUuid)
    while (current && !kept.has(current.uuid)) {
      kept.add(current.uuid)
      if (current.uuid === headUuid) break
      current = current.parentUuid ? messages.get(current.parentUuid) : undefined
    }
    if (!current || current.uuid !== headUuid || kept.has(anchorUuid) || !messages.has(anchorUuid)) invalidHistory()
    for (const row of messages.values()) {
      if (row.uuid === headUuid) row.parentUuid = anchorUuid
      else if (row.parentUuid === anchorUuid) row.parentUuid = tailUuid
      if (kept.has(row.uuid) && row.type === 'assistant' && row.message.usage) {
        // Pre-compact usage is no longer an estimate of the resumed context.
        row.message.usage = {
          ...row.message.usage,
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }
      }
    }
  }
  for (const uuid of messages.keys()) {
    if (uuid === boundary.uuid) break
    if (!kept.has(uuid)) messages.delete(uuid)
  }
}

// Remove snipped rows before parallel tool recovery. Otherwise an assistant
// that is no longer on the path can bring its off-path siblings back.
function bridgeSnippedRows(messages: Map<UUID, TranscriptMessage>) {
  const skipped = new Map<UUID, UUID | null>()
  for (const row of messages.values()) {
    const snip = (row as { snipMetadata?: { removedUuids?: UUID[] } }).snipMetadata
    if (!Array.isArray(snip?.removedUuids)) continue
    for (const uuid of snip.removedUuids) {
      const removed = messages.get(uuid)
      if (removed) skipped.set(uuid, removed.parentUuid)
    }
  }
  if (!skipped.size) return
  for (const uuid of skipped.keys()) messages.delete(uuid)
  for (const row of messages.values()) {
    if (!row.parentUuid || !skipped.has(row.parentUuid)) continue
    const path = new Set<UUID>()
    while (row.parentUuid && skipped.has(row.parentUuid)) {
      if (path.has(row.parentUuid)) invalidHistory()
      path.add(row.parentUuid)
      row.parentUuid = skipped.get(row.parentUuid)!
    }
    for (const uuid of path) skipped.set(uuid, row.parentUuid)
  }
}

function isMainReplacement(entry: RawEntry | undefined, sourceId: string): entry is ContentReplacementEntry {
  return entry?.type === 'content-replacement' && entry.sessionId === sourceId &&
    !entry.agentId && !entry.isSidechain && Array.isArray(entry.replacements)
}

function buildTargetChain(messages: Map<UUID, TranscriptMessage>, target: TranscriptMessage) {
  // Resume tolerates a missing parent or a cycle by returning a partial walk.
  // Check the entire selected path before making it a permanent new root.
  const ancestors = new Set<UUID>()
  const groupParents = new Map<string, Set<UUID>>()
  let current = target
  while (true) {
    if (ancestors.has(current.uuid)) invalidHistory()
    ancestors.add(current.uuid)
    if (current.type === 'assistant' && current.message.id) {
      const parents = groupParents.get(current.message.id) ?? new Set<UUID>()
      parents.add(current.uuid)
      if (current.parentUuid) parents.add(current.parentUuid)
      groupParents.set(current.message.id, parents)
    }
    if (current.parentUuid === null) break
    const parent = messages.get(current.parentUuid)
    if (!parent) invalidHistory()
    current = parent
  }
  // Provider ids can repeat on independent turns. Permit sibling blocks with
  // a shared parent or chained from another block of the same response.
  for (const row of messages.values()) {
    if (row.type !== 'assistant' || ancestors.has(row.uuid)) continue
    const parents = groupParents.get(row.message.id)
    if (row.parentUuid && parents?.has(row.parentUuid)) parents.add(row.uuid)
    else messages.delete(row.uuid)
  }
  return buildConversationChain(messages, target)
}

function historyAtTarget(entries: RawEntry[], sourceId: string, targetId: string): BranchHistory {
  const messages = new Map<UUID, TranscriptMessage>()
  const progress = new Map<UUID, UUID | null>()
  const replacements: ContentReplacementRecord[] = []
  let previous: UUID | null = null
  let boundary: (TranscriptEntry & SystemCompactBoundaryMessage) | undefined
  let cutoff = -1

  // Use append order, not timestamps. Even retained messages can be older than
  // their new summary, and later writes can replace a UUID or remove it entirely.
  for (const [index, entry] of entries.entries()) {
    if (!isSourceEntry(entry, sourceId)) continue
    if (isMainReplacement(entry, sourceId)) {
      replacements.push(...entry.replacements)
      continue
    }
    if (entry.type === 'progress' && typeof entry.uuid === 'string') {
      const parent = entry.parentUuid === undefined ? previous : entry.parentUuid as UUID | null
      progress.set(entry.uuid as UUID, parent && progress.has(parent) ? progress.get(parent)! : parent)
      continue
    }
    if (!isTranscriptEntry(entry)) continue
    if ((entry.type === 'assistant' || entry.type === 'user') && !entry.message) continue
    // Old writers omitted the field entirely. An explicit null starts a new root.
    if (entry.parentUuid === undefined) entry.parentUuid = isCompactBoundaryMessage(entry) ? null : previous
    if (entry.parentUuid && progress.has(entry.parentUuid)) entry.parentUuid = progress.get(entry.parentUuid)!
    if (isCompactBoundaryMessage(entry)) boundary = entry
    messages.set(entry.uuid, entry)
    previous = entry.uuid
    if (entry.uuid === targetId) {
      cutoff = index
      break
    }
  }

  if (boundary) restoreBranchSegment(messages, boundary)
  bridgeSnippedRows(messages)
  const target = messages.get(targetId as UUID)
  if (!target || (target.type !== 'user' && target.type !== 'assistant')) {
    throw new SessionBranchingError('INVALID_TARGET', 'targetMessageId must reference a main conversation message')
  }
  const chain = buildTargetChain(messages, target)

  // The replacement decision for a tool result can be persisted immediately
  // after it. Do not read decisions made during a later turn.
  const next = entries[cutoff + 1]
  if (isMainReplacement(next, sourceId)) {
    const ids = new Set(extractToolResultIds(target))
    replacements.push(...next.replacements.filter(record => ids.has(record.toolUseId)))
  }
  return { chain, cutoff, replacements }
}

async function readRawEntries(filePath: string): Promise<RawEntry[]> {
  const content = await readFile(filePath)
  return parseJSONL<RawEntry>(content).filter(entry => !!entry && typeof entry === 'object')
}

async function listExistingTitles(projectDirPath: string, assertCurrent?: () => void): Promise<string[]> {
  let dirents: import('fs').Dirent[]
  try {
    dirents = await readdir(projectDirPath, { withFileTypes: true })
  } catch {
    return []
  }

  const titles: string[] = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    assertCurrent?.()
    try {
      const entries = await readRawEntries(path.join(projectDirPath, dirent.name))
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]
        if (
          entry?.type === 'custom-title' &&
          typeof (entry as Record<string, unknown>).customTitle === 'string'
        ) {
          titles.push((entry as Record<string, unknown>).customTitle as string)
          break
        }
      }
    } catch {
      continue
    }
  }

  return titles
}

export function deriveFirstPrompt(
  firstUserMessage: Extract<SerializedMessage, { type: 'user' }> | undefined,
): string {
  const content = firstUserMessage?.message?.content
  if (!content) return 'Branched conversation'
  const raw =
    typeof content === 'string'
      ? content
      : content.find(
          (block): block is { type: 'text'; text: string } =>
            block.type === 'text',
        )?.text
  if (!raw) return 'Branched conversation'
  return (
    raw.replace(/\s+/g, ' ').trim().slice(0, 100) || 'Branched conversation'
  )
}

export async function getUniqueForkName(
  baseName: string,
  projectDirPath: string,
  assertCurrent?: () => void,
): Promise<string> {
  const existingTitles = new Set(
    (await listExistingTitles(projectDirPath, assertCurrent))
      .map((title) => title.trim())
      .filter(Boolean),
  )

  const candidateName = `${baseName} (Branch)`
  if (!existingTitles.has(candidateName)) {
    return candidateName
  }

  const usedNumbers = new Set<number>([1])
  const forkNumberPattern = new RegExp(
    `^${escapeRegExp(baseName)} \\(Branch(?: (\\d+))?\\)$`,
  )

  for (const title of existingTitles) {
    const match = title.match(forkNumberPattern)
    if (!match) continue
    usedNumbers.add(match[1] ? parseInt(match[1], 10) : 1)
  }

  let nextNumber = 2
  while (usedNumbers.has(nextNumber)) {
    nextNumber++
  }
  return `${baseName} (Branch ${nextNumber})`
}

function buildBranchEntries(
  sourceEntries: RawEntry[],
  messages: TranscriptEntry[],
  replacements: ContentReplacementRecord[],
  forkSessionId: UUID,
  { antigravity, sourceSessionId }: CreateSessionBranchOptions,
  cutoff?: number,
): RawEntry[] {
  const positions = new Map<string, number>(messages.map((row, index) => [row.uuid, index]))
  if (cutoff !== undefined) {
    // The fork already has linear parents. An incomplete segment must not
    // instruct the next resume to splice a row outside the child transcript.
    for (const row of messages) {
      if (!isCompactBoundaryMessage(row)) continue
      const segment = row.compactMetadata?.preservedSegment
      if (segment && (!positions.has(segment.headUuid) || !positions.has(segment.tailUuid) || !positions.has(segment.anchorUuid))) {
        delete row.compactMetadata.preservedSegment
      }
    }
  }
  const includedReplacements = new Set(replacements)
  let written = 0
  const entries = sourceEntries.flatMap<RawEntry>((entry, index) => {
    const include = cutoff === undefined || (index <= cutoff && isSourceEntry(entry, sourceSessionId))
    // Keep settings and replacement decisions between the same messages so
    // branching again at an earlier point sees the correct state. A compact
    // or a parallel group may have moved some messages ahead of this row.
    if (cutoff !== undefined && include && isTranscriptEntry(entry)) {
      const position = positions.get(entry.uuid)
      if (position === undefined || position < written) return []
      const batch = messages.slice(written, position + 1)
      written = position + 1
      return batch
    }
    if (cutoff !== undefined && index <= cutoff + 1 && isMainReplacement(entry, sourceSessionId)) {
      const records = entry.replacements.filter(record => includedReplacements.has(record))
      return records.length ? [{ ...entry, sessionId: forkSessionId, replacements: records }] : []
    }
    // Ownership must still be checked across the entire source, including
    // bindings written after the requested point.
    if (isSessionMetaEntry(entry)) {
      const binding = entry.executionBinding
      const meta = cutoff !== undefined && entry.sessionId ? { ...entry, sessionId: forkSessionId } : entry
      if (binding === undefined) return include ? [meta] : []
      if (antigravity && binding && typeof binding === 'object' &&
          'schemaVersion' in binding && binding.schemaVersion === 1 &&
          'driverId' in binding && binding.driverId === 'antigravity-acp') {
        return [{ ...entry, executionBinding: antigravity.child }]
      }
      if (!binding || typeof binding !== 'object' || !('schemaVersion' in binding) || binding.schemaVersion !== 1 ||
          !('driverId' in binding) || binding.driverId !== 'legacy-echoflow-runtime') {
        throw new SessionBranchingError('UNSUPPORTED_BINDING', 'This runtime requires its own session fork operation')
      }
      return include ? [{ ...meta, executionBinding: { ...binding, nativeSessionId: forkSessionId } }] : []
    }

    if (!include) return []
    if (cutoff !== undefined && isWorktreeStateEntry(entry) && entry.worktreeSession === null) {
      return [{ ...entry, sessionId: forkSessionId }]
    }
    if (isWorktreeStateEntry(entry) && entry.worktreeSession) {
      if (antigravity) return []
      return [{
        ...entry,
        sessionId: forkSessionId,
        worktreeSession: {
          ...entry.worktreeSession,
          sessionId: forkSessionId,
        },
      }]
    }

    if (isModeEntry(entry) || isPrLinkEntry(entry)) {
      return [{ ...entry, sessionId: forkSessionId }]
    }

    if (isFileHistorySnapshotEntry(entry) || isAttributionSnapshotEntry(entry)) {
      const messageId = isFileHistorySnapshotEntry(entry) ? getSnapshotMessageId(entry) : getAttributionMessageId(entry)
      if (!messageId || !positions.has(messageId)) return []
      return cutoff !== undefined && 'sessionId' in entry ? [{ ...entry, sessionId: forkSessionId }] : [entry]
    }

    return []
  })
  if (cutoff === undefined) {
    for (const row of messages) entries.push(row)
    if (replacements.length) {
      entries.push({ type: 'content-replacement', sessionId: forkSessionId, replacements })
    }
  }
  return entries
}

function ensureSyntheticSessionMeta(
  preservedMetadataEntries: RawEntry[],
  sourceWorkDir: string | null | undefined,
  sourceRepository: unknown,
): RawEntry[] {
  const hasSessionMeta = preservedMetadataEntries.some(isSessionMetaEntry)
  if (hasSessionMeta || (!sourceWorkDir && sourceRepository === undefined)) {
    return preservedMetadataEntries
  }

  return [{
    type: 'session-meta',
    isMeta: true,
    ...(sourceWorkDir ? { workDir: sourceWorkDir } : {}),
    ...(sourceRepository !== undefined ? { repository: sourceRepository } : {}),
    timestamp: new Date().toISOString(),
  }, ...preservedMetadataEntries]
}

function ensureSyntheticWorktreeState(
  preservedMetadataEntries: RawEntry[],
  forkSessionId: UUID,
  sourceWorktreeSession: PersistedWorktreeSession | null | undefined,
): RawEntry[] {
  const hasWorktreeState = preservedMetadataEntries.some(isWorktreeStateEntry)
  if (hasWorktreeState || !sourceWorktreeSession) {
    return preservedMetadataEntries
  }

  return [{
    type: 'worktree-state',
    sessionId: forkSessionId,
    worktreeSession: {
      ...sourceWorktreeSession,
      sessionId: forkSessionId,
    },
  }, ...preservedMetadataEntries]
}

function antigravityHistory(entries: RawEntry[], sourceId: string, binding: NonNullable<CreateSessionBranchOptions['antigravity']>) {
  const last = entries.findLast(entry => isSessionMetaEntry(entry) && entry.executionBinding !== undefined) as SessionMetaEntry | undefined
  if (!last || !isDeepStrictEqual(last.executionBinding, binding.original) ||
      binding.child.driverId !== 'antigravity-acp' || binding.child.nativeSessionId !== undefined) {
    throw new SessionBranchingError('UNSUPPORTED_BINDING', 'Runtime ownership changed while creating the branch')
  }
  // Older ACP writers started each user turn at a new root. The visible stream is
  // chronological even when consecutive rounds have no parent UUID.
  return entries.filter((entry): entry is TranscriptMessage => {
    if (!isTranscriptEntry(entry) || entry.isSidechain || (entry.sessionId && entry.sessionId !== sourceId)) return false
    if (entry.type === 'system') return entry.subtype === 'compact_boundary'
    if (entry.type !== 'user' && entry.type !== 'assistant') return false
    return !entry.isMeta && !entry.isSynthetic
  })
}

async function selectBranchHistory(entries: RawEntry[], options: CreateSessionBranchOptions): Promise<BranchHistory> {
  const { antigravity, sourceSessionId, sourceTranscriptPath, targetMessageId } = options
  if (antigravity) {
    return { chain: antigravityHistory(entries, sourceSessionId, antigravity), replacements: [] }
  }
  if (targetMessageId) return historyAtTarget(entries, sourceSessionId, targetMessageId)

  // CLI /branch follows the latest active leaf and copies its original records.
  const transcript = await loadTranscriptFile(sourceTranscriptPath, { keepAllLeaves: true })
  const leaf = findLatestActiveLeaf(transcript.messages, transcript.leafUuids)
  const active = leaf ? buildConversationChain(transcript.messages, leaf).filter(row => !row.isSidechain) : []
  const ids = new Set(active.map(row => row.uuid))
  const originals = new Map<UUID, TranscriptMessage>()
  for (const entry of entries) {
    if (isTranscriptEntry(entry) && !entry.isSidechain && ids.has(entry.uuid)) originals.set(entry.uuid, entry)
  }
  return {
    chain: active.flatMap(row => originals.get(row.uuid) ?? []),
    replacements: transcript.contentReplacements.get(sourceSessionId as UUID) ?? [],
  }
}

export async function createSessionBranch(
  options: CreateSessionBranchOptions,
): Promise<SessionBranchResult> {
  const {
    sourceSessionId,
    sourceTranscriptPath,
    title,
    targetMessageId,
    sourceWorkDir,
    sourceRepository,
    sourceWorktreeSession,
    assertCurrent,
  } = options

  assertCurrent?.()
  const projectDirPath = path.dirname(sourceTranscriptPath)
  let source
  let sourceEntries
  try {
    source = await stat(sourceTranscriptPath, { bigint: true })
    sourceEntries = await readRawEntries(sourceTranscriptPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionBranchingError(
        'SOURCE_NOT_FOUND',
        `Session not found: ${sourceSessionId}`,
      )
    }
    throw error
  }
  assertCurrent?.()

  const { chain, cutoff, replacements } = await selectBranchHistory(sourceEntries, options)
  const historical = cutoff !== undefined
  if (chain.length === 0) {
    throw new SessionBranchingError(
      'NO_BRANCHABLE_MESSAGES',
      'No conversation to branch',
    )
  }

  const targetIndex = targetMessageId
    ? chain.findIndex((message) => message.uuid === targetMessageId)
    : chain.length - 1

  if (targetIndex < 0 || (options.antigravity && chain[targetIndex]?.type === 'system')) {
    throw new SessionBranchingError(
      'INVALID_TARGET',
      'targetMessageId must reference a main conversation message in the active chain',
    )
  }

  const branchMessageEntries = chain.slice(0, targetIndex + 1)
  const copiedToolResultIds = new Set(branchMessageEntries.flatMap(extractToolResultIds))
  const contentReplacementRecords = replacements.filter(record => copiedToolResultIds.has(record.toolUseId))

  const forkSessionId = randomUUID() as UUID
  const forkPath = path.join(projectDirPath, `${forkSessionId}.jsonl`)

  const forkedMessages: TranscriptEntry[] = []
  let parentUuid: UUID | null = null

  for (const entry of branchMessageEntries) {
    const forkedEntry: TranscriptEntry = {
      ...entry,
      sessionId: forkSessionId,
      parentUuid,
      isSidechain: false,
      forkedFrom: {
        sessionId: sourceSessionId,
        messageUuid: entry.uuid,
      },
    }

    if (options.antigravity && 'runtimeUsage' in forkedEntry) delete forkedEntry.runtimeUsage
    forkedMessages.push(forkedEntry)
    parentUuid = entry.uuid
  }

  const firstPrompt = deriveFirstPrompt(forkedMessages.find(message => message.type === 'user'))
  const effectiveTitle = await getUniqueForkName(title ?? firstPrompt, projectDirPath, assertCurrent)
  assertCurrent?.()

  let entries = buildBranchEntries(
    sourceEntries,
    forkedMessages,
    contentReplacementRecords,
    forkSessionId,
    options,
    cutoff,
  )
  // Launch info is the latest projection. A later settings or worktree
  // change must not reappear via synthetic metadata for an older fork.
  const useLaunchMeta = !historical || !sourceEntries.some(isSessionMetaEntry)
  const useLaunchWorktree = !options.antigravity && (!historical || !sourceEntries.some(isWorktreeStateEntry))
  const messageCwd = branchMessageEntries.findLast(entry => typeof entry.cwd === 'string')?.cwd
  const workDir = historical
    ? messageCwd ?? (useLaunchMeta ? sourceWorkDir : undefined)
    : sourceWorkDir
  entries = ensureSyntheticSessionMeta(
    entries,
    workDir,
    useLaunchMeta ? sourceRepository : undefined,
  )
  entries = ensureSyntheticWorktreeState(
    entries,
    forkSessionId,
    useLaunchWorktree ? sourceWorktreeSession : undefined,
  )

  entries.push({
    type: 'custom-title',
    sessionId: forkSessionId,
    customTitle: effectiveTitle,
  })

  const content = `${entries.map(entry => jsonStringify(entry)).join('\n')}\n`
  // Only complete transcripts may be discovered by another window or the index.
  const temporary = path.join(projectDirPath, `.branch-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(content, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    assertCurrent?.()
    const current = statSync(sourceTranscriptPath, { bigint: true, throwIfNoEntry: false })
    if (!current || current.dev !== source.dev || current.ino !== source.ino ||
        current.size !== source.size || current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs) {
      throw new SessionBranchingError('SOURCE_CHANGED', 'Session changed while branching. Reload the conversation and try again.')
    }
    linkSync(temporary, forkPath)
  } finally {
    // A cleanup failure after publication must not make the caller create a second fork.
    await unlink(temporary).catch(() => {})
  }

  const launchMeta = historical
    ? entries.findLast((entry): entry is SessionMetaEntry => isSessionMetaEntry(entry) && typeof entry.workDir === 'string')
    : entries.find(isSessionMetaEntry)

  return {
    sessionId: forkSessionId,
    title: effectiveTitle,
    forkPath,
    workDir: launchMeta?.workDir ?? workDir ?? messageCwd ?? null,
    serializedMessages: historical
      ? forkedMessages
      : branchMessageEntries.map(entry => ({ ...entry, sessionId: forkSessionId })),
    contentReplacementRecords,
  }
}
