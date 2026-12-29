import {
  phonePreferenceScope, type PhoneDraft, type PhonePreferences, type WorkspaceEvent, type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import type { Storage } from './storage'

type SavedDraft = { composer: string; file?: number }
export type WorkspaceStorageIssue = 'attachment' | 'save'
type DraftMessage = Extract<WorkspaceRequest, { type: 'draft' | 'sessionDraft' }>
type Welcome = Partial<Extract<WorkspaceEvent, { type: 'welcome' }>>
type Document = {
  version: 1
  preferences: PhonePreferences
  drafts: Record<string, SavedDraft>
  sessionDrafts: Record<string, SavedDraft>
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
  private revision = 0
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
        ![data.preferences, data.drafts, data.sessionDrafts].every(record =>
          record && typeof record === 'object' && !Array.isArray(record))) {
      throw new Error('工作区数据无法读取，请检查应用版本。')
    }
    const files = new Map<number, string>()
    let missingAttachment = false
    for (const draft of [...Object.values(data.drafts), ...Object.values(data.sessionDrafts)]) {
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

  project(kind: 'drafts' | 'sessionDrafts') {
    const entries = Object.entries(this.value[kind])
    if (!entries.length) return
    return Object.fromEntries(entries.map(([key, { composer, file }]) => {
      const draft: PhoneDraft = { composer }
      if (file !== undefined) draft.attachments = this.files.get(file)
      return [key, draft]
    }))
  }

  updateDraft(message: DraftMessage) {
    const key = message.type === 'draft' ? message.origin : message.sessionId
    if (typeof key !== 'string' || (message.type === 'sessionDraft' && !/^[\w-]{1,64}$/.test(key))) return
    const drafts = message.type === 'draft' ? this.value.drafts : this.value.sessionDrafts
    const previous = Object.hasOwn(drafts, key) ? drafts[key] : undefined
    const { composer, attachments } = message
    if (composer === null) {
      if (!previous) return
      delete drafts[key]
      if (message.type === 'draft' && this.value.activeDraft === key) delete this.value.activeDraft
    } else {
      if (typeof composer !== 'string') return
      // Move the submitted snapshot and its immutable attachment in this same manifest write.
      const origin = message.type === 'sessionDraft' ? message.fromProject : undefined
      let source = previous
      if (typeof origin === 'string' && attachments === undefined && Object.hasOwn(this.value.drafts, origin)) {
        source = this.value.drafts[origin]
        delete this.value.drafts[origin]
        if (this.value.activeDraft === origin) delete this.value.activeDraft
      }
      let file = source?.file
      if (typeof attachments === 'string') {
        file = attachments === '[]' ? undefined : ++this.value.sequence
        if (file !== undefined) this.files.set(file, attachments)
      }
      // Project paths are data, including names such as "__proto__".
      Object.defineProperty(drafts, key, {
        value: { ...source, composer, file }, writable: true, configurable: true, enumerable: true,
      })
      if (message.type === 'draft') this.value.activeDraft = key
    }
    if (previous?.file !== undefined && previous.file !== drafts[key]?.file) this.files.delete(previous.file)
    this.save()
  }

  save() {
    const storage = this.storage
    if (!storage) return
    const revision = ++this.revision
    this.pending = this.pending.then(async () => {
      if (revision !== this.revision) return
      const snapshot = JSON.stringify(this.value)
      const files = new Map(this.files)
      for (const [id, contents] of files) {
        if (this.saved.has(id)) continue
        await storage.setItem(this.id + '.' + id, contents)
        // Keep this file accounted for even if the manifest cannot be committed.
        this.saved.add(id)
      }
      await storage.setItem(this.id, snapshot)
      for (const id of this.saved) {
        if (files.has(id)) continue
        await storage.removeItem(this.id + '.' + id)
        this.saved.delete(id)
      }
      this.saveFailed = false
    }).catch(() => {
      if (!this.saveFailed) this.reportError?.('save')
      this.saveFailed = true
    })
  }

  async remove() {
    ++this.revision
    await this.pending
    await this.storage?.removeItem(this.id)
  }
}

export class WorkspaceStorage {
  private readonly appearance: WorkspaceDocument
  private readonly devices = new Map<string, WorkspaceDocument>()
  private owner?: object

  constructor(private storage?: Storage, private reportError?: (reason: WorkspaceStorageIssue) => void) {
    this.appearance = new WorkspaceDocument('@ui', storage, reportError)
  }

  bind(id: string) {
    const device = this.devices.get(id) ?? new WorkspaceDocument(id, this.storage, this.reportError)
    this.devices.set(id, device)
    const owner = {}
    this.owner = owner
    const current = () => this.owner === owner && this.devices.get(id) === device
    const appearance = this.appearance
    return {
      current,
      load: () => this.storage && Promise.all([appearance.load(), device.load()]),
      snapshot(): Welcome {
        const preferences: PhonePreferences = {}
        for (const [scope, doc] of [['appearance', appearance], ['device', device]] as const) {
          for (const [key, value] of Object.entries(doc.value.preferences)) {
            if (phonePreferenceScope(key) === scope && typeof value === 'string') preferences[key] = value
          }
        }
        const drafts = device.project('drafts')
        const sessionDrafts = device.project('sessionDrafts')
        return {
          ...(Object.keys(preferences).length && { preferences }),
          ...(drafts && { drafts, activeDraft: device.value.activeDraft }),
          ...(sessionDrafts && { sessionDrafts }),
        }
      },
      update(message: DraftMessage | Extract<WorkspaceRequest, { type: 'preference' }>) {
        if (!current()) return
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
    if (document) await document.remove()
    else await this.storage?.removeItem(id)
  }
}
