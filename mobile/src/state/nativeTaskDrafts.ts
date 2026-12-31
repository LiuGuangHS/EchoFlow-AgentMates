import type { ComposerAttachment, ComposerCommand } from '../core/chatComposer'
import { validSessionTarget, type ComposerReference } from '../core/composerReferences'
import { newTaskDraftKey } from '../core/newTask'
import { peekPendingTask } from '../core/pendingTask'
import type { CreateSessionInput } from '../core/types'
import { parkedComposer, saveComposerDraft, saveNewTaskDraft } from '../ui/chat/queue'
import type { Drafts } from './storage'
import { parseStoredJson, stringifyStoredJson, updateStoredRecord, type WorkspaceStorage } from './workspaceStorage'

type DraftFile = NonNullable<Awaited<ReturnType<WorkspaceStorage['loadNative']>>>
export type Creation = Pick<CreateSessionInput, 'workDir' | 'repository' | 'permissionMode' | 'agentProfile'> & {
  requestId: string
  instanceId?: string
  received?: { sessionId: string; workDir?: string }
}

type Input = Pick<ComposerCommand, 'selectedCommand'> & {
  draft: string
  team: boolean
  references: ComposerReference[]
  attachments: ComposerAttachment[]
  project: string
  path?: string
}

export type NativeTask = Omit<Input, 'selectedCommand'> & {
  origin: string
  creation?: Creation
  sessionId?: string
  sessionDir?: string
  /** Server turn announced for this submission. Neither the local row nor the create request identifies a message. */
  expectedReplayUuid?: string
  missing?: boolean
  pickAgain?: boolean
  edited?: boolean
}

type StoredTask = Omit<NativeTask, 'attachments'> & { attachmentCount: number }

// Only the recovery endpoint may see these launch options. A stored permission is not a new grant.
function readCreation(value: Creation): Creation {
  const { requestId, instanceId, workDir, repository, permissionMode, agentProfile, received } = value
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
      (instanceId !== undefined && typeof instanceId !== 'string') ||
      (workDir !== undefined && typeof workDir !== 'string') ||
      (received !== undefined && (!received || !validSessionTarget(received.sessionId) || received.sessionId === 'new' ||
        (received.workDir !== undefined && typeof received.workDir !== 'string'))) ||
      (agentProfile !== undefined && agentProfile !== 'lean' && agentProfile !== 'standard') ||
      !permissionMode || !['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'].includes(permissionMode) ||
      (repository !== undefined && (!repository || typeof repository !== 'object' ||
        (repository.branch != null && typeof repository.branch !== 'string') || typeof repository.worktree !== 'boolean'))) {
    throw new Error('创建回执无法读取。')
  }
  return {
    requestId, instanceId, workDir, permissionMode, agentProfile,
    received: received && { sessionId: received.sessionId, workDir: received.workDir },
    repository: repository && { branch: repository.branch, worktree: repository.worktree },
  }
}

function usableAttachment(file: ComposerAttachment) {
  if (!file || typeof file.id !== 'string' || (file.type !== 'image' && file.type !== 'file') ||
      typeof file.data !== 'string' || !file.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.data) ||
      (file.path !== undefined && typeof file.path !== 'string') ||
      (file.name !== undefined && typeof file.name !== 'string') ||
      (file.mimeType !== undefined && typeof file.mimeType !== 'string')) return false
  // Truncation can leave the rounded byte count unchanged. An unpadded
  // final group may contain two or three characters, never just one.
  const remainder = file.data.length % 4
  if (remainder === 1 || (remainder !== 0 && file.data.endsWith('='))) return false
  const bytes = Math.floor(file.data.length * 0.75) - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0)
  return file.bytes === bytes
}

function storedAttachment({ id, name, data, mimeType, path, type, bytes }: ComposerAttachment) {
  return { id, name, data, mimeType, path, type, bytes }
}

function storedReference({ kind, id, hostId, name, displayName, description, modelText, source, mcpServerNames }: ComposerReference) {
  return { kind, id, hostId, name, displayName, description, modelText, source, mcpServerNames }
}

function usableReference(ref: ComposerReference, host: string) {
  if (!ref || typeof ref.id !== 'string' || typeof ref.displayName !== 'string' ||
      (ref.hostId !== undefined && ref.hostId !== host)) return false
  if (ref.kind === 'session') return ref.hostId === host && validSessionTarget(ref.id)
  return (ref.kind === 'skill' || ref.kind === 'plugin') && typeof ref.modelText === 'string'
}

function validReplayUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
}

function decode(host: string, key: string, data: { composer: string; attachments?: string }, parts: WeakMap<object, object>) {
  const saved: StoredTask = parseStoredJson(data.composer)
  if (!saved || typeof saved.draft !== 'string' || typeof saved.project !== 'string' ||
      typeof saved.path !== 'string' || typeof saved.team !== 'boolean' ||
      saved.origin !== newTaskDraftKey(host, saved.path) ||
      (saved.sessionId === undefined ? key !== saved.origin :
        !saved.creation || !validSessionTarget(saved.sessionId) || saved.sessionId === 'new' || key !== host + ':' + saved.sessionId) ||
      (saved.sessionDir !== undefined && typeof saved.sessionDir !== 'string')) {
    throw new Error('原生草稿无法读取。')
  }
  // Keep extensions with the exact restored part, never a similarly named replacement.
  function project<T extends object>(original: object, view: T) {
    for (const field of Object.keys(view)) {
      if (!Object.hasOwn(original, field)) Reflect.deleteProperty(view, field)
    }
    parts.set(view, original)
    return view
  }
  let attachments: ComposerAttachment[] = []
  if (data.attachments) {
    try {
      const files: ComposerAttachment[] = parseStoredJson(data.attachments)
      if (Array.isArray(files)) attachments = files.filter(usableAttachment).map(file => project(file, storedAttachment(file)))
    } catch { /* Keep the text and the creation receipt, even if the file is damaged. */ }
  }
  const references = Array.isArray(saved.references)
    ? saved.references.filter(ref => usableReference(ref, host)).map(ref => project(ref, storedReference(ref))) : []
  const value: NativeTask = {
    origin: saved.origin, path: saved.path, project: saved.project, draft: saved.draft, team: saved.team,
    sessionId: saved.sessionId, sessionDir: saved.sessionDir, edited: saved.edited, pickAgain: saved.pickAgain,
    creation: saved.creation === undefined ? undefined : readCreation(saved.creation),
    references, attachments,
    expectedReplayUuid: saved.sessionId && validReplayUuid(saved.expectedReplayUuid) ? saved.expectedReplayUuid : undefined,
    missing: saved.missing || attachments.length !== saved.attachmentCount ||
      !Array.isArray(saved.references) || references.length !== saved.references.length,
  }
  return { value, saved }
}

function storedCreation(creation: Creation, previous?: Creation) {
  const original = previous?.requestId === creation.requestId ? previous : undefined
  const { received, repository } = creation
  const receipt = original?.received?.sessionId === received?.sessionId ? original?.received : undefined
  return updateStoredRecord(original ?? {}, {
    ...creation,
    repository: repository && updateStoredRecord(original?.repository ?? {}, repository),
    received: received && updateStoredRecord(receipt ?? {}, received),
  })
}

/** The durable copy is always manual. Only the live creator can issue a one-shot pending task. */
export class NativeTaskDrafts {
  private records = new Map<string, NativeTask>()
  // Persistence retains newer fields. Editors and recovery requests see only the decoded projection.
  private originals = new WeakMap<NativeTask, StoredTask>()
  private parts = new WeakMap<object, object>()
  private manual = new WeakSet<Creation>()
  private file?: Pick<DraftFile, 'update' | 'flush'>
  private loading?: Promise<void>
  private retired = false
  active?: string
  error = ''

  constructor(private host: string, private drafts: Drafts) {}

  get ready() { return !!this.file && !this.retired }

  load() {
    return this.loading ??= this.restore().catch(() => {
      this.loading = undefined
      this.error = '原生草稿无法读取，已保留原数据。请检查应用版本并重新打开。'
    })
  }

  private async restore() {
    const file = await this.drafts.workspace.loadNative(this.host)
    if (!file || this.retired) return
    const records = Object.entries(file.entries ?? {}).map(([key, data]) =>
      [key, decode(this.host, key, data, this.parts)] as const)
    for (const [key, { value, saved }] of records) {
      this.originals.set(value, saved)
      this.records.set(key, value)
      if (value.creation) this.manual.add(value.creation)
      if (this.drafts.get(key) || parkedComposer(key)) continue
      const { draft, team, attachments, references, project } = value
      if (value.sessionId) saveComposerDraft(key, { draft, team, attachments, references, firstDraft: value }, this.drafts)
      else saveNewTaskDraft(key, { draft, team, attachments, references, project }, this.drafts)
    }
    if (file.active && this.get(file.active)?.origin === file.active) this.active = file.active
    this.file = { update: file.update, flush: file.flush }
    this.error = ''
  }

  retire() {
    this.retired = true
    this.records.clear()
    this.file = undefined
  }

  get(key: string) { return this.records.get(key) }

  needsReview(value?: NativeTask) {
    return !!value?.creation && (!!value.creation.received || this.manual.has(value.creation))
  }

  defer(creation?: Creation) {
    if (creation) this.manual.add(creation)
  }

  created(origin?: string) {
    return [...this.records.values()].findLast(value =>
      (!origin || value.origin === origin) && value.sessionId && this.needsReview(value))
  }

  private write(key: string, value: NativeTask, from?: string) {
    if (!this.ready) return
    const previous = this.records.get(from ?? key)
    const original = previous && this.originals.get(previous)
    const { attachments, references, creation, ...metadata } = value
    const saved = updateStoredRecord(original ?? {}, {
      ...metadata,
      creation: creation && storedCreation(creation, original?.creation),
      references: references.map(ref => updateStoredRecord(this.parts.get(ref) ?? {}, storedReference(ref))),
      attachmentCount: attachments.length,
    })
    const composer = stringifyStoredJson(saved)
    const unchanged = previous && previous.attachments.length === attachments.length &&
      attachments.every((file, index) => file === previous.attachments[index])
    const files = unchanged ? undefined : stringifyStoredJson(attachments.map(file =>
      updateStoredRecord(this.parts.get(file) ?? {}, storedAttachment(file))))
    if (from) this.records.delete(from)
    this.originals.set(value, saved)
    this.records.set(key, value)
    this.file?.update(key, { composer, attachments: files }, this.active, from)
  }

  save(key: string, input: Input) {
    if (!this.ready) return
    const { draft, team, attachments, references, project } = input
    const previous = this.records.get(key)
    // A named phone project may reopen a draft that started without a directory.
    const path = previous?.path ?? (key === newTaskDraftKey(this.host) ? '' : input.path)
    if (path === undefined || newTaskDraftKey(this.host, path) !== key) return
    this.defer(previous?.creation)
    this.active = key
    this.write(key, {
      ...previous, origin: key, path,
      project, draft, team, attachments, references,
      edited: !!previous?.creation,
      pickAgain: !!input.selectedCommand || (previous?.pickAgain && previous.draft === draft),
      missing: previous?.missing && attachments.length <= previous.attachments.length,
    })
  }

  setCreation(key: string, creation?: Creation) {
    const value = this.get(key)
    if (value) this.write(key, { ...value, creation, edited: !!creation?.received && value.edited })
  }

  setReplayUuid(key: string, expected: NativeTask, uuid: string | undefined) {
    if (!expected.sessionId || this.get(key) !== expected) return
    if (expected.expectedReplayUuid === uuid) return expected
    if (uuid !== undefined && (!validReplayUuid(uuid) || expected.expectedReplayUuid)) return
    const next = { ...expected, expectedReplayUuid: uuid, edited: uuid ? false : expected.edited }
    this.write(key, next)
    return next
  }

  editSession(key: string, expected: NativeTask, input: Omit<Input, 'project' | 'references'> & { references?: ComposerReference[] }) {
    if (!expected.sessionId || this.get(key) !== expected) return
    const { draft, attachments, references = [], team } = input
    if (!draft && !attachments.length && !references.length && !team) {
      this.clear(key, expected)
      return
    }
    const next = {
      ...expected, draft, attachments, references, team, edited: true, expectedReplayUuid: undefined,
      pickAgain: !!input.selectedCommand || (expected.pickAgain && expected.draft === draft),
      missing: expected.missing && attachments.length <= expected.attachments.length,
    }
    this.defer(expected.creation)
    this.write(key, next)
    return next
  }

  transfer(key: string, sessionId: string, sessionDir: string | undefined, team: boolean) {
    const value = this.get(key)
    const target = this.host + ':' + sessionId
    if (!value?.creation || !validSessionTarget(sessionId) || sessionId === 'new') return
    if (this.get(target) || this.drafts.get(target) || parkedComposer(target) || peekPendingTask(this.host, sessionId)) {
      this.setCreation(key, { ...value.creation, received: { sessionId, workDir: sessionDir } })
      return
    }
    if (this.active === key) this.active = undefined
    const next = { ...value, sessionId, sessionDir, team }
    this.write(target, next, key)
    return next
  }

  clear(key: string, expected: NativeTask | undefined) {
    if (!expected || this.get(key) !== expected) return
    if (this.active === key) this.active = undefined
    this.records.delete(key)
    this.file?.update(key, null, this.active)
  }

  flush(key?: string) { return this.file?.flush(key) ?? Promise.resolve(false) }
}
