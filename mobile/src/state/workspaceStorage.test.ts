import { expect, test } from 'bun:test'
import type { Storage } from '../core/types'
import { WorkspaceStorage, type WorkspaceStorageIssue } from './workspaceStorage'

const first = { composer: '{"input":"first","pendingFirstSend":true}', attachments: '["first.png"]' }
const followup = { composer: '{"input":"next"}', attachments: '["next.jpg"]' }
const session = { type: 'sessionDraft', sessionId: 'chat' } as const
const queue = { type: 'sessionQueue', sessionId: 'chat' } as const
const retry = '[{"id":"retry","content":"first","firstSend":true,"attachments":["first.png"]}]'

function fixture() {
  const records = new Map<string, string>()
  const writes: string[] = []
  const storage: Storage = {
    async getItem(key) { return records.get(key) ?? null },
    async setItem(key, value) {
      writes.push(key)
      records.set(key, value)
    },
    async removeItem(key) { records.delete(key) },
  }
  const issues: WorkspaceStorageIssue[] = []
  async function open() {
    const page = new WorkspaceStorage(storage, issue => issues.push(issue)).bind('desk')
    await page.load()
    return page
  }
  return { records, writes, storage, issues, open }
}

test.each(['desk', '@ui'])('a future %s blocks edits and flush receipts until both documents load', async key => {
  const { records, writes, storage } = fixture()
  const current = {
    version: 1, preferences: {}, drafts: {}, sessionDrafts: {}, sequence: 0,
    extension: { opaque: true },
  }
  const future = JSON.stringify({ ...current, version: 2 })
  records.set(key, future)
  const page = new WorkspaceStorage(storage).bind('desk')
  await expect(page.load()!).rejects.toThrow('工作区数据无法读取')
  page.update({ ...queue, value: retry })
  page.update({ type: 'preference', key: 'agentmates-theme', value: 'dark' })
  expect(await page.flushDrafts!()).toBe(false)
  expect(writes).toEqual([])
  expect(records.get(key)).toBe(future)

  records.set(key, JSON.stringify(current))
  await page.load()
  page.update({ ...queue, value: retry })
  expect(await page.flushDrafts!()).toBe(true)
  expect(JSON.parse(records.get(key)!)).toMatchObject({ extension: current.extension })
  expect(page.snapshot()).toEqual({ queues: { chat: retry } })
})

test('a pending or failed read cannot overwrite a draft or acknowledge an unsaved edit', async () => {
  const { records, storage, writes } = fixture()
  records.set('desk', JSON.stringify({
    version: 1, preferences: {}, drafts: {}, sessionDrafts: { chat: { composer: 'saved' } }, sequence: 0,
  }))
  const read = storage.getItem
  const blocked = Promise.withResolvers<string | null>()
  storage.getItem = key => key === 'desk' ? blocked.promise : read(key)
  const page = new WorkspaceStorage(storage).bind('desk')
  page.update({ ...session, ...first })
  const loading = page.load()!
  page.update({ ...queue, value: retry })
  const receipt = page.flushDrafts!()
  blocked.reject(new Error('locked'))
  await expect(loading).rejects.toThrow('locked')
  expect(await receipt).toBe(false)
  page.update({ ...session, composer: null })
  expect(await page.flushDrafts!()).toBe(false)
  expect(writes).toEqual([])

  storage.getItem = read
  await page.load()
  expect(page.snapshot()).toEqual({ sessionDrafts: { chat: { composer: 'saved' } } })
  page.update({ ...session, composer: 'edited' })
  expect(await page.flushDrafts!()).toBe(true)
  expect(JSON.parse(records.get('desk')!).sessionDrafts.chat.composer).toBe('edited')
})

test('project names follow the bound device across reopen, replacement and removal', async () => {
  const { storage, records, writes } = fixture()
  const key = 'agentmates-sidebar-project-display-names'
  const names = JSON.stringify({ version: 1, names: { '/work/app': 'First' } })
  const pins = { 'agentmates-sidebar-pinned-projects': '["/work/app"]' }
  const previous = {
    version: 1, preferences: { ...pins, other: 'keep' }, drafts: {}, sessionDrafts: {}, sequence: 0, extension: true,
  }
  records.set('desk', JSON.stringify(previous))
  const workspace = new WorkspaceStorage(storage)
  const first = workspace.bind('desk')
  await first.load()
  expect(first.snapshot()).toEqual({ preferences: pins })
  first.update({ type: 'preference', key, value: names })
  first.update({ type: 'preference', key: key + '-other', value: 'ignored' })
  expect(await first.flushDrafts?.()).toBe(true)
  const second = workspace.bind('other')
  await second.load()
  first.update({ type: 'preference', key, value: null })
  expect(first.snapshot()).toEqual({ preferences: { ...pins, [key]: names } })
  expect(second.snapshot()).toEqual({})
  expect(writes).toEqual(['desk'])
  expect(JSON.parse(records.get('desk') ?? '{}')).toEqual({
    ...previous, preferences: { ...previous.preferences, [key]: names },
  })
  const reopened = new WorkspaceStorage(storage)
  const page = reopened.bind('desk')
  await page.load()
  expect(page.snapshot()).toEqual({ preferences: { ...pins, [key]: names } })
  await reopened.removeHost('desk')
  page.update({ type: 'preference', key, value: names })
  const replacement = reopened.bind('desk')
  await replacement.load()
  expect(replacement.snapshot()).toEqual({})
  expect(records.has('desk')).toBe(false)
})

test('memory-only editors can update immediately without advertising durable writes', () => {
  const page = new WorkspaceStorage().bind('desk')
  expect(page.load()).toBeUndefined()
  expect(page.flushDrafts).toBeUndefined()
  page.update({ ...session, ...first })
  page.update({ ...queue, value: retry })
  expect(page.snapshot()).toEqual({ sessionDrafts: { chat: first }, queues: { chat: retry } })
})

test('removal retires an in-flight flush and a replacement waits for deletion before loading', async () => {
  const { storage, records, writes } = fixture()
  const workspace = new WorkspaceStorage(storage)
  const page = workspace.bind('desk')
  await page.load()
  page.update({ ...session, ...first })
  expect(await page.flushDrafts!()).toBe(true)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const write = storage.setItem
  const removals: string[] = []
  storage.removeItem = async key => {
    removals.push(key)
    // Android removes the host's manifest and sidecar files together.
    for (const item of records.keys()) {
      if (item === key || item.startsWith(key + '.')) records.delete(item)
    }
  }
  storage.setItem = async (key, value) => {
    if (key === 'desk') {
      started.resolve()
      await release.promise
    }
    await write(key, value)
  }
  try {
    page.update({ ...queue, value: retry })
    const receipt = page.flushDrafts!()
    await started.promise
    const removed = Promise.all([workspace.removeHost('desk'), workspace.removeHost('desk')])
    expect(page.current()).toBe(false)
    expect(page.signal.aborted).toBe(true)
    const next = workspace.bind('desk')
    const loading = next.load()
    next.update({ ...session, composer: 'too early' })
    await Bun.sleep(0)
    const earlyReceipt = next.flushDrafts!()
    release.resolve()
    await removed
    expect(await receipt).toBe(false)
    expect(await earlyReceipt).toBe(false)
    await loading
    expect(removals).toEqual(['desk'])
    expect(records.size).toBe(0)
    expect(next.snapshot()).toEqual({})
    writes.length = 0
    page.update({ ...session, composer: 'stale' })
    next.update({ ...session, composer: 'new' })
    expect(await next.flushDrafts!()).toBe(true)
    expect(writes).toEqual(['desk'])
    expect(JSON.parse(records.get('desk')!).sessionDrafts).toEqual({ chat: { composer: 'new' } })
  } finally {
    release.resolve()
  }
})

test('flush follows the coalesced transfer even when an older manifest is still writing', async () => {
  const { open, storage, writes } = fixture()
  const page = await open()
  const write = storage.setItem
  const original = Promise.withResolvers<void>()
  const transfer = Promise.withResolvers<void>()
  const manifests = [original, transfer]
  storage.setItem = async (key, value) => {
    if (key === 'desk') await manifests.shift()?.promise
    await write(key, value)
  }
  try {
    page.update({ type: 'draft', origin: 'project', composer: 'first', attachments: first.attachments })
    await Bun.sleep(0)
    page.update({ ...session, fromProject: 'project', composer: first.composer })
    const receipts: boolean[] = []
    const flushed = page.flushDrafts!().then(saved => receipts.push(saved))
    page.update({ ...session, followup: true, ...followup })
    page.update({ ...session, followup: true, composer: 'latest' })
    original.resolve()
    await Bun.sleep(0)
    expect(receipts).toEqual([])
    expect((await open()).snapshot().drafts?.project?.composer).toBe('first')
    transfer.resolve()
    await flushed
    expect(receipts).toEqual([true])
    expect(writes).toEqual(['desk.1', 'desk', 'desk.2', 'desk'])
    expect((await open()).snapshot()).toEqual({
      sessionDrafts: { chat: first }, followupDrafts: { chat: { ...followup, composer: 'latest' } },
    })
  } finally {
    original.resolve()
    transfer.resolve()
  }
})

test.each(['desk.1', 'desk'])('flush reports a failed %s write and shares one explicit retry of the dirty draft', async key => {
  const { open, storage, issues, writes } = fixture()
  const page = await open()
  const write = storage.setItem
  let failures = 0
  storage.setItem = async (target, value) => {
    if (target === key) {
      failures++
      throw new Error('disk full')
    }
    await write(target, value)
  }
  page.update({ ...session, ...first })
  expect(await page.flushDrafts!()).toBe(false)
  await Bun.sleep(0)
  expect(failures).toBe(1)
  expect(issues).toEqual(['save'])
  expect((await open()).snapshot()).toEqual({})
  storage.setItem = write
  expect(await Promise.all([page.flushDrafts!(), page.flushDrafts!()])).toEqual([true, true])
  expect(await page.flushDrafts!()).toBe(true)
  expect(writes).toEqual(['desk.1', 'desk'])
  expect((await open()).snapshot().sessionDrafts).toEqual({ chat: first })
})

test('flush confirms the manifest before orphan cleanup and retries only the failed deletion on the next edit', async () => {
  const { open, storage, issues, records } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  await Bun.sleep(0)
  const remove = storage.removeItem
  const cleanup = Promise.withResolvers<void>()
  storage.removeItem = async () => {
    await cleanup.promise
    throw new Error('cannot delete')
  }
  try {
    page.update({ ...session, composer: 'text', attachments: '[]' })
    const receipts: boolean[] = []
    void page.flushDrafts!().then(saved => receipts.push(saved))
    await Bun.sleep(0)
    expect(receipts).toEqual([true])
    expect((await open()).snapshot().sessionDrafts).toEqual({ chat: { composer: 'text' } })
  } finally {
    cleanup.resolve()
    storage.removeItem = remove
  }
  await Bun.sleep(0)
  expect(issues).toEqual([])
  expect(records.has('desk.1')).toBe(true)
  page.update({ ...session, composer: 'next' })
  expect(await page.flushDrafts!()).toBe(true)
  await Bun.sleep(0)
  expect(records.has('desk.1')).toBe(false)
})

test('cold start restores the pending first send and the next edit with independent attachments', async () => {
  const { open } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...session, followup: true, composer: '{"input":"edited"}' })
  await Bun.sleep(0)

  expect((await open()).snapshot()).toEqual({
    sessionDrafts: { chat: first },
    followupDrafts: { chat: { ...followup, composer: '{"input":"edited"}' } },
  })
})

test('the first receipt promotes only its own follow-up and moves the attachment without rewriting it', async () => {
  const { open, records, writes } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...session, sessionId: 'other', composer: 'pending' })
  page.update({ ...session, sessionId: 'other', followup: true, composer: 'typing' })
  await Bun.sleep(0)

  const restored = await open()
  writes.length = 0
  restored.update({ ...session, composer: null })
  await Bun.sleep(0)
  expect(writes).toEqual(['desk'])
  expect([...records.values()]).not.toContain(first.attachments)
  const next = await open()
  expect(next.snapshot()).toEqual({
    sessionDrafts: { chat: followup, other: { composer: 'pending' } },
    followupDrafts: { other: { composer: 'typing' } },
  })

  next.update({ ...session, composer: null })
  await Bun.sleep(0)
  expect([...records.values()]).not.toContain(followup.attachments)
  expect((await open()).snapshot().sessionDrafts).toEqual({ other: { composer: 'pending' } })
})

test('a rejected first send replaces the queue and promotes the next draft in one manifest commit', async () => {
  const { open, records, writes } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...queue, value: '[{"id":"old"}]' })
  await Bun.sleep(0)
  writes.length = 0
  page.update({ ...queue, value: retry, settleFirst: true })
  await Bun.sleep(0)

  expect(writes.filter(key => key === 'desk')).toHaveLength(1)
  expect(writes).toHaveLength(2)
  expect([...records.values()]).not.toContain(first.attachments)
  expect([...records.values()]).not.toContain('[{"id":"old"}]')
  const next = await open()
  expect(next.snapshot()).toEqual({ sessionDrafts: { chat: followup }, queues: { chat: retry } })
  next.update({ ...queue, value: null })
  await Bun.sleep(0)
  expect((await open()).snapshot()).toEqual({ sessionDrafts: { chat: followup } })
  expect([...records.values()]).not.toContain(retry)
})

test('a follow-up and both forms of settlement reject cross-session transfers', async () => {
  const { open, writes } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...session, sessionId: 'other', composer: 'keep' })
  await Bun.sleep(0)
  const before = page.snapshot()
  writes.length = 0

  page.update({ ...session, sessionId: 'other', followup: true, fromSession: 'chat', composer: 'moved' })
  page.update({ ...session, composer: null, fromSession: 'other' })
  const invalidQueue = { ...queue, value: retry, settleFirst: true, fromSession: 'other' } as const
  page.update(invalidQueue)
  await Bun.sleep(0)
  expect(page.snapshot()).toEqual(before)
  expect(writes).toEqual([])
})

test('malformed bridge flags cannot clear a draft or enqueue a retry', async () => {
  const { open } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update(JSON.parse('{"type":"sessionDraft","sessionId":"chat","composer":null,"followup":"true"}'))
  page.update(JSON.parse('{"type":"sessionQueue","sessionId":"chat","value":"[{}]","settleFirst":1}'))
  await Bun.sleep(0)
  expect((await open()).snapshot()).toEqual({ sessionDrafts: { chat: first }, followupDrafts: { chat: followup } })
})

test('discarding the next edit or clearing the queue preserves the first send until it settles', async () => {
  const { open, records } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...queue, value: '[{"id":"old"}]' })
  await Bun.sleep(0)

  page.update({ ...session, followup: true, composer: null })
  page.update({ ...queue, value: null, settleFirst: true })
  page.update({ ...queue, value: '', settleFirst: true })
  page.update({ ...queue, value: '[]', settleFirst: true })
  await Bun.sleep(0)
  expect([...records.values()]).not.toContain(followup.attachments)
  const next = await open()
  expect(next.snapshot()).toEqual({ sessionDrafts: { chat: first } })
  next.update({ ...queue, value: retry, settleFirst: true })
  await Bun.sleep(0)
  expect((await open()).snapshot()).toEqual({ queues: { chat: retry } })
  expect([...records.values()]).not.toContain(first.attachments)
})

test.each(['queue file', 'manifest'])('a failed %s write keeps the old drafts until a complete retry commits', async failed => {
  const { open, storage, issues, records } = fixture()
  const page = await open()
  page.update({ ...session, ...first })
  page.update({ ...session, followup: true, ...followup })
  page.update({ ...queue, value: '[{"id":"old"}]' })
  await Bun.sleep(0)
  const before = page.snapshot()
  const save = storage.setItem
  storage.setItem = async (key, value) => {
    const kind = key === 'desk' ? 'manifest' : 'queue file'
    if (kind === failed) throw new Error('disk full')
    await save(key, value)
  }
  page.update({ ...queue, value: retry, settleFirst: true })
  await Bun.sleep(0)
  expect(issues).toEqual(['save'])
  expect((await open()).snapshot()).toEqual(before)
  expect(page.snapshot()).toEqual({ sessionDrafts: { chat: followup }, queues: { chat: retry } })

  storage.setItem = save
  page.update({ ...session, composer: 'continue typing' })
  await Bun.sleep(0)
  expect((await open()).snapshot()).toEqual({
    sessionDrafts: { chat: { composer: 'continue typing', attachments: followup.attachments } },
    queues: { chat: retry },
  })
  expect([...records.values()]).not.toContain(first.attachments)
  expect([...records.values()]).not.toContain('[{"id":"old"}]')
})

test('numeric extensions survive preference changes, draft transfers, deletion and restart', async () => {
  const { records, open } = fixture()
  const composer = JSON.stringify({ input: 'quoted "9007199254740993" and \\1e400' })
  records.set('desk', `{
    "version":1,"sequence":0,"preferences":{"futureId":9007199254740993},
    "drafts":{"project":{"composer":"old","futureId":9007199254740995}},
    "sessionDrafts":{"other":{"composer":"discard","futureId":9007199254740992}},
    "extra":{"values":[1e400,-0,0.1234567890123456789,1e-400],"2":9007199254740997}
  }`)
  records.set('@ui', '{"version":1,"sequence":0,"preferences":{},"drafts":{},"sessionDrafts":{},"extra":9007199254740993}')
  const page = await open()
  page.update({ type: 'preference', key: 'agentmates-theme', value: 'dark' })
  page.update({ type: 'preference', key: 'agentmates-sidebar-pinned-projects', value: '[]' })
  page.update({ ...session, composer, fromProject: 'project' })
  page.update({ ...session, sessionId: 'other', composer: null })
  expect(await page.flushDrafts!()).toBe(true)
  const next = await open()
  expect(next.snapshot()).toEqual({
    preferences: { 'agentmates-theme': 'dark', 'agentmates-sidebar-pinned-projects': '[]' },
    sessionDrafts: { chat: { composer } },
  })
  next.update({ ...session, sessionId: 'moved', composer, fromSession: 'chat' })
  expect(await next.flushDrafts!()).toBe(true)
  expect(records.get('@ui')).toContain('"extra":9007199254740993')
  const saved = records.get('desk')!
  expect(saved).toContain('"futureId":9007199254740993')
  expect(saved).toContain('"futureId":9007199254740995')
  expect(saved).not.toContain('9007199254740992')
  expect(saved).toContain('"2":9007199254740997')
  expect(saved).toContain('[1e400,-0,0.1234567890123456789,1e-400]')
  expect((await open()).snapshot().sessionDrafts).toEqual({ moved: { composer } })
})

test('numeric extensions survive a native attachment failure and the next successful commit', async () => {
  const { records, storage } = fixture()
  records.set('desk', `{
    "version":1,"sequence":0,"preferences":{},"drafts":{},"sessionDrafts":{},
    "nativeDrafts":{"old":{"composer":"original","futureId":9007199254740993}}
  }`)
  const set = storage.setItem
  storage.setItem = async (key, value) => {
    if (key === 'desk.1') throw Error('disk full')
    await set(key, value)
  }
  const native = (await new WorkspaceStorage(storage).loadNative('desk'))!
  native.update('new', first, 'new', 'old')
  expect(await native.flush('new')).toBe(false)
  expect(records.get('desk')).toContain('"futureId":9007199254740993')
  expect(JSON.parse(records.get('desk')!).nativeDrafts.new.file).toBeUndefined()
  storage.setItem = set
  expect(await native.flush('new')).toBe(true)
  expect(records.get('desk')).toContain('"futureId":9007199254740993')
  expect((await new WorkspaceStorage(storage).loadNative('desk'))?.entries).toEqual({ new: first })
})

test('a version 1 manifest without follow-ups retains existing fields when typing and promoting a new draft', async () => {
  const { open, records } = fixture()
  const legacy = {
    version: 1, preferences: { custom: 'keep' }, extension: { enabled: true },
    drafts: { project: { composer: 'unrelated', extra: 1 } }, activeDraft: 'project',
    sessionDrafts: { chat: { composer: first.composer, file: 1, extra: 2 } }, sequence: 1,
  }
  records.set('desk', JSON.stringify(legacy))
  records.set('desk.1', first.attachments)
  const page = await open()
  expect(page.snapshot().followupDrafts).toBeUndefined()
  page.update({ ...session, followup: true, composer: 'new' })
  await Bun.sleep(0)
  const saved = JSON.parse(records.get('desk')!)
  expect(saved).toMatchObject(legacy)
  saved.followupDrafts.chat.extension = 'retain on promotion'
  records.set('desk', JSON.stringify(saved))

  const next = await open()
  next.update({ ...session, composer: null })
  await Bun.sleep(0)
  expect(JSON.parse(records.get('desk')!)).toMatchObject({
    ...legacy, sessionDrafts: { chat: { composer: 'new', extension: 'retain on promotion' } },
  })
  expect((await open()).snapshot().sessionDrafts).toEqual({ chat: { composer: 'new' } })
})

test('a missing follow-up attachment reports the loss and leaves both texts and the first attachment intact', async () => {
  const { open, issues, records } = fixture()
  records.set('desk', JSON.stringify({
    version: 1, preferences: {}, drafts: {}, sequence: 2,
    sessionDrafts: { chat: { composer: first.composer, file: 1 } },
    followupDrafts: { chat: { composer: followup.composer, file: 2 } },
  }))
  records.set('desk.1', first.attachments)
  const restored = await open()
  expect(issues).toEqual(['attachment'])
  expect(restored.snapshot()).toEqual({
    sessionDrafts: { chat: first },
    followupDrafts: { chat: { composer: followup.composer } },
  })
})
