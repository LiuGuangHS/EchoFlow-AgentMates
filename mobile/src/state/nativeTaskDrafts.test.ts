import { afterEach, expect, test } from 'bun:test'
import type { Storage } from '../core/types'
import { clearHostComposers, parkedComposer } from '../ui/chat/queue'
import { findTaskDraft, taskDraftStore } from '../ui/newtask/taskDraft'
import { Drafts } from './storage'

const host = 'cold-desk'
const image = { id: 'picture', type: 'image' as const, name: '照片', mimeType: 'image/png', data: 'YWJj', bytes: 3 }
const creation = { requestId: '12345678-1234-4123-8123-000000000001', permissionMode: 'default' as const }
const current = { version: 1, preferences: {}, drafts: {}, sessionDrafts: {}, sequence: 0, extension: { keep: true } }

afterEach(() => clearHostComposers(host))

function fixture() {
  const records = new Map([[host, JSON.stringify(current)]])
  const writes: string[] = []
  const storage: Storage = {
    async getItem(key) { return records.get(key) ?? null },
    async setItem(key, value) {
      writes.push(key)
      records.set(key, value)
    },
    async removeItem(key) { records.delete(key) },
  }
  async function restart() {
    clearHostComposers(host)
    const drafts = new Drafts(storage)
    const store = taskDraftStore(drafts, host)
    await store.native!.load()
    return { drafts, store, native: store.native! }
  }
  return { records, storage, writes, restart }
}

test('native edits and the live workspace share one device commit without leaking drafts into the renderer', async () => {
  const { records, storage, writes, restart } = fixture()
  const drafts = new Drafts(storage)
  const page = drafts.workspace.bind(host)
  const editor = taskDraftStore(drafts, host)
  await Promise.all([page.load(), editor.native!.load()])
  const initial = editor.load('D:\\资料\\项目')
  const reference = {
    id: 'source', kind: 'session' as const, hostId: host, name: 'source', displayName: '来源',
    description: '', modelText: '', client: { credential: 'fixture-secret' },
  }
  const edited = editor.save({ ...initial, draft: '/audit', attachments: [{ ...image, uri: 'file://private-cache' }],
    references: [reference],
    selectedCommand: { name: 'audit', kind: 'workflow' },
  })
  page.update({ type: 'draft', origin: 'web', composer: '网页', attachments: '["独立附件"]' })
  expect(await page.flushDrafts!()).toBe(true)
  editor.save({ ...edited, draft: '/audit 复核' })
  editor.setRequestId(edited.key, creation.requestId, creation)
  expect(await editor.native!.flush()).toBe(true)
  expect(writes.filter(key => key !== host)).toEqual([host + '.1', host + '.2'])
  expect(page.current()).toBe(true)
  expect(JSON.stringify(page.snapshot())).not.toContain('audit')
  expect(JSON.stringify([...records.values()])).not.toMatch(/private-cache|fixture-secret|selectedCommand|commandTarget/)
  expect(JSON.parse(records.get(host)!)).toMatchObject({ extension: current.extension })

  const { drafts: cold, store, native } = await restart()
  const draft = store.load('d:/资料/项目')
  expect(draft).toMatchObject({ draft: '/audit 复核', attachments: [image], path: 'd:/资料/项目' })
  expect(draft.selectedCommand).toBeUndefined()
  expect(draft.references[0]?.id).toBe('source')
  expect(native.get(draft.key)?.pickAgain).toBe(true)
  expect(store.requestId(draft.key)).toBe(creation.requestId)
  expect(findTaskDraft(cold, host, '/其他')).toBeUndefined()
  store.clear(draft.key)
  expect(await native.flush()).toBe(true)
  const reopened = (await restart()).drafts.workspace.bind(host)
  await reopened.load()
  expect(reopened.snapshot().drafts?.web).toEqual({ composer: '网页', attachments: '["独立附件"]' })
  expect(records.has(host + '.1')).toBe(false)
})

test('a native receipt preserves nested extensions on disk without projecting them into a launch or message', async () => {
  const { records, restart } = fixture()
  function read(key: string) {
    const data = records.get(key)
    if (!data) throw Error('missing private draft file')
    return JSON.parse(data)
  }
  const { store, native } = await restart()
  const reference = { id: 's', kind: 'session' as const, hostId: host, name: 's', displayName: '来源', description: '', modelText: '' }
  const draft = store.save({ ...store.load('/work'), draft: '原稿', attachments: [image], references: [reference] })
  const request = { ...creation, repository: { worktree: true, branch: 'topic' },
    received: { sessionId: 'created', workDir: '/project' } }
  store.setRequestId(draft.key, request.requestId, request)
  expect(await native.flush()).toBe(true)
  const manifest = read(host)
  const saved = manifest.nativeDrafts[draft.key]
  const original = JSON.parse(saved.composer)
  const extension = { nested: ['future', { keep: true }] }
  for (const item of [original, original.references[0], original.creation, original.creation.repository, original.creation.received])
    item.extension = extension
  saved.composer = JSON.stringify(original)
  records.set(host, JSON.stringify(manifest))
  records.set(host + '.' + saved.file, JSON.stringify([{ ...image, extension }]))

  const cold = await restart()
  const restored = cold.store.load('/work')
  expect(cold.native.get(draft.key)?.creation).toEqual(request)
  const edited = cold.store.save({ ...restored, draft: '改稿', attachments: [...restored.attachments, { ...image, id: 'new' }] })
  expect(await cold.store.transfer(edited, 'created', '/project', false)).toBe('stored')
  const key = host + ':created'
  const first = cold.native.get(key)
  if (!first) throw Error('missing transferred draft')
  expect(cold.native.setReplayUuid(key, first, 'live:1')).toBeUndefined()
  expect(cold.native.setReplayUuid(key, first, ' ')).toBeUndefined()
  const uuid = '12345678-1234-4123-8123-111111111111'
  const bound = cold.native.setReplayUuid(key, first, uuid)
  if (!bound) throw Error('missing first-message identity')
  expect(cold.native.setReplayUuid(key, first, 'stale')).toBeUndefined()
  expect(cold.native.setReplayUuid(key, bound, 'other')).toBeUndefined()
  expect(await cold.native.flush()).toBe(true)
  const transferred = read(host).nativeDrafts[key]
  const composer = JSON.parse(transferred.composer)
  expect(composer).toMatchObject({ extension, draft: '改稿', expectedReplayUuid: uuid,
    references: [{ ...reference, extension }], creation: { ...request, extension,
      repository: { ...request.repository, extension }, received: { ...request.received, extension } } })
  expect(read(host + '.' + transferred.file)).toEqual([{ ...image, extension }, { ...image, id: 'new' }])
  expect(restored.references).toEqual([reference])
  expect(restored.attachments).toEqual([image])
  const next = await restart()
  const record = next.native.get(key)
  if (!record) throw Error('missing restored draft')
  expect(record.expectedReplayUuid).toBe(uuid)
  expect(JSON.stringify(record)).not.toContain('extension')
  const revision = next.native.editSession(key, record, { ...record, draft: '修订稿' })
  expect(revision?.expectedReplayUuid).toBeUndefined()
  next.native.clear(key, record)
  expect(next.native.get(key)?.draft).toBe('修订稿')
})

test('numeric composer extensions stay with the draft across host switches, handoff and cold edits', async () => {
  const { records, restart } = fixture()
  const origin = host + ':new:/work'
  const composer = `{
    "origin":"${origin}","path":"/work","project":"","draft":"原稿","team":false,"attachmentCount":0,
    "futureDraft":9007199254740993,
    "creation":{"requestId":"${creation.requestId}","permissionMode":"default","futureRequest":9007199254740995,
      "repository":{"worktree":true,"branch":"topic","futureBranch":0.1234567890123456789},
      "received":{"sessionId":"created","workDir":"/work","futureReceipt":9007199254740997}},
    "references":[{"kind":"session","hostId":"${host}","id":"source","name":"source",
      "displayName":"来源","description":"","modelText":"",
      "futureReference":9007199254740999,"nested":{"values":[-0,1e400]}}]
  }`
  records.set(host, JSON.stringify({ ...current, nativeDrafts: { [origin]: { composer } } }))
  function checkExtensions(key: string) {
    const saved = JSON.parse(records.get(host)!).nativeDrafts[key].composer
    expect(saved).toContain('"futureDraft":9007199254740993')
    expect(saved).toContain('"futureRequest":9007199254740995')
    expect(saved).toContain('"futureBranch":0.1234567890123456789')
    expect(saved).toContain('"futureReceipt":9007199254740997')
    expect(saved).toContain('"futureReference":9007199254740999')
    expect(saved).toContain('"values":[-0,1e400]')
  }
  const { drafts, store, native } = await restart()
  const restored = store.load('/work')
  expect(native.needsReview(native.get(origin))).toBe(true)
  expect(JSON.stringify(native.get(origin))).not.toMatch(/future|nested/)
  store.save({ ...restored, draft: '改稿' })
  expect(await native.flush(origin)).toBe(true)

  const other = 'second-desk'
  try {
    const secondary = taskDraftStore(drafts, other)
    await secondary.native!.load()
    const otherDraft = secondary.load('/work')
    expect(otherDraft.draft).toBe('')
    secondary.save({ ...otherDraft, draft: '另一台电脑' })
    expect(await secondary.native!.flush()).toBe(true)
    expect(records.get(other)).not.toMatch(/future|改稿/)
  } finally {
    clearHostComposers(other)
  }
  checkExtensions(origin)
  const returned = taskDraftStore(drafts, host)
  expect(await returned.transfer(returned.load('/work'), 'created', '/work', false)).toBe('stored')
  const key = host + ':created'
  checkExtensions(key)
  const cold = await restart()
  const record = cold.native.get(key)!
  expect(record.draft).toBe('改稿')
  expect(cold.native.needsReview(record)).toBe(true)
  expect(JSON.stringify(record)).not.toMatch(/future|nested/)
  cold.native.editSession(key, record, { ...record, draft: '重启后编辑' })
  expect(await cold.native.flush(key)).toBe(true)
  checkExtensions(key)
  expect((await restart()).native.get(key)?.draft).toBe('重启后编辑')
})

test('numeric attachment extensions follow the retained file when replacing a sibling after restart', async () => {
  const { records, restart } = fixture()
  const { store, native } = await restart()
  const sibling = { ...image, id: 'sibling' }
  const draft = store.save({ ...store.load('/work'), draft: '原稿', attachments: [image, sibling] })
  expect(await native.flush()).toBe(true)
  const fileKey = () => host + '.' + JSON.parse(records.get(host)!).nativeDrafts[draft.key].file
  records.set(fileKey(), JSON.stringify([{ ...image, futureId: 'keep' }, { ...sibling, futureId: 'remove' }])
    .replace('"keep"', '9007199254740993').replace('"remove"', '9007199254740992'))
  const cold = await restart()
  const restored = cold.store.load('/work')
  expect(restored.attachments).toEqual([image, sibling])
  cold.store.save({ ...restored, attachments: [sibling, restored.attachments[0]] })
  expect(await cold.native.flush()).toBe(true)
  const saved = records.get(fileKey())!
  expect(saved).toContain('"futureId":9007199254740993')
  expect(saved).not.toContain('9007199254740992')
  expect(JSON.parse(saved)[0]).toEqual(sibling)
  expect((await restart()).store.load('/work').attachments).toEqual([sibling, image])
})

test.each(['missing', 'unreadable', 'invalid', 'bad padding', 'truncated', 'failed write'])('native material failure (%s) preserves the text and warns after restart', async failure => {
  const { storage, records, restart } = fixture()
  const { store, native } = await restart()
  const file = host + '.1'
  if (failure === 'failed write') {
    const write = storage.setItem
    storage.setItem = async (key, data) => {
      if (key === file) throw Error('full')
      await write(key, data)
    }
  }
  store.save({ ...store.load('/工作'), draft: '保留', attachments: [image] })
  expect(await native.flush()).toBe(failure !== 'failed write')
  if (failure === 'missing') records.delete(file)
  if (failure === 'invalid') records.set(file, '[{"id":"damaged"}]')
  if (failure === 'bad padding') records.set(file, JSON.stringify([{ ...image, data: 'YWJjY=' }]))
  if (failure === 'truncated') records.set(file, JSON.stringify([{ ...image, data: 'YWJjY' }]))
  if (failure === 'unreadable') {
    const read = storage.getItem
    storage.getItem = async key => {
      if (key === file) throw Error('unreadable')
      return read(key)
    }
  }
  const cold = await restart()
  const draft = cold.store.load('/工作')
  expect(draft).toMatchObject({ draft: '保留', attachments: [] })
  expect(cold.native.get(draft.key)?.missing).toBe(true)
  cold.store.save({ ...draft, draft: '保留新文字' })
  await cold.native.flush()
  expect((await restart()).native.get(draft.key)?.missing).toBe(true)
})

test('a failed native sidecar cannot block the covered workspace or another project', async () => {
  const { storage, records, restart } = fixture()
  const { store, native, drafts } = await restart()
  const workspace = drafts.workspace.bind(host)
  await workspace.load()
  const write = storage.setItem
  storage.setItem = async (key, value) => {
    if (key === host + '.1') throw Error('cannot write material')
    await write(key, value)
  }
  const broken = store.save({ ...store.load('/large'), draft: '材料', attachments: [image] })
  workspace.update({ type: 'draft', origin: 'web', composer: '网页独立稿' })
  expect(await workspace.flushDrafts!()).toBe(true)
  expect(await native.flush(broken.key)).toBe(false)
  const second = store.save({ ...store.load('/other'), draft: '另一项目' })
  expect(await native.flush(second.key)).toBe(true)
  expect(JSON.parse(records.get(host)!).drafts.web.composer).toBe('网页独立稿')
  storage.setItem = write
  expect(await native.flush(broken.key)).toBe(true)
  expect((await restart()).store.load('/large').attachments).toEqual([image])
})

test('a newer document stays read-only and does not authorize a fresh draft', async () => {
  const { records, writes, restart } = fixture()
  const future = JSON.stringify({ ...current, version: 2 })
  records.set(host, future)
  const { store, native } = await restart()
  expect(native.ready).toBe(false)
  expect(native.error).toContain('保留')
  store.save({ ...store.load('/work'), draft: 'late' })
  expect(await native.flush()).toBe(false)
  expect(writes).toEqual([])
  expect(records.get(host)).toBe(future)
})

test('device retirement cancels a delayed native read before the same ID can reopen', async () => {
  const { storage, records, restart } = fixture()
  const { store, native } = await restart()
  const draft = store.save({ ...store.load('/old'), draft: 'old', team: true })
  await native.flush()
  clearHostComposers(host)
  const gate = Promise.withResolvers<string | null>()
  const old = records.get(host)!
  const drafts = new Drafts(storage)
  const read = storage.getItem
  storage.getItem = () => gate.promise
  const retiring = drafts.native(host)!
  const load = retiring.load()
  storage.getItem = read
  clearHostComposers(host)
  await drafts.removeHost(host)
  const reopened = drafts.native(host)!
  await reopened.load()
  gate.resolve(old)
  await load
  expect(retiring.ready).toBe(false)
  expect(await retiring.flush()).toBe(false)
  expect(drafts.get(draft.key)).toBeUndefined()
  expect(parkedComposer(draft.key)).toBeUndefined()
  expect(reopened.get(draft.key)).toBeUndefined()
  expect(records.has(host)).toBe(false)
})
