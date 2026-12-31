import {
  phonePreferenceScope, type PhoneDraft, type PhonePreferences, type WorkspaceEvent, type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import type { Storage } from '../core/types'

// Keep numeric text on the owning record so reads still produce ordinary JS numbers on Hermes and Bun.
const numberSources = new WeakMap<object, Map<string, string>>()

function rememberNumber(owner: object, key: string, source: string) {
  const fields = numberSources.get(owner) ?? new Map<string, string>()
  fields.set(key, source)
  numberSources.set(owner, fields)
}

// Only scan validated JSON. Quoted keys and strings (including embedded composer JSON) are opaque.
function mapNumbers(json: string, replace: (source: string) => string) {
  return json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => token[0] === '"' ? token : replace(token))
}

export function parseStoredJson(raw: string) {
  const value = JSON.parse(raw)
  // Index tokens before parsing so numeric property names and duplicate keys cannot shift them.
  const sources: string[] = []
  let lossy = false
  const indexed = mapNumbers(raw, source => {
    if (JSON.stringify(Number(source)) !== source) lossy = true
    return String(sources.push(source) - 1)
  })
  if (!lossy) return value
  const parsed = JSON.parse(indexed, function (key, index) {
    if (typeof index !== 'number') return index
    const source = sources[index]
    const number = Number(source)
    if (JSON.stringify(number) !== source) rememberNumber(this, key, source)
    return number
  })
  // Only an exact 0 or 1 can authorize these migrations. Among numbers rounded to 1,
  // only powers of ten (e.g. 10e-1) can have a single significant digit of 1.
  const version = numberSources.get(parsed)?.get('version')
  if (version && (parsed.version === 0 || parsed.version === 1)) {
    const digits = version.split(/[eE]/)[0].replace(/[-.]/g, '')
    const exact = parsed.version === 0 ? /^0+$/.test(digits) : /^0*10*$/.test(digits)
    if (!exact) throw new Error('存储版本无法识别，原始数据已保留')
  }
  return parsed
}

export function updateStoredRecord<T extends object, U extends object>(record: T, changes: U) {
  const next = { ...record, ...changes }
  const fields = numberSources.get(record)
  if (fields) numberSources.set(next, fields)
  return next
}

// A mixed array can also contain opaque numbers directly. Move their source with each retained slot.
export function updateStoredEntries(entries: unknown[], edit: (entry: unknown) => unknown) {
  const sources = numberSources.get(entries)
  const next: unknown[] = []
  for (const [index, entry] of entries.entries()) {
    const updated = edit(entry)
    if (updated === undefined) continue
    const source = sources?.get(String(index))
    if (source !== undefined) rememberNumber(next, String(next.length), source)
    next.push(updated)
  }
  return next
}

export function stringifyStoredJson(value: object) {
  const originals = new Map<number, string>()
  let position = 0
  const json = JSON.stringify(value, function (key, field) {
    if (typeof field !== 'number') return field
    const source = numberSources.get(this)?.get(key)
    if (source !== undefined && Object.is(Number(source), field)) {
      originals.set(position++, source)
      return 0 // Emit one numeric token even for exponents that overflow to Infinity.
    }
    if (Number.isFinite(field)) position++
    return field
  })
  if (!originals.size) return json
  position = 0
  return mapNumbers(json, token => originals.get(position++) ?? token)
}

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
  // Native editors share the device commit and file allocator, never the WebView snapshot.
  nativeDrafts?: Record<string, SavedDraft>
  nativeActive?: string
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
  private nativeIncomplete = false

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
    const data: Document = parseStoredJson(raw)
    if (!data || data.version !== 1 || !Number.isSafeInteger(data.sequence) || data.sequence < 0 ||
        ![data.preferences, data.drafts, data.sessionDrafts, data.followupDrafts ?? {}, data.queues ?? {}, data.nativeDrafts ?? {}].every(record =>
          record && typeof record === 'object' && !Array.isArray(record))) {
      throw new Error('工作区数据无法读取，请检查应用版本。')
    }
    const files = new Map<number, string>()
    const native = new Set(Object.values(data.nativeDrafts ?? {}))
    let missingAttachment = false
    for (const draft of [
      ...Object.values(data.drafts), ...Object.values(data.sessionDrafts),
      ...Object.values(data.followupDrafts ?? {}), ...Object.values(data.queues ?? {}),
      ...native,
    ]) {
      const { file } = draft
      if (file === undefined) continue
      const valid = Number.isSafeInteger(file) && file > 0 && file <= data.sequence && !(native.has(draft) && files.has(file))
      if (!valid && !native.has(draft)) throw new Error('草稿附件记录无效。')
      let contents: string | null = null
      if (valid) {
        try {
          contents = await storage.getItem(this.id + '.' + file)
        } catch (error) {
          if (!native.has(draft)) throw error
          // Keep the reference for a subsequent read. The composer still carries its expected count.
          missingAttachment = true
          continue
        }
      }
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

  project(kind: 'drafts' | 'sessionDrafts' | 'followupDrafts' | 'nativeDrafts') {
    const entries = Object.entries(this.value[kind] ?? {})
    if (!entries.length) return
    return Object.fromEntries(entries.map(([key, { composer, file }]) => {
      const draft: PhoneDraft = { composer }
      if (file !== undefined) draft.attachments = this.files.get(file)
      return [key, draft]
    }))
  }

  updateNative(key: string, value: PhoneDraft | null, active?: string, from?: string) {
    const entries = this.value.nativeDrafts ??= {}
    const previous = entries[from ?? key]
    if (from) delete entries[from]
    if (value) {
      const file = this.updateFile(previous?.file, value.attachments)
      entries[key] = updateStoredRecord(previous ?? {}, { composer: value.composer, file })
    } else {
      if (previous?.file !== undefined) this.files.delete(previous.file)
      delete entries[key]
    }
    this.value.nativeActive = active
    this.save()
  }

  private updateFile(file: number | undefined, attachments?: string) {
    if (attachments === undefined) return file
    if (file !== undefined) this.files.delete(file)
    if (attachments === '[]') return
    const id = ++this.value.sequence
    this.files.set(id, attachments)
    return id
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
      const file = this.updateFile(source?.file, typeof attachments === 'string' ? attachments : undefined)
      // Project paths are data, including names such as "__proto__".
      Object.defineProperty(drafts, key, {
        value: updateStoredRecord(source ?? {}, { composer, file }), writable: true, configurable: true, enumerable: true,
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
      const snapshot = stringifyStoredJson(this.value)
      const files = new Map(this.files)
      let incomplete: Document | undefined
      for (const [id, contents] of files) {
        if (this.saved.has(id)) continue
        try {
          await storage.setItem(this.id + '.' + id, contents)
        } catch (error) {
          // A failed native attachment must not take its text or receipt with it. Never
          // publish a pointer to an uncommitted file or acknowledge this as a full save.
          const fallback: Document = incomplete ?? parseStoredJson(snapshot)
          const draft = Object.values(fallback.nativeDrafts ?? {}).find(entry => entry.file === id)
          if (!draft) throw error
          delete draft.file
          incomplete = fallback
          continue
        }
        // Keep this file accounted for even if the manifest cannot be committed.
        this.saved.add(id)
      }
      await storage.setItem(this.id, incomplete ? stringifyStoredJson(incomplete) : snapshot)
      if (incomplete && !this.nativeIncomplete) this.reportError?.('attachment')
      this.nativeIncomplete = !!incomplete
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

  async flushNative(key?: string) {
    if (this.nativeIncomplete && !this.committing) this.save()
    if (!await this.flush()) return false
    if (!this.nativeIncomplete) return true
    if (!key) return false
    const file = this.value.nativeDrafts?.[key]?.file
    return file === undefined || this.saved.has(file)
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

  private device(id: string) {
    const device = this.devices.get(id) ?? new WorkspaceDocument(id, this.storage, this.reportError)
    this.devices.set(id, device)
    return device
  }

  /** A native sheet can cover a live workspace. Loading it must not replace the bridge owner. */
  async loadNative(id: string) {
    const device = this.device(id)
    const current = () => this.devices.get(id) === device
    const removing = this.removals.get(id)
    if (removing) await removing
    await device.load()
    if (!current()) return
    return {
      active: device.value.nativeActive,
      entries: device.project('nativeDrafts'),
      update(key: string, value: PhoneDraft | null, active?: string, from?: string) {
        if (current()) device.updateNative(key, value, active, from)
      },
      flush: async (key?: string) => current() && await device.flushNative(key) && current(),
    }
  }

  bind(id: string) {
    const device = this.device(id)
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
