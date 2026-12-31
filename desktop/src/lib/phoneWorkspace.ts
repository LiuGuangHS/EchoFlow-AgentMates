import {
  isPhoneSearchMatch, isPhoneSessionInvalidation, isPhoneWorkspaceFile, isPhoneWorkspaceSession,
  phonePreferenceScope, PHONE_EXPORT_MAX_BYTES, type PhoneSessionInvalidation,
  type PhoneDraft, type PhoneImage, type PhoneImageSource, type PhoneMethod, type PhonePage, type PhonePreferences,
  type PhoneSettingsControl, type PhoneSettingsSection, type PhoneWorkspaceTarget, type WorkspaceEvent, type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import { normalizePathKey } from '../../../src/shared/projectPath'
import { connectionSignal, endConnection } from '../api/connectionLifetime'
import type { CreateSessionRepositoryOptions } from '../api/sessions'
import type { TranslationKey } from '../i18n'
import type { BrowserWindowTarget } from './desktopHost/types'
import { isSupportedDesktopSchema, readDesktopPersistenceVersion } from './legacyPreferenceMigration'
import type { ComposerDraftState, QueuedUserMessage } from '../stores/chatStore'

export { canOpenPhoneSettingsTab } from '../pages/SettingsCatalog'

type NativePort = { postMessage(data: string): void }
export type SessionExport = { sessionId: string; signal: AbortSignal }
type Request = Extract<WorkspaceRequest, { type: 'request' | 'pickImages' | 'saveExport' | 'flushDrafts' }>
type HostResponse = Extract<WorkspaceEvent, { type: 'response' }>
type SessionInvalidationListener = (id: string, state: PhoneSessionInvalidation['state']) => void
type CreationDraft = ComposerDraftState & { pendingCreationId?: string }
type SessionDraft = CreationDraft & {
  pendingFirstSend?: true | string
  pendingFirstUuid?: string
  retryFirstSend?: true
  repository?: CreateSessionRepositoryOptions
}
type NewDraft = CreationDraft & { workDir: string; team: boolean; origin?: string }

const sessionKey = /^[\w-]{1,64}$/
const creationRequestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function encodeAttachments(attachments: ComposerDraftState['attachments']) {
  return JSON.stringify(attachments.map(item =>
    item?.data && item.previewUrl === item.data ? { ...item, previewUrl: undefined } : item))
}

function readQueue(value: string): QueuedUserMessage[] {
  const items: QueuedUserMessage[] = JSON.parse(value)
  if (!Array.isArray(items)) throw new Error('Invalid message queue')
  return items.map(item => {
    if (typeof item?.id !== 'string' || typeof item.content !== 'string' ||
        typeof item.displayContent !== 'string' || !Number.isFinite(item.createdAt)) {
      throw new Error('Invalid queued message')
    }
    // Recovery never automatically sends a message from an earlier document.
    return {
      ...item, paused: true,
      displayAttachments: item.displayAttachments?.map((file, index) => {
        const attachment = file ?? item.attachments?.[index]
        if (!attachment) throw new Error('Invalid attachment reference')
        return attachment
      }),
    }
  })
}

function readDraft(draft: PhoneDraft): NewDraft {
  const composer = JSON.parse(draft.composer)
  const attachments = draft.attachments === undefined ? [] : JSON.parse(draft.attachments)
  if (typeof composer?.input !== 'string' || !Array.isArray(attachments) ||
      (composer.origin !== undefined && typeof composer.origin !== 'string') ||
      (composer.workDir !== undefined && typeof composer.workDir !== 'string')) {
    throw new Error('Invalid draft contents')
  }
  return { ...composer, attachments }
}

function normalizeSessionDraft(saved: SessionDraft, durable: boolean): SessionDraft {
  const { phoneFirstTurn, ...editor } = saved
  // Older editors nested the team and repository options on a returned first turn.
  if (typeof phoneFirstTurn?.team === 'boolean') {
    editor.agentTeam ??= phoneFirstTurn.team
    editor.repository ??= phoneFirstTurn.repository
    editor.retryFirstSend = editor.pendingFirstSend === undefined ? true : undefined
  }
  if (!durable && editor.retryFirstSend) {
    return { ...editor, phoneFirstTurn: { team: editor.agentTeam ?? false, repository: editor.repository } }
  }
  return editor
}

function validTarget(target: PhoneWorkspaceTarget) {
  if (target?.type === 'scheduled') return true
  if (target?.type === 'new') return target.workDir === undefined || typeof target.workDir === 'string'
  return target?.type === 'session' && typeof target.sessionId === 'string' &&
    sessionKey.test(target.sessionId) && (target.title === undefined || typeof target.title === 'string') &&
    (target.match === undefined || isPhoneSearchMatch(target.match))
}
export type SessionSocket = {
  readonly readyState: number
  send(data: string): void
  close(): void
  onopen: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
}

let workspace: PhoneWorkspace | null = null

export function isPhoneWorkspaceMode() {
  return import.meta.env?.MODE === 'phone-workspace'
}

export function getPhoneWorkspace() {
  return workspace
}

/** The WebMessagePort accepts strings. Keep the bytes off the device's HTTP transport. */
export function encodePhoneBlob(blob: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const owner = isPhoneWorkspaceMode() ? connectionSignal() : undefined
    const reader = new FileReader()
    const abort = () => reader.abort()
    reader.onloadend = () => {
      owner?.removeEventListener('abort', abort)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(signal.reason)
      else if (owner?.aborted) reject(owner.reason)
      else if (typeof reader.result !== 'string') reject(reader.error)
      else resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
    owner?.addEventListener('abort', abort, { once: true })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Observe the network from Run through the first socket open, including session creation. */
export function watchPhoneFirstSend() {
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  connectionSignal().addEventListener('abort', cancel, { signal })
  window.addEventListener('offline', cancel, { signal })
  window.addEventListener('online', cancel, { signal })
  window.addEventListener('pagehide', cancel, { signal })
  window.addEventListener('phone-background', cancel, { signal })
  window.addEventListener('phone-network-changed', cancel, { signal })
  const connection = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection
  const type = connection?.type
  // A bandwidth estimate alone also fires change.
  connection?.addEventListener('change', () => {
    if (connection.type !== type) cancel()
  }, { signal })
  return controller
}

// A missing or retired native port must never select the browser network stack.
export function getPhoneTransport() {
  if (!isPhoneWorkspaceMode()) return null
  if (!workspace?.connected) throw new Error('Android workspace unavailable')
  return workspace
}

/** Runs only in the renderer built for the bundled Android view. */
export async function initializePhoneWorkspace() {
  if (!isPhoneWorkspaceMode()) return
  const port = (window as Window & { AgentMates?: NativePort }).AgentMates
  if (typeof port?.postMessage !== 'function') throw new Error('Missing Android workspace host')
  workspace ??= new PhoneWorkspace(port)
  await workspace.start()
}

/** A view has exactly one native host. Switching devices destroys the entire view. */
export class PhoneWorkspace {
  name = ''
  remote = false
  canStartPhone = false
  voice = false
  browserViewer = false
  handoff = false
  photoPicker = false
  fileExport = false
  markdownExport = false
  durableDrafts = false
  readonly creating = new Set<string>()
  projectRoot?: string
  newDraft?: NewDraft
  // A failed first turn is edited in its session until this view is replaced.
  // The next view restores only the device's draft, never a pending send.
  draftSessionId?: string
  connected = false
  private handshake?: Promise<void>
  private retire?: () => void
  private disposed = false
  private sequence = 0
  private menuHandler?: (target: string) => void
  private pendingSettingsControl?: { control: PhoneSettingsControl; owner: AbortSignal }
  private targetHandler?: (target: PhoneWorkspaceTarget) => void
  private readonly importListeners = new Set<(sessionId: string, path: string) => void>()
  private readonly invalidationListeners = new Set<SessionInvalidationListener>()
  private readonly earlyInvalidations: PhoneSessionInvalidation[] = []
  private projectDrafts = new Map<string, NewDraft>()
  private legacyDraftKey?: string
  private sessionDrafts = new Map<string, SessionDraft>()
  private readonly recoveredDrafts = new WeakSet<SessionDraft>()
  private followupDrafts = new Map<string, SessionDraft>()
  private queues = new Map<string, QueuedUserMessage[]>()
  private readonly preparingFirstDrafts = new Set<string>()
  private preferences: PhonePreferences = {}
  private boundPreferences?: Storage
  private readonly pending = new Map<number, (event: HostResponse) => void>()
  private readonly sockets = new Map<number, PhoneSocket>()

  constructor(private readonly port: NativePort) {}

  private post(message: WorkspaceRequest) {
    if (!this.disposed) this.port.postMessage(JSON.stringify(message))
  }

  private cancel(id: number) {
    const resolve = this.pending.get(id)
    if (!resolve) return
    this.pending.delete(id)
    resolve({ type: 'response', id, status: 0 })
    this.post({ type: 'cancel', id })
  }

  start() {
    return this.handshake ??= new Promise<void>((resolve, reject) => {
      let foreground = true
      const cleanup = () => {
        this.retire = undefined
        clearTimeout(timeout)
        window.removeEventListener('message', receive)
        window.removeEventListener('pagehide', onPageHide)
      }
      const timeout = window.setTimeout(() => {
        cleanup()
        reject(new Error('Android workspace did not respond'))
      }, 10000)
      const receive = (message: MessageEvent) => {
        if (message.source || typeof message.data !== 'string') return
        let event: WorkspaceEvent
        try {
          event = JSON.parse(message.data)
        } catch {
          return
        }
        if (!event || typeof event !== 'object') return
        if (event.type === 'welcome') {
          if (this.connected || typeof event.name !== 'string') return
          if (event.projectRoot !== undefined && typeof event.projectRoot !== 'string') return
          if (event.remote !== undefined && typeof event.remote !== 'boolean') return
          const durable = event.durableDrafts === true
          // Decode the entire snapshot before publishing any of it, including older single drafts.
          try {
            const readSessionDraft = (draft: PhoneDraft) => normalizeSessionDraft(readDraft(draft), durable)
            const drafts = new Map(Object.entries(event.drafts ?? {}).map(([key, draft]) => [key, readDraft(draft)]))
            const sessions = new Map(Object.entries(event.sessionDrafts ?? {}).map(([id, draft]) => [id, readSessionDraft(draft)]))
            const followups = new Map(Object.entries(event.followupDrafts ?? {}).map(([id, draft]) => [id, readSessionDraft(draft)]))
            const queues = new Map(Object.entries(event.queues ?? {}).map(([id, value]) => [id, readQueue(value)]))
            const legacy = event.composer === undefined ? undefined :
              readDraft({ composer: event.composer, attachments: event.attachments })
            // The host stores an older single draft and its files separately.
            // A keyed snapshot for the same project takes precedence.
            const legacyKey = legacy && normalizePathKey(legacy.origin ?? legacy.workDir ?? '')
            if (legacy && legacyKey !== undefined && !drafts.has(legacyKey)) {
              drafts.set(legacyKey, legacy)
              this.legacyDraftKey = legacyKey
            }
            this.projectDrafts = drafts
            this.sessionDrafts = sessions
            for (const draft of sessions.values()) this.recoveredDrafts.add(draft)
            this.followupDrafts = followups
            this.queues = queues
            this.preferences = event.preferences ?? {}
            const active = event.activeDraft ?? this.legacyDraftKey
            this.newDraft = active === undefined ? undefined : drafts.get(active)
          } catch {
            cleanup()
            reject(new Error('Invalid Android workspace draft'))
            return
          }
          clearTimeout(timeout)
          this.name = event.name
          this.remote = event.remote === true
          // Earlier paired bridges always bundled the standalone phone core.
          this.canStartPhone = event.canStartPhone === undefined || event.canStartPhone === true
          this.voice = event.voice === true && event.projectRoot === undefined
          this.browserViewer = event.browserViewer === true && event.projectRoot === undefined
          this.handoff = event.handoff === true && event.projectRoot === undefined
          this.photoPicker = event.photoPicker === true
          this.fileExport = event.fileExport === true
          this.markdownExport = this.fileExport && event.markdownExport === true
          this.durableDrafts = durable
          this.projectRoot = this.remote ? undefined : event.projectRoot
          this.connected = true
          resolve()
          return
        }
        if (!this.connected) return
        if (event.type === 'visibility') {
          if (typeof event.active === 'boolean' && foreground !== event.active) {
            foreground = event.active
            window.dispatchEvent(new Event(foreground ? 'phone-foreground' : 'phone-background'))
          }
          return
        }
        if (event.type === 'networkChanged') {
          if (!this.projectRoot) window.dispatchEvent(new Event('phone-network-changed'))
          return
        }
        if (event.type === 'back') {
          window.history.back()
          return
        }
        if (event.type === 'settings') {
          if (!this.menuHandler || (event.tab !== 'providers' && event.tab !== 'general')) return
          this.pendingSettingsControl = event.tab === 'general' && event.control
            ? { control: event.control, owner: connectionSignal() }
            : undefined
          this.menuHandler(event.tab === 'providers' ? 'providers' : 'settings')
          return
        }
        if (event.type === 'target') {
          if (validTarget(event.target)) this.targetHandler?.(event.target)
          return
        }
        if (event.type === 'workspaceImported') {
          if (this.projectRoot && isPhoneWorkspaceFile(event.sessionId, event.path)) {
            for (const listener of this.importListeners) listener(event.sessionId, event.path)
          }
          return
        }
        if (event.type === 'sessionInvalidated') {
          if (message.origin || !isPhoneSessionInvalidation(event)) return
          if (!this.invalidationListeners.size) this.earlyInvalidations.push(event)
          for (const listener of this.invalidationListeners) listener(event.sessionId, event.state)
          return
        }
        // Newer native bridges can broadcast lifecycle events without a request id.
        if (!('id' in event)) return
        const { id } = event
        if (!Number.isSafeInteger(id) || id <= 0 || id > this.sequence) return
        if (event.type === 'response') {
          const { status } = event
          if (status !== 0 && (!Number.isInteger(status) || status < 200 || status > 599)) return
          const resolve = this.pending.get(id)
          this.pending.delete(id)
          resolve?.(event)
          return
        }
        if (event.type === 'open' || event.type === 'closed' ||
            (event.type === 'message' && typeof event.data === 'string')) {
          const socket = this.sockets.get(id)
          if (event.type === 'closed') this.sockets.delete(id)
          socket?.receive(event)
        }
      }
      const onPageHide = () => {
        cleanup()
        if (!this.connected) reject(new Error('Android workspace closed'))
        this.connected = false
        this.pendingSettingsControl = undefined
        for (const id of this.pending.keys()) this.cancel(id)
        for (const socket of this.sockets.values()) socket.close()
        this.sockets.clear()
        this.importListeners.clear()
        this.invalidationListeners.clear()
        this.earlyInvalidations.length = 0
        this.creating.clear()
        this.preparingFirstDrafts.clear()
        this.disposed = true
        // A reply may have resolved just before pagehide with its continuation still queued.
        if (workspace === this) endConnection()
      }
      this.retire = onPageHide
      window.addEventListener('message', receive)
      window.addEventListener('pagehide', onPageHide, { once: true })
      this.post({ type: 'hello' })
    })
  }

  startup(type: 'ready' | 'failed') {
    this.post({ type })
    if (type === 'failed') this.retire?.()
  }

  onNativeMenuNavigate(handler: (target: string) => void) {
    this.menuHandler = handler
    this.pendingSettingsControl = undefined
    return () => {
      if (this.menuHandler !== handler) return
      this.menuHandler = undefined
      this.pendingSettingsControl = undefined
    }
  }

  // The menu can navigate before Settings mounts. Consume the shortcut only on its original connection.
  takeSettingsControl(): TranslationKey | undefined {
    const pending = this.pendingSettingsControl
    this.pendingSettingsControl = undefined
    if (!pending || pending.owner.aborted) return
    switch (pending.control) {
      case 'permission': return 'settings.general.defaultPermissionTitle'
      case 'effort': return 'settings.general.effortDefaultLabel'
      case 'autoQuestion': return 'settings.general.autoQuestionEnabled'
    }
  }

  onNativeTarget(handler: (target: PhoneWorkspaceTarget) => void) {
    this.targetHandler = handler
    return () => {
      if (this.targetHandler === handler) this.targetHandler = undefined
    }
  }

  onWorkspaceImported(listener: (sessionId: string, path: string) => void) {
    this.importListeners.add(listener)
    return () => { this.importListeners.delete(listener) }
  }

  onSessionInvalidated(listener: SessionInvalidationListener): () => void {
    if (this.disposed) return () => {}
    this.invalidationListeners.add(listener)
    // Native routes may change history while the renderer is restoring its tabs.
    for (const event of this.earlyInvalidations.splice(0)) {
      if (this.disposed) break
      listener(event.sessionId, event.state)
    }
    return () => { this.invalidationListeners.delete(listener) }
  }

  /** A retired view must never resolve project names from a replacement host's storage. */
  get devicePreferences() {
    return this.connected ? this.boundPreferences : undefined
  }

  /** Preserve desktop codecs and migrations on the document's private, in-memory Storage. */
  preferenceStorage(memory: Storage): Storage {
    this.boundPreferences = undefined
    for (const [key, value] of Object.entries(this.preferences)) {
      if (phonePreferenceScope(key) && typeof value === 'string') memory.setItem(key, value)
    }
    if (!isSupportedDesktopSchema(readDesktopPersistenceVersion(memory))) return memory
    const update = (key: string, value: string | null) => {
      const previous = memory.getItem(key)
      if (previous === value) return
      if (value === null) memory.removeItem(key)
      else memory.setItem(key, value)
      if (!phonePreferenceScope(key)) return
      try {
        this.post({ type: 'preference', key, value })
      } catch (error) {
        // A failed post must not turn the next identical save into a no-op.
        if (previous === null) memory.removeItem(key)
        else memory.setItem(key, previous)
        throw error
      }
    }
    this.boundPreferences = {
      get length() { return memory.length },
      key: index => memory.key(index),
      getItem: key => memory.getItem(key),
      setItem: (key, value) => update(String(key), String(value)),
      removeItem: key => update(String(key), null),
      clear() {
        const keys = Array.from({ length: memory.length }, (_, index) => memory.key(index))
        for (const key of keys) if (key !== null) update(key, null)
      },
    }
    return this.boundPreferences
  }

  // The project owns the bytes until dispatch. Hold the new session during the handshake.
  holdFirstDraft(sessionId: string) {
    this.preparingFirstDrafts.add(sessionId)
    return () => { this.preparingFirstDrafts.delete(sessionId) }
  }

  hasSessionDraft(sessionId: string) {
    return this.sessionDrafts.has(sessionId) || this.queues.has(sessionId) ||
      this.preparingFirstDrafts.has(sessionId) || (this.draftSessionId === sessionId && !!this.newDraft)
  }

  clearSession(sessionId: string) {
    if (this.draftSessionId === sessionId) this.draftSessionId = undefined
    this.preparingFirstDrafts.delete(sessionId)
    this.finishFirstDraft(sessionId)
    this.saveSessionDraft(sessionId)
    this.saveQueue(sessionId, [])
  }

  getQueue(sessionId: string) {
    return this.queues.get(sessionId)
  }

  saveQueue(sessionId: string, queue: QueuedUserMessage[]) {
    if (this.disposed || !sessionKey.test(sessionId) || queue === this.queues.get(sessionId)) return
    if (!queue.length) {
      if (this.queues.delete(sessionId)) this.post({ type: 'sessionQueue', sessionId, value: null })
      return
    }
    // Uploads are also part of the display list. Keep only one copy of their bytes.
    const value = JSON.stringify(queue.map(item => ({
      ...item, displayAttachments: item.displayAttachments?.map((file, index) =>
        file === item.attachments?.[index] ? null : file),
    })))
    // Store the retry action and remove its submitted snapshot in one native write.
    const settleFirst = this.getPendingFirstDraft(sessionId) && queue.some(item => item.firstSend === true)
    this.queues.set(sessionId, queue)
    if (settleFirst) this.promoteFollowup(sessionId)
    this.post({ type: 'sessionQueue', sessionId, value, settleFirst: settleFirst || undefined })
  }

  firstDraftSessionIds() {
    const ids = new Set(this.preparingFirstDrafts)
    if (this.newDraft && this.draftSessionId) ids.add(this.draftSessionId)
    for (const [id, draft] of this.sessionDrafts) {
      if (draft.pendingFirstSend !== undefined || draft.retryFirstSend) ids.add(id)
    }
    return [...ids]
  }

  recoverableSessionIds() {
    if (this.disposed) return []
    const ids = new Set(this.firstDraftSessionIds())
    // An empty folder switch can leave only a creation receipt on the original placeholder.
    for (const [id, { pendingCreationId }] of this.sessionDrafts) {
      if (typeof pendingCreationId === 'string' && creationRequestId.test(pendingCreationId) && isPhoneWorkspaceSession(id)) {
        ids.add(id)
      }
    }
    for (const [id, queue] of this.queues) {
      if (queue.length) ids.add(id)
    }
    return [...ids]
  }

  getSessionDraft(sessionId: string) {
    const draft = this.sessionDrafts.get(sessionId)
    return draft?.pendingFirstSend === undefined ? draft : this.followupDrafts.get(sessionId)
  }

  private promoteFollowup(sessionId: string) {
    const next = this.followupDrafts.get(sessionId)
    if (next) this.sessionDrafts.set(sessionId, next)
    else this.sessionDrafts.delete(sessionId)
    this.followupDrafts.delete(sessionId)
  }

  finishFirstDraft(sessionId: string) {
    if (this.disposed || !this.getPendingFirstDraft(sessionId)) return
    this.promoteFollowup(sessionId)
    this.post({ type: 'sessionDraft', sessionId, composer: null })
  }

  // Keep the submitted snapshot on its new session until the transcript confirms it.
  // An edit made during creation keeps its own project entry.
  transferFirstDraft(
    sessionId: string, draft: NewDraft, origin?: string, content = draft.input,
    sendOrRepository?: (() => boolean | void) | false | CreateSessionRepositoryOptions,
    firstTurn?: ComposerDraftState['phoneFirstTurn'],
  ) {
    if (this.disposed || !sessionKey.test(sessionId)) return false
    const { team, workDir: _workDir, origin: _origin, pendingCreationId: _creation, ...editor } = draft
    // Earlier callers dispatched synchronously here. New callers wait for flushDrafts first.
    const send = typeof sendOrRepository === 'object' ? undefined : sendOrRepository
    const launch = firstTurn ?? editor.phoneFirstTurn
    const repository = typeof sendOrRepository === 'object' ? sendOrRepository : launch?.repository
    const key = origin === undefined ? undefined : normalizePathKey(origin)
    const fromProject = key !== undefined && this.projectDrafts.get(key) === draft ? key : undefined
    // A legacy draft's files live in the unkeyed slot, outside the project map.
    const legacy = fromProject !== undefined && fromProject === this.legacyDraftKey
    // A cancelled handshake never dispatched. Older hosts keep their single editable slot.
    if (send === false && legacy && this.newDraft === draft) {
      this.saveNewDraft(draft, fromProject, sessionId)
      return false
    }
    const sessionDraft = { ...editor, agentTeam: team, repository, phoneFirstTurn: launch }
    const source = legacy ? undefined : fromProject
    if (send === false) this.saveSessionDraft(sessionId, { ...sessionDraft, retryFirstSend: true }, source)
    else this.markFirstDraftPending(sessionId, sessionDraft, content, source)
    // The native manifest already moved keyed files. Keep the legacy slot until acceptance.
    if (fromProject !== undefined && !legacy) this.projectDrafts.delete(fromProject)
    let restoreProject = false
    try {
      if (send === false) return false
      if (send?.() !== false) return true
      if (fromProject !== undefined && this.newDraft === draft && (legacy || !firstTurn)) {
        // Restore the project and its files before discarding the refused handoff.
        restoreProject = true
        this.saveNewDraft(draft, fromProject, sessionId)
        this.finishFirstDraft(sessionId)
      } else {
        // A session-owned retry stays with the session, including detached attempts.
        this.restoreFirstDraft(sessionId)
      }
      return false
    } finally {
      // A socket write can throw after dispatch. Only a definite refusal restores the project.
      if (!restoreProject && fromProject !== undefined) {
        if (legacy && this.projectDrafts.get(fromProject) === draft) {
          this.saveNewDraft(undefined, fromProject)
        } else if (this.newDraft === draft) {
          this.newDraft = undefined
          this.draftSessionId = undefined
        }
      }
    }
  }

  markFirstDraftPending(sessionId: string, draft: SessionDraft, content: string, fromProject?: string) {
    // Store the serialized prompt only when it differs (mentions, teams, agent commands).
    const pendingFirstSend = content === draft.input.trim() ? true : content
    return this.saveSessionDraft(sessionId, {
      ...draft, pendingFirstSend, pendingFirstUuid: undefined, retryFirstSend: undefined,
    }, { fromProject })
  }

  getPendingFirstDraft(sessionId: string) {
    const draft = this.sessionDrafts.get(sessionId)
    return draft?.pendingFirstSend === undefined ? undefined : draft
  }

  isRecoveredDraft(draft: SessionDraft) {
    return this.recoveredDrafts.has(draft)
  }

  restoreFirstDraft(sessionId: string) {
    const draft = this.getPendingFirstDraft(sessionId)
    if (!draft || this.followupDrafts.has(sessionId)) return
    return this.saveSessionDraft(sessionId, {
      ...draft,
      pendingFirstSend: undefined,
      pendingFirstUuid: undefined,
      retryFirstSend: true,
    })
  }

  moveSessionDraft(fromSession: string, sessionId: string, editor: ComposerDraftState, repository?: CreateSessionRepositoryOptions) {
    if (this.hasSessionDraft(sessionId) || this.getPendingFirstDraft(fromSession)) return
    const draft = this.getSessionDraft(fromSession)
    this.saveSessionDraft(sessionId, {
      ...draft, ...editor, repository, retryFirstSend: true, pendingCreationId: undefined,
    }, draft ? { fromSession } : {})
  }

  saveSessionDraft(
    sessionId: string, draft?: SessionDraft, source: string | { fromProject?: string; fromSession?: string } = {},
  ) {
    if (this.disposed || !sessionKey.test(sessionId)) return
    if (typeof source === 'string') source = { fromProject: source }
    const { fromProject, fromSession } = source
    // A follow-up owns separate attachments until the first turn is settled.
    const followup = draft
      ? !!this.getPendingFirstDraft(sessionId) && !draft.retryFirstSend && draft.pendingFirstSend === undefined
      : this.followupDrafts.has(sessionId)
    const drafts = followup ? this.followupDrafts : this.sessionDrafts
    const previous = drafts.get(fromSession ?? sessionId)
    if (draft === previous) return previous
    if (!draft) {
      drafts.delete(sessionId)
      this.post({ type: 'sessionDraft', sessionId, composer: null, followup: followup || undefined })
      return
    }
    const next = normalizeSessionDraft({ ...previous, pendingFirstSend: undefined, ...draft }, this.durableDrafts)
    drafts.set(sessionId, next)
    if (fromSession && fromSession !== sessionId) this.sessionDrafts.delete(fromSession)
    // Keep the legacy launch object available to current editors, but persist one set of launch fields.
    const { attachments, phoneFirstTurn: _legacy, ...composer } = next
    this.post({
      type: 'sessionDraft', sessionId, composer: JSON.stringify(composer), fromProject, fromSession, followup: followup || undefined,
      attachments: fromProject !== undefined || previous?.attachments === attachments ? undefined : encodeAttachments(attachments),
    })
    return next
  }

  getProjectDraft(workDir: string) {
    return this.projectDrafts.get(normalizePathKey(workDir))
  }

  get projectDraftPaths() {
    return [...this.projectDrafts].map(([key, draft]) => key && (draft.origin ?? draft.workDir))
  }

  saveNewDraft(draft?: NewDraft, origin?: string, sessionId?: string) {
    if (this.disposed) return
    const key = normalizePathKey(origin ?? draft?.origin ?? this.newDraft?.origin ??
      this.newDraft?.workDir ?? draft?.workDir ?? '')
    const previous = this.projectDrafts.get(key)
    if (draft === previous && (!draft || draft === this.newDraft)) {
      if (draft && sessionId) this.draftSessionId = sessionId
      return
    }
    // Continue editing an old draft in the same native slot until it is
    // consumed. Its attachment bytes are only present in that slot.
    const project = origin === undefined || key === this.legacyDraftKey ? undefined : key
    if (!draft) {
      this.projectDrafts.delete(key)
      if (key === this.legacyDraftKey) this.legacyDraftKey = undefined
      if (this.newDraft === previous) {
        this.newDraft = undefined
        this.draftSessionId = undefined
      }
      this.post({ type: 'draft', origin: project, composer: null })
      return
    }
    this.projectDrafts.set(key, draft)
    this.newDraft = draft
    this.draftSessionId = sessionId
    // Only transfer file data when the attachment list changes, never on every keystroke.
    const { attachments, ...composer } = draft
    this.post({
      type: 'draft', origin: project, composer: JSON.stringify(composer),
      attachments: previous?.attachments === attachments ? undefined : encodeAttachments(attachments),
    })
  }

  openFiles(sessionId: string) {
    this.post({ type: 'files', sessionId })
  }

  openFile(sessionId: string, path: string) {
    if (this.connected) this.post({ type: 'file', sessionId, path })
  }

  openBrowser(sessionId: string, target?: BrowserWindowTarget): boolean {
    if (!this.connected || !this.browserViewer) return false
    if (target && (target.hostId !== 'local' || target.sessionId !== sessionId)) return false
    for (const [id, socket] of this.sockets) {
      if (socket.browserSessionId !== sessionId || socket.readyState !== WebSocket.OPEN) continue
      this.post({ type: 'browser', id, target: target && { runId: target.runId, tabId: target.tabId } })
      return true
    }
    return false
  }

  navigate(page: PhonePage, section?: PhoneSettingsSection) {
    this.post({ type: 'navigate', page, section })
  }

  openExternal(url: string) {
    this.post({ type: 'external', url })
  }

  setBackEnabled(enabled: boolean) {
    this.post({ type: 'backEnabled', enabled })
  }

  private async exchange(request: Request, signal: AbortSignal) {
    if (!this.connected) throw new Error('Android workspace unavailable')
    const { id } = request
    const owner = connectionSignal()
    if (signal.aborted) throw new DOMException('Request aborted', 'AbortError')
    const cancel = () => this.cancel(id)
    signal.addEventListener('abort', cancel, { once: true })
    owner.addEventListener('abort', cancel, { once: true })
    try {
      const result = await new Promise<HostResponse>(resolve => {
        this.pending.set(id, resolve)
        this.post(request)
      })
      if (!this.connected) throw new Error('Host unavailable')
      if (signal.aborted || owner.aborted) throw new DOMException('Request aborted', 'AbortError')
      if (!result.status) throw new Error('Host unavailable')
      return result
    } finally {
      owner.removeEventListener('abort', cancel)
      signal.removeEventListener('abort', cancel)
      this.pending.delete(id)
    }
  }

  async flushDrafts(signal: AbortSignal) {
    if (!this.connected) throw new Error('Android workspace unavailable')
    signal.throwIfAborted()
    // Older hosts have no commit operation. Keep their existing first-send path.
    if (!this.durableDrafts) return true
    const result = await this.exchange({ type: 'flushDrafts', id: ++this.sequence }, signal)
    return result.status === 204
  }

  async saveExport(name: string, blob: Blob, session?: SessionExport) {
    if (!this.connected || !this.fileExport || !blob.size || blob.size > PHONE_EXPORT_MAX_BYTES)
      throw new Error('File export unavailable')
    const sessionId = session?.sessionId
    if (session && (!this.markdownExport || !isPhoneWorkspaceSession(sessionId)))
      throw new Error('Session export unavailable')
    const owner = connectionSignal()
    const signal = session?.signal ?? owner
    const data = await encodePhoneBlob(blob, signal)
    owner.throwIfAborted()
    const { status } = await this.exchange({
      type: 'saveExport', id: ++this.sequence, name, data, sessionId,
    }, signal)
    if (status !== 200 && status !== 204) throw new Error('File export failed')
    return status === 200
  }

  async pickImages(source: PhoneImageSource, signal: AbortSignal): Promise<PhoneImage[]> {
    if (!this.photoPicker) throw new Error('Photo picker unavailable')
    const { status, body } = await this.exchange({ type: 'pickImages', id: ++this.sequence, source }, signal)
    if (status === 403) throw new DOMException('Camera permission denied', 'NotAllowedError')
    if (status === 413) throw new DOMException('Images too large', 'QuotaExceededError')
    if (status !== 200 || !Array.isArray(body) || !body.every(item =>
      typeof item?.name === 'string' && typeof item.data === 'string' && item.data.length)) {
      throw new Error('Invalid photos')
    }
    return body
  }

  async request(method: PhoneMethod, path: string, signal: AbortSignal, body?: unknown, image?: boolean) {
    const result = await this.exchange({ type: 'request', id: ++this.sequence, path, method, body, image }, signal)
    if (result.status === 204) return new Response(null, { status: 204 })
    if (image && result.status === 200) {
      if (typeof result.body !== 'string') throw new Error('Invalid image')
      const [metadata, encoded, extra] = result.body.split(',')
      const mime = /^data:(image\/[\w.+-]+);base64$/.exec(metadata ?? '')?.[1]
      if (!mime || mime.toLowerCase() === 'image/svg+xml' || !encoded || extra !== undefined) throw new Error('Invalid image')
      const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
      return new Response(bytes, { headers: { 'Content-Type': mime } })
    }
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  connect(sessionId: string): SessionSocket {
    if (!this.connected) throw new Error('Android workspace unavailable')
    const id = ++this.sequence
    const socket = new PhoneSocket(data => {
      if (data === undefined) {
        this.post({ type: 'close', id })
      } else {
        this.post({ type: 'send', id, data })
      }
    })
    if (this.browserViewer) {
      // A retiring socket can still owe a close receipt, but it no longer owns the viewer.
      for (const previous of this.sockets.values()) {
        if (previous.browserSessionId === sessionId) previous.browserSessionId = undefined
      }
      socket.browserSessionId = sessionId
    }
    this.sockets.set(id, socket)
    this.post({ type: 'connect', id, sessionId })
    return socket
  }
}

class PhoneSocket implements SessionSocket {
  browserSessionId?: string
  readyState: number = WebSocket.CONNECTING
  onopen: SessionSocket['onopen'] = null
  onmessage: SessionSocket['onmessage'] = null
  onerror: SessionSocket['onerror'] = null
  onclose: SessionSocket['onclose'] = null

  constructor(private readonly write: (data?: string) => void) {}

  send(data: string) {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Session disconnected')
    this.write(data)
  }

  close() {
    if (this.readyState >= WebSocket.CLOSING) return
    // Placeholder cleanup needs confirmation from the underlying native socket.
    this.readyState = WebSocket.CLOSING
    this.write()
  }

  receive(event: { type: 'open' | 'closed' } | { type: 'message'; data: string }) {
    if (event.type === 'open') {
      if (this.readyState !== WebSocket.CONNECTING) return
      this.readyState = WebSocket.OPEN
      this.onopen?.(new Event('open'))
    } else if (event.type === 'message') {
      if (this.readyState !== WebSocket.OPEN) return
      this.onmessage?.(new MessageEvent('message', { data: event.data }))
    } else {
      this.readyState = WebSocket.CLOSED
      this.onclose?.(new CloseEvent('close'))
    }
  }
}
