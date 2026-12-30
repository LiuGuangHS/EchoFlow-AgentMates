import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  handoffFileVersion, handoffLineCount, matchesTicket, maxHandoffHistoryPages,
  type HandoffKey, type HandoffSubmission, type HandoffTarget, type HandoffTicket,
  type PrepareHandoff, type WorkspaceHandoff,
} from '../../shared/workspaceHandoff.js'
import { HISTORY_SCAN_BYTES } from './boundedSessionHistory.js'
import { conversationService } from './conversationService.js'
import { remoteHostIdentity } from './remoteHostDiagnostics.js'
import { pinDirectory, readRuntimeFile, runtimeHistoryScope, type RuntimeDirectory } from './runtimeFileHistoryFiles.js'
import { sessionService } from './sessionService.js'
import { normalizeDriveRootPathForPlatform } from './windowsDrivePath.js'
import { WorkspaceGitReviewService } from './workspaceGitReviewService.js'
import { isProtectedDownloadPath, workspaceTextPreview } from './workspaceService.js'

const lifetime = 5 * 60_000
const capacity = 32

/** A public device or LAN authorization generation, minted by the listener. */
export type HandoffOwner = { signal: AbortSignal; deviceId?: string; expiresAt?: number }

type Session = { workDir: string | null; createdAt: string; archived?: boolean }
type Binding = { owner: HandoffOwner; root: RuntimeDirectory; createdAt: string; generation: number }
type Draft = Binding & { ticket: HandoffTicket }
type Pending = Binding & { item: WorkspaceHandoff; fileVersion?: string }

async function session(id: string): Promise<Session | null> {
  const summary = await sessionService.getSessionSummary(id)
  if (!summary) return null
  const { createdAt, archived } = summary
  const workDir = conversationService.getSessionWorkDir(id) || await sessionService.getSessionWorkDir(id)
  return { createdAt, archived, workDir }
}

async function hasMessage(id: string, messageId: string, signal: AbortSignal) {
  const seen = new Set<string>()
  let cursor: string | undefined
  let sourceVersion: string | undefined
  let scanned = 0
  while (!signal.aborted && seen.size < maxHandoffHistoryPages && scanned < HISTORY_SCAN_BYTES) {
    const { messages, page } = await sessionService.getSessionHistoryPage(id, {
      cursor, signal, projectContext: false, mediaRefs: true,
    })
    sourceVersion ??= page.sourceVersion
    if (signal.aborted || page.sourceVersion !== sourceVersion) return false
    const message = messages.find(row => row.id === messageId)
    if (message) {
      if (message.isSidechain || message.parentToolUseId || message.type === 'system') return false
      const { content } = message
      if (typeof content === 'string') return (message.type === 'user' || message.type === 'assistant') && !!content.trim()
      // Only a sibling text block renders as a chat row. Text nested in a result belongs to the tool.
      return Array.isArray(content) && content.some(block =>
        block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
    }
    if (!page.nextCursor || seen.has(page.nextCursor)) return false
    cursor = page.nextCursor
    seen.add(cursor)
    scanned += page.scannedBytes
  }
  return false
}

async function reviewSnapshot(id: string, root: string) {
  const review = new WorkspaceGitReviewService(async () => root, {
    history: sessionId => sessionService.getSessionFileHistorySnapshots(sessionId, { bounded: true }),
  })
  const revision = await review.getRevision(id, { kind: 'uncommitted' })
  if (revision.state !== 'ok' || !revision.snapshot) return
  return revision.viewRevision ?? revision.snapshot
}

async function fileVersion(root: RuntimeDirectory, target: Extract<HandoffTarget, { kind: 'file' }>) {
  const { path, line } = target
  if (isProtectedDownloadPath(join(root.path, path)) || runtimeHistoryScope(root.path, 'workspace').relativePath(path) !== path) return
  // The bounded reader pins every directory and rejects links, binary data and replaced files.
  const bytes = await readRuntimeFile(root, path)
  if (!bytes) return
  const preview = workspaceTextPreview(bytes)
  if (line > handoffLineCount(preview.content)) return
  const version = preview.version ?? createHash('sha256').update(bytes).digest('hex')
  if (target.version !== undefined && target.version !== version) {
    // Older previews only supplied the displayed text and total byte count.
    if (!preview.truncated || target.version !== await handoffFileVersion(preview.content, bytes.length)) return
  }
  return version
}

/** One instance per running host. No transcript, file contents or credentials are retained. */
export class WorkspaceHandoffService {
  private readonly drafts = new Map<string, Draft>()
  private readonly pending = new Map<string, Pending>()
  private expiry?: ReturnType<typeof setTimeout>
  private hostId?: string
  private generation = 0

  constructor(private readonly deps = { identity: remoteHostIdentity, now: Date.now, session, hasMessage, reviewSnapshot }) {}

  clear() {
    this.generation++
    clearTimeout(this.expiry)
    this.expiry = undefined
    this.drafts.clear()
    this.pending.clear()
  }

  private identity() {
    const id = this.deps.identity()
    if (this.hostId !== id) this.clear()
    this.hostId = id
    return id
  }

  private live(owner: HandoffOwner, expiresAt: number) {
    const now = this.deps.now()
    return !owner.signal.aborted && expiresAt > now && (owner.expiresAt === undefined || owner.expiresAt > now)
  }

  private prune() {
    for (const [id, draft] of this.drafts) {
      if (!this.live(draft.owner, draft.ticket.expiresAt)) this.drafts.delete(id)
    }
    for (const [id, entry] of this.pending) {
      if (!this.live(entry.owner, entry.item.expiresAt)) this.pending.delete(id)
    }
  }

  private scheduleExpiry() {
    clearTimeout(this.expiry)
    const next = Math.min(
      ...Array.from(this.drafts.values(), draft => draft.ticket.expiresAt),
      ...Array.from(this.pending.values(), entry => entry.item.expiresAt),
    )
    if (!Number.isFinite(next)) return
    this.expiry = setTimeout(() => {
      this.prune()
      this.scheduleExpiry()
    }, Math.max(0, next - this.deps.now()))
    this.expiry.unref?.()
  }

  private async binding(sessionId: string) {
    const current = await this.deps.session(sessionId)
    if (!current?.workDir || current.archived) return
    const path = normalizeDriveRootPathForPlatform(current.workDir)
    if (!isAbsolute(path)) return
    const root = await pinDirectory(await realpath(path))
    return { root, createdAt: current.createdAt }
  }

  async prepare(input: PrepareHandoff, owner: HandoffOwner, signal: AbortSignal) {
    this.prune()
    const hostId = this.identity()
    const generation = this.generation
    const binding = await this.binding(input.sessionId)
    if (!binding || signal.aborted || owner.signal.aborted || generation !== this.generation) return
    const snapshot = input.review ? await this.deps.reviewSnapshot(input.sessionId, binding.root.path) : undefined
    if (input.review && !snapshot) return
    const expiresAt = Math.min(this.deps.now() + lifetime, owner.expiresAt ?? Infinity)
    if (signal.aborted || !this.live(owner, expiresAt) || hostId !== this.identity() || generation !== this.generation) return
    if (this.drafts.size >= capacity) this.drafts.delete(this.drafts.keys().next().value!)
    const ticket = { hostId, id: randomUUID(), sessionId: input.sessionId, expiresAt, ...(snapshot && { snapshot }) }
    this.drafts.set(ticket.id, { ticket, owner, generation, ...binding })
    this.scheduleExpiry()
    return ticket
  }

  private async validate(entry: Pending, signal: AbortSignal) {
    const { item, owner, root } = entry
    const { sessionId, target } = item
    const active = () => !signal.aborted && this.live(owner, item.expiresAt) &&
      item.hostId === this.identity() && entry.generation === this.generation
    const bound = async () => {
      const current = await this.binding(sessionId)
      return current?.createdAt === entry.createdAt && current.root.path === root.path &&
        current.root.stats.dev === root.stats.dev && current.root.stats.ino === root.stats.ino
    }
    if (!active() || !await bound()) return false
    if (target.kind === 'session') return active()
    if (target.kind === 'message' && !await this.deps.hasMessage(sessionId, target.messageId, signal)) return false
    if (target.kind === 'review' && target.snapshot !== await this.deps.reviewSnapshot(sessionId, root.path)) return false
    if (target.kind === 'file') {
      const version = await fileVersion(root, target)
      if (!version || (entry.fileVersion && version !== entry.fileVersion)) return false
      if (target.version !== undefined && target.version !== version) {
        // Upgrade a verified legacy preview before publishing it to the desktop.
        entry.item = { ...item, target: { ...target, version } }
      }
      entry.fileVersion = version
    }
    return await bound() && active()
  }

  async submit(input: HandoffSubmission, owner: HandoffOwner, signal: AbortSignal) {
    this.prune()
    const draft = this.drafts.get(input.id)
    if (!draft || draft.owner.signal !== owner.signal || draft.owner.deviceId !== owner.deviceId ||
        !matchesTicket(draft.ticket, input)) return false
    // Consume before awaiting filesystem checks. A duplicate cannot enqueue a second item.
    this.drafts.delete(input.id)
    const { ticket, ...binding } = draft
    const entry = { ...binding, item: { ...input, expiresAt: ticket.expiresAt } }
    if (!await this.validate(entry, signal) || entry.generation !== this.generation || this.pending.size >= capacity) return false
    this.pending.set(input.id, entry)
    this.scheduleExpiry()
    return true
  }

  peek() {
    this.prune()
    const entry = this.pending.values().next().value
    if (!entry || entry.item.hostId !== this.identity()) return null
    return entry.item
  }

  async take(key: HandoffKey, open: boolean, signal: AbortSignal) {
    this.prune()
    const entry = this.pending.get(key.id)
    if (!entry || key.hostId !== entry.item.hostId || key.hostId !== this.identity() || signal.aborted) return
    this.pending.delete(key.id)
    if (!open) return { dismissed: true }
    if (await this.validate(entry, signal) && entry.generation === this.generation) return entry.item
  }
}
