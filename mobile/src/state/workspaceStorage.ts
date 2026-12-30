import {
  phonePreferenceScope, type PhoneDraft, type PhonePreferences, type WorkspaceEvent, type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import type { Storage } from '../core/types'

type SavedDraft = { composer: string; file?: number }
export type WorkspaceStorageIssue = 'attachment' | 'save'
type DraftMessage = Extract<WorkspaceRequest, { type: 'draft' | 'sessionDraft' | 'sessionQueue' }>
type Welcome = Partial<Extract<WorkspaceEvent, { type: 'welcome' }>>
type Document = {
  version: 1
  preferences: PhonePreferences
  drafts: Record<string, SavedDraft>
  sessionDrafts: Record<string, SavedDraft>
  followupDrafts?: Record<string, SavedDraft>
  queues?: Record<string, SavedDraft>
  activeDraft?: string
  sequence: number
}

function freshDocument(): Document {
  return { version: 1, preferences: {}, drafts: {}, sessionDrafts: {}, sequence: 0 }
}

// The manifest is the commit point. Attachment files are immutable so typing
// another character costs one small metadata write, even for a large image.
class WorkspaceDocument {
  value = freshDocument()
  private readonly files = new Map<number, string>()
  private readonly saved = new Set<number>()
  private loading?: Promise<void>
  private pending = Promise.resolve()
  private queued = false
  private committing?: Promise<boolean>
  private saveFailed = false

  constructor(private id: string, private storage?: Storage, private reportError?: (reason: WorkspaceStorageIssue) => void) {}

  load() {
    if (!this.storage) return
    return this.loading ??= this.restore(this.storage).catch(error => {
      this.loading = undefined
      throw error
    })
  }

  private async restore(storage: Storage) {
    const raw = await storage.getItem(this.id)
    if (raw === null) return
    const data: Document = JSON.parse(raw)
    if (!data || data.version !== 1 || !Number.isSafeInteger(data.sequence) || data.sequence < 0 ||
        ![data.preferences, data.drafts, data.sessionDrafts, data.followupDrafts ?? {}, data.queues ?? {}].every(record =>
          record && typeof record === 'object' && !Array.isArray(record))) {
      throw new Error('工作区数据无法读取，请检查应用版本。')
    }
    const files = new Map<number, string>()
    let missingAttachment = false
    for (const draft of [
      ...Object.values(data.drafts), ...Object.values(data.sessionDrafts),
      ...Object.values(data.followupDrafts ?? {}), ...Object.values(data.queues ?? {}),
    ]) {
      const { file } = draft
      if (file === undefined) continue
      if (!Number.isSafeInteger(file) || file < 1 || file > data.sequence) throw new Error('草稿附件记录无效。')
      const contents = await storage.getItem(this.id + '.' + file)
      if (contents === null) {
        delete draft.file
        missingAttachment = true
      } else {
        files.set(file, contents)
      }
    }
    for (const [id, contents] of files) {
      this.files.set(id, contents)
      this.saved.add(id)
    }
    this.value = data
    if (missingAttachment) this.reportError?.('attachment')
  }

  project(kind: 'drafts' | 'sessionDrafts' | 'followupDrafts') {
    const entries = Object.entries(this.value[kind] ?? {})
    if (!entries.length) return
    return Object.fromEntries(entries.map(([key, { composer, file }]) => {
      const draft: PhoneDraft = { composer }
      if (file !== undefined) draft.attachments = this.files.get(file)
      return [key, draft]
    }))
  }

  queues() {
    const queues: Record<string, string> = Object.create(null)
    for (const [key, draft] of Object.entries(this.value.queues ?? {})) {
      const data = draft.file !== undefined && this.files.get(draft.file)
      if (data) queues[key] = data
    }
    if (Object.keys(queues).length) return queues
  }

  // Move the whole record, including its immutable attachment, before committing the manifest.
  private settleFirst(sessionId: string) {
    const { sessionDrafts, followupDrafts } = this.value
    const first = Object.hasOwn(sessionDrafts, sessionId) ? sessionDrafts[sessionId] : undefined
    const next = followupDrafts && Object.getOwnPropertyDescriptor(followupDrafts, sessionId)
    if (!first && !next) return false
    if (next) Object.defineProperty(sessionDrafts, sessionId, next)
    else delete sessionDrafts[sessionId]
    delete followupDrafts?.[sessionId]
    if (first?.file !== undefined && first.file !== sessionDrafts[sessionId]?.file) this.files.delete(first.file)
    return true
  }

  updateDraft(message: DraftMessage) {
    const key = message.type === 'draft' ? message.origin : message.sessionId
    if (typeof key !== 'string' || (message.type !== 'draft' && !/^[\w-]{1,64}$/.test(key))) return
    if (message.type === 'sessionDraft' && message.followup !== undefined && message.followup !== true) return
    if (message.type === 'sessionQueue') {
      if (message.settleFirst !== undefined && message.settleFirst !== true) return
      if (message.value !== null && typeof message.value !== 'string') return
    }
    // Only a main draft write may transfer another editor's attachment.
    if (('fromSession' in message || 'fromProject' in message) &&
        (message.type !== 'sessionDraft' || message.followup || message.composer === null)) return
    if (message.type === 'sessionDraft' && message.composer === null && !message.followup) {
      if (this.settleFirst(key)) this.save()
      return
    }
    // A queue can include images. Give it the same independent file lifetime as attachments.
    const drafts = message.type === 'draft' ? this.value.drafts
      : message.type === 'sessionQueue' ? this.value.queues ??= {}
      : message.followup === true ? this.value.followupDrafts ??= {}
      : this.value.sessionDrafts
    const previous = Object.hasOwn(drafts, key) ? drafts[key] : undefined
    const { composer, attachments } = message.type === 'sessionQueue'
      ? { composer: message.value ? '' : null, attachments: message.value } : message
    if (composer === null) {
      if (!previous) return
      delete drafts[key]
      if (message.type === 'draft' && this.value.activeDraft === key) delete this.value.activeDraft
    } else {
      if (typeof composer !== 'string') return
      // Move the submitted snapshot and its immutable attachment in this same manifest write.
      const origin = message.type === 'sessionDraft' ? message.fromProject : undefined
      const fromSession = message.type === 'sessionDraft' ? message.fromSession : undefined
      let source = previous
      if (fromSession !== undefined) {
        if (previous || origin !== undefined || typeof fromSession !== 'string' ||
            !Object.hasOwn(drafts, fromSession)) return
        source = drafts[fromSession]
        delete drafts[fromSession]
      } else if (typeof origin === 'string' && attachments === undefined && Object.hasOwn(this.value.drafts, origin)) {
        source = this.value.drafts[origin]
        delete this.value.drafts[origin]
        if (this.value.activeDraft === origin) delete this.value.activeDraft
      }
      let file = source?.file
      if (typeof attachments === 'string') {
        if (file !== undefined) this.files.delete(file)
        file = attachments === '[]' ? undefined : ++this.value.sequence
        if (file !== undefined) this.files.set(file, attachments)
      }
      // Project paths are data, including names such as "__proto__".
      Object.defineProperty(drafts, key, {
        value: { ...source, composer, file }, writable: true, configurable: true, enumerable: true,
      })
      if (message.type === 'draft') this.value.activeDraft = key
      if (message.type === 'sessionQueue' && message.settleFirst === true && file !== undefined) this.settleFirst(key)
    }
    if (previous?.file !== undefined && previous.file !== drafts[key]?.file) this.files.delete(previous.file)
    this.save()
  }

  save() {
    const storage = this.storage
    // Edits share a commit until the writer takes its snapshot. Later edits queue behind it.
    if (!storage || this.queued) return
    this.queued = true
    const write = this.pending.then(async () => {
      if (!this.queued) return // Removed before the write started.
      this.queued = false
      const snapshot = JSON.stringify(this.value)
      const files = new Map(this.files)
      for (const [id, contents] of files) {
        if (this.saved.has(id)) continue
        await storage.setItem(this.id + '.' + id, contents)
        // Keep this file accounted for even if the manifest cannot be committed.
        this.saved.add(id)
      }
      await storage.setItem(this.id, snapshot)
      this.saveFailed = false
      return files
    }).catch(() => {
      if (!this.saveFailed) this.reportError?.('save')
      this.saveFailed = true
    })
    const commit = write.then(files => !!files)
    this.committing = commit
    // Serialize cleanup with the next write, but acknowledge the manifest immediately.
    this.pending = write.then(async files => {
      if (this.committing === commit) this.committing = undefined
      if (!files) return
      for (const id of this.saved) {
        if (files.has(id)) continue
        try {
          await storage.removeItem(this.id + '.' + id)
          this.saved.delete(id)
        } catch {
          // Keep this orphan accounted for until the next successful save.
        }
      }
    })
  }

  flush() {
    if (this.saveFailed && !this.committing) this.save()
    return this.committing ?? Promise.resolve(true)
  }

  async remove() {
    this.queued = false
    await this.pending
    await this.storage?.removeItem(this.id)
  }
}

export class WorkspaceStorage {
  private readonly appearance: WorkspaceDocument
  private readonly devices = new Map<string, WorkspaceDocument>()
  private readonly removals = new Map<string, Promise<void>>()
  private owner?: { id: string; controller: AbortController }

  constructor(private storage?: Storage, private reportError?: (reason: WorkspaceStorageIssue) => void) {
    this.appearance = new WorkspaceDocument('@ui', storage, reportError)
  }

  bind(id: string) {
    const device = this.devices.get(id) ?? new WorkspaceDocument(id, this.storage, this.reportError)
    this.devices.set(id, device)
    const previous = this.owner
    const owner = { id, controller: new AbortController() }
    this.owner = owner
    previous?.controller.abort()
    const current = () => this.owner === owner && this.devices.get(id) === device
    const appearance = this.appearance
    // A fresh in-memory document must never replace data that has not been read successfully.
    let ready = !this.storage
    const load = async () => {
      const removing = this.removals.get(id)
      if (removing) await removing
      const loaded = await Promise.all([appearance.load(), device.load()])
      ready = true
      return loaded
    }
    const flushDrafts = async () => {
      if (!ready || !current()) return false
      const saved = await device.flush()
      return saved && current()
    }
    return {
      current,
      signal: owner.controller.signal,
      flushDrafts: this.storage && flushDrafts,
      load: () => this.storage && load(),
      snapshot(): Welcome {
        const preferences: PhonePreferences = {}
        for (const [scope, doc] of [['appearance', appearance], ['device', device]] as const) {
          for (const [key, value] of Object.entries(doc.value.preferences)) {
            if (phonePreferenceScope(key) === scope && typeof value === 'string') preferences[key] = value
          }
        }
        const drafts = device.project('drafts')
        const sessionDrafts = device.project('sessionDrafts')
        const followupDrafts = device.project('followupDrafts')
        const queues = device.queues()
        return {
          ...(Object.keys(preferences).length && { preferences }),
          ...(drafts && { drafts, activeDraft: device.value.activeDraft }),
          ...(sessionDrafts && { sessionDrafts }),
          ...(followupDrafts && { followupDrafts }),
          ...(queues && { queues }),
        }
      },
      update(message: DraftMessage | Extract<WorkspaceRequest, { type: 'preference' }>) {
        if (!ready || !current()) return
        if (message.type !== 'preference') return device.updateDraft(message)
        const { key, value } = message
        const scope = phonePreferenceScope(key)
        if (!scope || (value !== null && typeof value !== 'string')) return
        const doc = scope === 'appearance' ? appearance : device
        if (value === null) delete doc.value.preferences[key]
        else doc.value.preferences[key] = value
        doc.save()
      },
    }
  }

  async removeHost(id: string) {
    const document = this.devices.get(id)
    this.devices.delete(id)
    // Retire the editor immediately, and serialize only reopens of the same host with its deletion.
    const removal = this.removals.get(id) ?? document?.remove() ?? this.storage?.removeItem(id)
    if (removal) this.removals.set(id, removal)
    if (this.owner?.id === id) this.owner.controller.abort()
    try {
      await removal
    } finally {
      if (this.removals.get(id) === removal) this.removals.delete(id)
    }
  }
}
