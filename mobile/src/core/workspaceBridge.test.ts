import { expect, spyOn, test } from 'bun:test'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { Drafts, type Storage } from '../state/storage'
import { bytesToBase64 } from './base64'
import { ApiClient, type FetchAdapter } from './client'
import { phoneId } from './localRuntime'
import type { SocketLike, SocketFactory } from './sessionTransport'
import type { Host } from './types'
import { encodeVoiceWav } from './voiceWav'
import { createWorkspaceBridge } from './workspaceBridge'

const sessionId = 'e46a17fc-a381-42af-bab6-ed9d2135661b'
const local: Host = { id: phoneId, name: '此手机', url: 'http://127.0.0.1:40888', auth: 'lan' }
const paired: Host = { id: 'desk', name: 'Desk', url: 'https://desk.example.org', auth: 'remote' }
const lan: Host = { ...paired, url: 'http://192.168.1.2:3456', auth: 'lan' }
const credential = 'fixture-credential'
const tick = () => Bun.sleep(0)

type WorkspaceHost = Parameters<typeof createWorkspaceBridge>[0]
function workspace(host: Host, fetch: FetchAdapter = async () => Response.json({}), drafts = new Drafts(),
  pickImages?: WorkspaceHost['pickImages'], saveExport?: WorkspaceHost['saveExport']) {
  const events: WorkspaceEvent[] = []
  const actions: unknown[] = []
  const sent: string[] = []
  const connections: Parameters<SocketFactory>[0][] = []
  const sockets: SocketLike[] = []
  const bridge = createWorkspaceBridge({
    drafts,
    client: new ApiClient(host, credential, { fetch }),
    credential,
    projectRoot: '/private/project',
    pickImages,
    saveExport,
    post(event) { events.push(event) },
    navigate(page, section) { actions.push(section ? [page, section] : page) },
    openExternal(url) { actions.push(url) },
    openFiles(id) { actions.push(id) },
    openFile(id, path) { actions.push({ id, path }) },
    onPhoneActivity() { actions.push('activity') },
    startup(ok) { actions.push(ok) },
    setBackEnabled(value) { actions.push(value) },
    socketFactory(options) {
      connections.push(options)
      const socket: SocketLike = {
        readyState: 1,
        onopen: null, onmessage: null, onclose: null, onerror: null,
        send(data) { sent.push(data) },
        close() {
          this.readyState = 3
          this.onclose?.({ code: 1000 })
        },
      }
      sockets.push(socket)
      return socket
    },
  })
  const send = (message: unknown) => bridge.receive(JSON.stringify(message))
  return { ...bridge, events, actions, sent, connections, sockets, send }
}

function privateStorage() {
  const records = new Map<string, string>()
  const writes: string[] = []
  const storage: Storage = {
    async getItem(key) { return records.get(key) ?? null },
    async setItem(key, value) { writes.push(key); records.set(key, value) },
    async removeItem(key) { records.delete(key) },
  }
  return { records, writes, storage }
}

test.each([local, lan, paired])('only the active, ready document can pick images on $name', async host => {
  const calls: string[] = []
  const image = { name: '拍照.jpg', data: 'YQ==', uri: 'file:///local', path: '/private/photo' }
  const page = workspace(host, undefined, undefined, async source => {
    calls.push(source)
    return source === 'camera' ? [image] : []
  })
  const pick = { type: 'pickImages', source: 'camera', id: 1 }
  page.send(pick)
  page.send({ type: 'hello' })
  expect(page.events[0]).toMatchObject({ photoPicker: true })
  page.send(pick)
  page.send({ type: 'ready' })
  page.send({ ...pick, id: 2, source: 'files' })
  expect(calls).toEqual([])
  page.send({ ...pick, id: 3 })
  page.send({ ...pick, id: 3 })
  page.send({ ...pick, id: 4 })
  await tick()
  expect(page.events.filter(e => e.type === 'response' && e.id === 3)).toEqual([
    { type: 'response', id: 3, status: 200, body: [{ name: '拍照.jpg', data: 'YQ==' }] },
  ])
  expect(page.events).toContainEqual({ type: 'response', id: 4, status: 200, body: [] })
  page.send({ ...pick, source: 'photos', id: 5 })
  await tick()
  expect(page.events.at(-1)).toEqual({ type: 'response', id: 5, status: 200, body: [] })
  expect(calls).toEqual(['camera', 'photos'])
  expect(JSON.stringify(page.events)).not.toContain('/private/photo')
  page.dispose()
})

test.each(['abort', 'host', 'dispose', 'failed'])('drops a late image after %s', async action => {
  const drafts = new Drafts()
  const selected = Promise.withResolvers<{ name: string; data: string }[]>()
  const page = workspace(lan, undefined, drafts, () => selected.promise)
  page.send({ type: 'hello' })
  page.send({ type: 'ready' })
  page.send({ type: 'pickImages', source: 'photos', id: 1 })
  if (action === 'abort') page.send({ type: 'cancel', id: 1 })
  if (action === 'host') drafts.workspace.bind(local.id)
  if (action === 'dispose') page.dispose()
  if (action === 'failed') page.send({ type: 'failed' })
  selected.resolve([{ name: 'late.jpg', data: 'YQ==' }])
  await tick()
  expect(page.events).toHaveLength(1)
  page.dispose()
})

test('image permission, read errors and the complete UTF-8 response limit are reported without exposing native errors', async () => {
  let count = 0
  const page = workspace(paired, undefined, undefined, async () => {
    count++
    if (count === 1) throw Object.assign(new Error('/private/permission'), { name: 'NotAllowedError' })
    if (count === 2) throw new Error('/private/image')
    return [{ name: '照片'.repeat(20) + '.jpg', data: 'A'.repeat(1024 * 1024 - 100) }]
  })
  page.send({ type: 'hello' })
  page.send({ type: 'ready' })
  for (const [offset, status] of [403, 500, 413].entries()) {
    const id = offset + 1
    page.send({ type: 'pickImages', source: 'camera', id })
    await tick()
    expect(page.events.at(-1)).toEqual({ type: 'response', id, status })
  }
  page.dispose()
})

test.each([local, lan, paired])('gallery exports check the picked filename against the original raster bytes on $name', async host => {
  const files: { name: string; bytes: Uint8Array; mimeType: string }[] = []
  const page = workspace(host, undefined, undefined, undefined, async file => {
    files.push(file)
    return true
  })
  page.send({ type: 'hello' })
  page.send({ type: 'ready' })
  const jpeg = new Uint8Array([255, 216, 255, 224])
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])
  const gif = new TextEncoder().encode('GIF89a01')
  const webp = new TextEncoder().encode('RIFF0000WEBPdata')
  const samples = { png, jpg: jpeg, jpeg, gif, webp }
  let id = 0
  for (const [ext, bytes] of Object.entries(samples)) {
    const name = 'agentmates-image-123.' + ext
    page.send({ type: 'saveExport', id: ++id, name, data: bytesToBase64(bytes) })
    await tick()
    expect(page.events.at(-1)).toEqual({ type: 'response', id, status: 200 })
    expect(files.at(-1)).toEqual({ name, bytes, mimeType: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) })
  }
  for (const [ext, bytes] of Object.entries({
    svg: png, png: gif, webp: new TextEncoder().encode('RIFF0000WAVEdata'), jpeg: webp, gif: jpeg,
    '1/1.png': png, 'png.exe': png,
  })) {
    page.send({ type: 'saveExport', id: ++id, name: 'agentmates-image-1.' + ext, data: bytesToBase64(bytes) })
    await tick()
    expect(page.events.at(-1)).toEqual({ type: 'response', id, status: 400 })
  }
  expect(files).toHaveLength(5)
  page.dispose()
})

test.each([local, lan, paired])('Markdown requires this document’s matching history, UTF-8 and generated file name on $name', async host => {
  const files: string[] = []
  const page = workspace(host, async () => Response.json({ messages: [] }), undefined, undefined, async file => {
    files.push(file.name)
    return true
  })
  const request = { type: 'request', method: 'GET', path: '/api/sessions/' + sessionId + '/messages?mode=full' }
  const markdown = { type: 'saveExport', name: '任务.md', sessionId, data: bytesToBase64(new TextEncoder().encode('# 任务\n')) }
  let id = 0
  const send = async (message: object, status: number) => {
    page.send({ ...message, id: ++id })
    await tick()
    expect(page.events.at(-1)).toMatchObject({ type: 'response', id, status })
  }
  try {
    page.send({ type: 'hello' })
    page.send({ type: 'ready' })
    await send(markdown, 400)
    await send(request, 200)
    const heading = new TextEncoder().encode('# 任务\n\n')
    for (const invalid of [
      { sessionId: undefined }, { sessionId: 'other' }, { sessionId: '7882b366-b615-4160-947d-87b358dcf34c' },
      { name: '../任务.md' }, { name: '目录\\任务.md' }, { name: '其他.md' }, { name: '任务.md.exe' },
      { path: 'content://external/file' }, { data: 'UEsDBAE=' }, { data: '***=' },
      { data: bytesToBase64(Uint8Array.from([...heading, 0xc3, 0x28, 10])) },
      { data: bytesToBase64(Uint8Array.from([...heading, 0, 10])) },
      { data: 'A'.repeat(12 * 1024 * 1024 + 4) },
    ]) await send({ ...markdown, ...invalid }, 400)
    expect(files).toEqual([])
    await send(markdown, 200)
    await send(markdown, 400)
    expect(files).toEqual(['任务.md'])
  } finally {
    page.dispose()
  }
})

test.each([local, lan, paired])('saves only generated themes and activity pictures through the active native picker on $name', async host => {
  const files: unknown[] = []
  const page = workspace(host, undefined, undefined, undefined, async file => {
    files.push(file)
    if (files.length === 3) throw new Error('file:///private/fixture')
    return files.length === 1
  })
  const zip = { type: 'saveExport', name: '夜色.echoflow-skin.zip', data: 'UEsDBAE=' }
  const png = { type: 'saveExport', name: 'agentmates-token-usage-20261229.png', data: 'iVBORw0KGgoB' }
  page.send({ type: 'hello' })
  expect(page.events[0]).toMatchObject({ fileExport: true })
  page.send({ ...zip, id: 1 })
  page.send({ type: 'ready' })
  for (const [index, entry] of [
    { ...zip, name: '../x.echoflow-skin.zip' }, { ...zip, name: 'raw.zip' },
    { ...png, name: 'report.png' }, { ...png, data: zip.data }, { ...zip, data: png.data },
    { ...png, data: png.data + '*===' }, { ...zip, data: 'A'.repeat(12 * 1024 * 1024 + 4) },
  ].entries()) {
    const id = index + 2
    page.send({ ...entry, id })
    await tick()
    expect(page.events.at(-1)).toMatchObject({ type: 'response', id, status: 400 })
  }
  expect(files).toEqual([])
  page.send({ ...zip, id: 9 })
  page.send({ ...zip, id: 9 })
  page.send({ ...png, id: 10 })
  await tick()
  expect(page.events).toContainEqual({ type: 'response', id: 9, status: 200 })
  expect(page.events).toContainEqual({ type: 'response', id: 10, status: 204 })
  page.send({ ...png, id: 11 })
  await tick()
  expect(page.events.at(-1)).toEqual({ type: 'response', id: 11, status: 204 })
  expect(files).toEqual([
    { name: zip.name, mimeType: 'application/zip', bytes: new Uint8Array([80, 75, 3, 4, 1]) },
    { name: png.name, mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]) },
  ])
  page.send({ ...zip, id: 12 })
  await tick()
  expect(page.events.at(-1)).toEqual({ type: 'response', id: 12, status: 500 })
  page.dispose()
})

test.each(['cancel', 'failed', 'dispose', 'change'])('stops export before a pending directory selection can write after %s', async action => {
  const drafts = new Drafts()
  let current: AbortSignal | undefined
  const exported = Promise.withResolvers<boolean>()
  const page = workspace(local, undefined, drafts, undefined, async (_file, signal) => {
    current = signal
    return exported.promise
  })
  page.send({ type: 'hello' })
  page.send({ type: 'ready' })
  page.send({ type: 'saveExport', name: '夜色.echoflow-skin.zip', data: 'UEsDBAE=', id: 1 })
  expect(current?.aborted).toBe(false)
  if (action === 'dispose') page.dispose()
  if (action === 'change') drafts.workspace.bind(paired.id)
  else page.send({ type: action, id: 1 })
  expect(current?.aborted).toBe(true)
  exported.resolve(false)
  await tick()
  expect(page.events).toHaveLength(1)
  page.dispose()
})

test('flushDrafts never advertises or acknowledges durability for legacy memory-only drafts', async () => {
  const page = workspace(local)
  try {
    page.send({ type: 'hello' })
    expect(page.events[0]).not.toHaveProperty('durableDrafts')
    page.send({ type: 'flushDrafts', id: 1 })
    await tick()
    expect(page.events[1]).toEqual({ type: 'response', id: 1, status: 507 })
  } finally {
    page.dispose()
  }
})

test('flushDrafts shares request IDs and confirms a failed first transfer only after a successful retry', async () => {
  const { records, storage } = privateStorage()
  const page = workspace(local, undefined, new Drafts(storage))
  try {
    page.send({ type: 'hello' })
    await tick()
    const write = storage.setItem
    page.send({ type: 'draft', origin: '/project', composer: 'original', attachments: '["photo"]' })
    await tick()
    const original = records.get(phoneId)
    storage.setItem = async () => { throw Error('private path') }
    page.send({ type: 'sessionDraft', sessionId, fromProject: '/project', composer: 'pending' })
    page.send({ type: 'connect', id: 2, sessionId })
    for (const id of [0, 1, 2, 3.5, 3, 3]) page.send({ type: 'flushDrafts', id })
    page.send({ type: 'connect', id: 3, sessionId })
    await tick()
    expect(page.events.slice(1)).toEqual([{ type: 'response', id: 3, status: 507 }])
    expect(page.connections).toHaveLength(1)
    expect(records.get(phoneId)).toBe(original)
    storage.setItem = write
    page.send({ type: 'flushDrafts', id: 4 })
    await tick()
    expect(page.events[2]).toEqual({ type: 'response', id: 4, status: 204 })
    const restored = new Drafts(storage).workspace.bind(phoneId)
    await restored.load()
    expect(restored.snapshot()).toEqual({ sessionDrafts: { [sessionId]: { composer: 'pending', attachments: '["photo"]' } } })
  } finally {
    page.dispose()
  }
})

test.each(['cancel', 'switch', 'replace', 'remove', 'dispose'])('a pending flushDrafts receipt is retired on %s', async action => {
  const { records, storage } = privateStorage()
  const drafts = new Drafts(storage)
  const page = workspace(paired, undefined, drafts)
  const write = storage.setItem
  const blocked = Promise.withResolvers<void>()
  storage.setItem = async (key, value) => {
    if (key === paired.id) await blocked.promise
    await write(key, value)
  }
  try {
    page.send({ type: 'hello' })
    await tick()
    page.send({ type: 'sessionDraft', sessionId, composer: 'pending' })
    page.send({ type: 'flushDrafts', id: 1 })
    await tick()
    expect(page.events).toHaveLength(1)
    if (action === 'cancel') {
      page.send({ type: 'cancel', id: 1 })
      page.send({ type: 'flushDrafts', id: 2 })
    }
    if (action === 'switch') {
      const other = workspace(local, undefined, drafts)
      try {
        other.send({ type: 'hello' })
        await tick()
        other.send({ type: 'flushDrafts', id: 1 })
        await tick()
        expect(other.events[1]).toEqual({ type: 'response', id: 1, status: 204 })
      } finally {
        other.dispose()
      }
    }
    if (action === 'replace') drafts.workspace.bind(paired.id)
    if (action === 'dispose') page.dispose()
    const removal = action === 'remove' ? drafts.removeHost(paired.id) : undefined
    blocked.resolve()
    await removal
    await tick()
    expect(page.events[0]).toMatchObject({ type: 'welcome', durableDrafts: true })
    expect(page.events.slice(1)).toEqual(action === 'cancel' ? [{ type: 'response', id: 2, status: 204 }] : [])
    expect(records.has(paired.id)).toBe(action !== 'remove')
  } finally {
    blocked.resolve()
    page.dispose()
  }
})

test('restores desktop preferences, project and session drafts on cold start without leaking host data', async () => {
  const { records, writes, storage } = privateStorage()
  const a = workspace(local, undefined, new Drafts(storage))
  a.send({ type: 'hello' })
  a.send({ type: 'hello' })
  await tick()
  expect(a.events).toHaveLength(1)
  const tabs = '{"openTabs":[{"sessionId":"private","title":"Private"}],"extension":true}'
  for (const [key, value] of Object.entries({
    'agentmates-locale': 'zh-TW', 'agentmates-open-tabs': tabs, 'agentmates-theme': 'dark',
    'agentmates-h5-token': 'fake-secret', 'unknown': 'nonsync',
  })) a.send({ type: 'preference', key, value })
  const attachments = JSON.stringify([{ name: 'long.png', data: 'x'.repeat(2100000) }])
  a.send({ type: 'draft', origin: 'A', composer: 'first', attachments })
  a.send({ type: 'draft', origin: 'B', composer: 'second', attachments: '[]' })
  a.send({ type: 'sessionDraft', sessionId, composer: 'follow-up' })
  await tick()
  const fileWrites = writes.filter(key => key.includes('.')).length
  a.send({ type: 'draft', origin: 'A', composer: 'first edited' })
  a.dispose()
  a.send({ type: 'draft', origin: 'A', composer: null })
  await tick()
  expect(writes.filter(key => key.includes('.'))).toHaveLength(fileWrites)
  expect([...records.values()].join('')).not.toMatch(/fake-secret|nonsync|fixture-credential/)
  const afterRestart = new Drafts(storage)
  const b = workspace(paired, undefined, afterRestart)
  b.send({ type: 'hello' })
  await tick()
  const desk = b.events[0]
  if (desk?.type !== 'welcome') throw Error('Missing desk welcome')
  expect(desk.preferences).toEqual({ 'agentmates-locale': 'zh-TW', 'agentmates-theme': 'dark' })
  expect(desk.drafts).toBeUndefined()
  expect(desk.sessionDrafts).toBeUndefined()
  b.send({ type: 'preference', key: 'agentmates-theme', value: null })
  b.send({ type: 'draft', origin: 'A', composer: 'desk only' })
  b.dispose()
  const restored = workspace(local, undefined, afterRestart)
  restored.send({ type: 'hello' })
  await tick()
  const welcome = restored.events[0]
  if (welcome?.type !== 'welcome') throw Error('Missing phone welcome')
  expect(welcome.preferences).toEqual({ 'agentmates-locale': 'zh-TW', 'agentmates-open-tabs': tabs })
  expect(welcome.drafts?.A).toEqual({ composer: 'first edited', attachments })
  expect(welcome.drafts?.B?.composer).toBe('second')
  expect(welcome.activeDraft).toBe('A')
  expect(welcome.sessionDrafts?.[sessionId]?.composer).toBe('follow-up')
  restored.send({ type: 'draft', origin: 'B', composer: null })
  restored.send({ type: 'sessionDraft', sessionId, composer: null })
  restored.dispose()
  await afterRestart.removeHost(paired.id)
  const final = workspace(local, undefined, new Drafts(storage))
  final.send({ type: 'hello' })
  await tick()
  expect(final.events[0]).toMatchObject({ activeDraft: 'A', drafts: { A: { composer: 'first edited' } } })
  expect([...records.values()].join('')).not.toMatch(/desk only|follow-up|second/)
  final.dispose()
})

test('queued messages survive draft edits and restart, remain private to one device and are removed independently', async () => {
  const { records, storage } = privateStorage()
  const value = JSON.stringify([{ id: 'queued', content: 'reply', attachments: [{ name: 'big', data: 'a'.repeat(200_000) }] }])
  const page = workspace(local, undefined, new Drafts(storage))
  page.send({ type: 'hello' })
  await tick()
  page.send({ type: 'sessionQueue', sessionId, value })
  page.send({ type: 'sessionDraft', sessionId, composer: '1', attachments: '["separate"]' })
  await tick()
  page.send({ type: 'sessionDraft', sessionId, composer: null })
  await tick()
  page.dispose()
  expect(records.get(local.id)).not.toContain('reply')
  expect([...records.values()]).toContain(value)
  const restart = new Drafts(storage)
  const other = workspace(paired, undefined, restart)
  other.send({ type: 'hello' })
  await tick()
  expect(other.events[0]).not.toHaveProperty('queues')
  other.dispose()
  const current = workspace(local, undefined, restart)
  current.send({ type: 'hello' })
  await tick()
  expect(current.events[0]).toMatchObject({ queues: { [sessionId]: value } })
  current.send({ type: 'sessionDraft', sessionId, composer: '2' })
  current.send({ type: 'sessionQueue', sessionId, value: null })
  await tick()
  current.dispose()
  const again = workspace(local, undefined, new Drafts(storage))
  again.send({ type: 'hello' })
  await tick()
  expect(again.events[0]).not.toHaveProperty('queues')
  expect(again.events[0]).toMatchObject({ sessionDrafts: { [sessionId]: { composer: '2' } } })
  expect([...records.values()]).not.toContain(value)
  again.dispose()
})

test.each(['', '/project'])('moves the original project %s to the new session in one commit without copying the attachment', async origin => {
  const { records, writes, storage } = privateStorage()
  const page = workspace(local, undefined, new Drafts(storage))
  page.send({ type: 'hello' })
  await tick()
  const attachments = '[{"name":"notes.md"}]'
  page.send({ type: 'draft', origin, composer: 'submit', attachments })
  page.send({ type: 'draft', origin: '/other', composer: 'keep', attachments: '["other"]' })
  await tick()
  const pending = JSON.stringify({ input: 'submit', pendingFirstSend: true })
  writes.length = 0
  page.send({ type: 'sessionDraft', sessionId, fromProject: origin, composer: pending })
  await tick()
  expect(writes).toEqual([phoneId])
  expect(records.size).toBe(3)
  const next = workspace(local, undefined, new Drafts(storage))
  next.send({ type: 'hello' })
  await tick()
  const welcome = next.events[0]
  if (welcome?.type !== 'welcome') throw Error('Missing welcome')
  expect(welcome.drafts).toEqual({ '/other': { composer: 'keep', attachments: '["other"]' } })
  expect(welcome.activeDraft).toBe('/other')
  expect(welcome.sessionDrafts).toEqual({ [sessionId]: { composer: pending, attachments } })
  next.send({ type: 'sessionDraft', sessionId, composer: null })
  await tick()
  expect(records.size).toBe(2)
  expect([...records.values()]).toContain('["other"]')
})

test('moves a returned first turn to another empty session in one manifest write', async () => {
  const { records, writes, storage } = privateStorage()
  const page = workspace(paired, undefined, new Drafts(storage))
  page.send({ type: 'hello' })
  await tick()
  const nextId = 'new-project-session'
  const attachments = '[{"name":"notes.md"}]'
  page.send({ type: 'sessionDraft', sessionId, composer: 'retry', attachments })
  await tick()
  writes.length = 0
  page.send({ type: 'sessionDraft', sessionId: nextId, fromSession: sessionId, composer: 'moved' })
  await tick()
  expect(writes).toEqual([paired.id])
  expect(records.size).toBe(2)
  const next = workspace(paired, undefined, new Drafts(storage))
  next.send({ type: 'hello' })
  await tick()
  expect(next.events[0]).toMatchObject({ sessionDrafts: { [nextId]: { composer: 'moved', attachments } } })
  if (next.events[0]?.type !== 'welcome') throw Error('Missing welcome')
  expect(next.events[0].sessionDrafts?.[sessionId]).toBeUndefined()
  next.send({ type: 'sessionDraft', sessionId: 'late', fromSession: sessionId, composer: 'stale' })
  await tick()
  expect(writes).toEqual([paired.id])
  next.dispose()
  page.dispose()
})

test('retains the project on a failed transfer and commits its attachment with the recovered editor on retry', async () => {
  const { records, storage } = privateStorage()
  const setItem = storage.setItem
  const warnings: string[] = []
  const page = workspace(local, undefined, new Drafts(storage, issue => warnings.push(issue)))
  page.send({ type: 'hello' })
  await tick()
  page.send({ type: 'draft', origin: '/my-project', composer: 'original', attachments: '["photo"]' })
  await tick()
  const committed = new Map(records)
  storage.setItem = async () => { throw new Error('disk full') }
  page.send({ type: 'sessionDraft', sessionId, fromProject: '/my-project', composer: 'pending' })
  await tick()
  expect(warnings).toEqual(['save'])
  expect(records).toEqual(committed)
  storage.setItem = setItem
  page.send({ type: 'sessionDraft', sessionId, composer: 'restored' })
  await tick()
  const next = workspace(local, undefined, new Drafts(storage))
  next.send({ type: 'hello' })
  await tick()
  expect(next.events[0]).toEqual({
    type: 'welcome', name: local.name, projectRoot: '/private/project', durableDrafts: true,
    sessionDrafts: { [sessionId]: { composer: 'restored', attachments: '["photo"]' } },
  })
})

test('retries a failed save without losing the last committed draft or orphaning superseded attachments', async () => {
  const { records, storage } = privateStorage()
  const write = storage.setItem
  let full = false
  let warnings = 0
  storage.setItem = async (key, value) => {
    if (full && key === local.id) throw new Error('storage full')
    await write(key, value)
  }
  const a = workspace(local, undefined, new Drafts(storage, () => { warnings++ }))
  a.send({ type: 'hello' })
  await tick()
  const draft = { type: 'draft', origin: 'project' }
  a.send({ ...draft, composer: 'original', attachments: '["one"]' })
  await tick()
  full = true
  a.send({ ...draft, composer: 'changed', attachments: '["two"]' })
  await tick()
  a.send({ ...draft, composer: 'another edit' })
  await tick()
  const b = workspace(local, undefined, new Drafts(storage))
  b.send({ type: 'hello' })
  await tick()
  expect(b.events[0]).toMatchObject({ drafts: { project: { composer: 'original', attachments: '["one"]' } } })
  b.dispose()
  full = false
  a.send({ ...draft, composer: 'latest', attachments: '["three"]' })
  await tick()
  expect([...records.values()].join('')).not.toMatch(/one|two/)
  expect(warnings).toBe(1)
  a.dispose()
  const c = workspace(local, undefined, new Drafts(storage))
  c.send({ type: 'hello' })
  await tick()
  expect(c.events[0]).toMatchObject({ drafts: { project: { composer: 'latest', attachments: '["three"]' } } })
  c.dispose()
})

test('a missing attachment preserves its draft text and the unrelated sessions, with an explicit warning', async () => {
  const { records, storage } = privateStorage()
  const a = workspace(local, undefined, new Drafts(storage))
  a.send({ type: 'hello' })
  await tick()
  a.send({ type: 'draft', origin: 'project', composer: 'keep', attachments: '["image"]' })
  a.send({ type: 'sessionDraft', sessionId, composer: 'other', attachments: '["notes"]' })
  await tick()
  a.dispose()
  records.delete(local.id + '.1')
  const warnings: string[] = []
  const b = workspace(local, undefined, new Drafts(storage, reason => warnings.push(reason)))
  b.send({ type: 'hello' })
  await tick()
  expect(b.events[0]).toMatchObject({
    drafts: { project: { composer: 'keep' } },
    sessionDrafts: { [sessionId]: { composer: 'other', attachments: '["notes"]' } },
  })
  expect(warnings).toEqual(['attachment'])
  b.dispose()
})

test('prevents writes on future workspace versions, retries failed reads and preserves unknown fields', async () => {
  const { records, writes, storage } = privateStorage()
  const drafts = new Drafts(storage)
  const document = { version: 2, preferences: { custom: 'value' }, sequence: 0, extension: true,
    drafts: { project: { composer: 'saved', extra: 1 } }, sessionDrafts: {} }
  const future = JSON.stringify(document)
  records.set(paired.id, future)
  const a = workspace(paired, undefined, drafts)
  a.send({ type: 'hello' })
  await tick()
  a.send({ type: 'draft', origin: 'project', composer: 'ignored' })
  expect(a.actions).toEqual([false])
  expect(a.events).toEqual([])
  expect(records.get(paired.id)).toBe(future)
  expect(writes).toEqual([])
  a.dispose()
  records.set(paired.id, JSON.stringify({ ...document, version: 1 }))
  const b = workspace(paired, undefined, drafts)
  b.send({ type: 'hello' })
  await tick()
  expect(b.events[0]).toMatchObject({ drafts: { project: { composer: 'saved' } } })
  b.send({ type: 'draft', origin: 'project', composer: 'updated' })
  await tick()
  expect(JSON.parse(records.get(paired.id)!)).toMatchObject({
    extension: true, preferences: { custom: 'value' }, drafts: { project: { composer: 'updated', extra: 1 } },
  })
  b.dispose()
})

test('a superseded view and a removed device cannot restore or persist a late change', async () => {
  const drafts = new Drafts()
  const first = workspace(paired, undefined, drafts)
  first.send({ type: 'hello' })
  const second = workspace(paired, undefined, drafts)
  second.send({ type: 'hello' })
  second.send({ type: 'draft', origin: '/repo', composer: 'new' })
  first.send({ type: 'draft', origin: '/repo', composer: 'late' })
  const active = workspace(paired, undefined, drafts)
  active.send({ type: 'hello' })
  expect(active.events[0]).toMatchObject({ drafts: { '/repo': { composer: 'new' } } })
  await drafts.removeHost(paired.id)
  active.send({ type: 'draft', origin: '/repo', composer: 'late' })
  const next = workspace(paired, undefined, drafts)
  next.send({ type: 'hello' })
  expect(JSON.stringify(next.events)).not.toContain('late')
  for (const page of [first, second, active, next]) page.dispose()
})

test('an old view disposed during storage recovery cannot deliver its welcome', async () => {
  const { storage } = privateStorage()
  let resume!: () => void
  const pending = new Promise<void>(resolve => { resume = resolve })
  storage.getItem = async () => { await pending; return null }
  const page = workspace(local, undefined, new Drafts(storage))
  page.send({ type: 'hello' })
  page.dispose()
  resume()
  await tick()
  expect(page.events).toEqual([])
})

test('only the connected workspace can navigate the native device, file and settings screens', () => {
  const page = workspace(local)
  page.receive('{')
  page.send(null)
  page.send({ type: 'navigate', page: 'hosts' })
  page.send({ type: 'hello' })
  page.send({ type: 'hello' })
  expect(page.events).toEqual([{ type: 'welcome', name: '此手机', projectRoot: '/private/project' }])
  page.send({ type: 'ready' })
  page.send({ type: 'backEnabled', enabled: false })
  page.send({ type: 'navigate', page: '/connect?token=other' })
  for (const name of ['hosts', 'settings', 'dashboard', 'phone', 'models']) page.send({ type: 'navigate', page: name })
  page.send({ type: 'files', sessionId: '../another' })
  page.send({ type: 'files', sessionId })
  page.send({ type: 'failed' })
  page.dispose()
  page.send({ type: 'navigate', page: 'phone' })
  expect(page.actions).toEqual([true, false, 'hosts', 'settings', 'dashboard', 'phone', sessionId, false])
})

test('native settings navigation accepts the known destinations only on the settings screen', () => {
  const page = workspace(local)
  page.send({ type: 'hello' })
  page.send({ type: 'ready' })
  for (const section of ['notifications', 'permissions', 'about', '../connect', 'models', null]) {
    page.send({ type: 'navigate', page: 'settings', section })
  }
  page.send({ type: 'navigate', page: 'dashboard', section: 'permissions' })
  expect(page.actions).toEqual([true, ['settings', 'notifications'], ['settings', 'permissions'], ['settings', 'about']])
  page.dispose()
})

test.each([local, lan, paired])('only trajectory counters, timings and cursors reach the workspace on $name', async host => {
  const path = '/api/sessions/' + sessionId + '/trajectory'
  const requests: string[] = []
  const page = workspace(host, async url => {
    requests.push(url)
    if (url.includes('after=')) return Response.json({ message: 'private-path', error: 'private-code' }, { status: 409 })
    return Response.json({
      olderCursor: 'offset-1', tailToken: 'offset-2', historyComplete: false,
      turnBase: 1, omittedOversizedEntries: 0, snapshots: [{ preview: 'private-prompt' }],
      requestMetrics: [{ requestId: 'round', durationMs: 99, extra: 'private-trace' }],
      rows: [
        { id: 's:0', kind: 'system', preview: 'private-system' },
        { id: 'u:0', kind: 'user', preview: 'private-message', loc: [[1, 20]] },
        { id: 'a:0', kind: 'assistant', usage: { input: 5, output: 2, extra: 'private-stats' } },
        { id: 't:0', kind: 'tool', toolName: 'Write', inputSummary: 'private-args', resultPreview: 'private-result' },
      ],
    })
  })
  try {
    page.send({ type: 'hello' })
    let id = 0
    const request = { type: 'request', method: 'GET', path }
    for (const suffix of ['', '?cursor=offset-1']) {
      page.send({ ...request, id: ++id, path: path + suffix })
      await tick()
      const result = page.events.at(-1)
      expect(JSON.stringify(result)).not.toContain('private')
      expect(result).toMatchObject({ status: 200, body: {
        olderCursor: 'offset-1', tailToken: 'offset-2', snapshots: [], turnBase: 1,
        requestMetrics: [{ requestId: 'round', durationMs: 99 }],
        rows: [
          { id: 'u:0', preview: '', loc: [[1, 1]] },
          { id: 'a:0', usage: { input: 5, output: 2 } },
          { id: 't:0', toolName: 'Write', resultPreview: '…' },
        ],
      } })
    }
    page.send({ ...request, id: ++id, path: path + '?after=offset-2' })
    await tick()
    expect(page.events.at(-1)).toEqual({ type: 'response', id, status: 409 })
    for (const input of [
      { image: true }, { body: {} }, { method: 'POST' }, { path: path + '/rows/1' },
      { path: path + '?cursor=' }, { path: path + '?after=' }, { path: path + '?cursor=%20' },
      { path: '/api/sessions/bad%20id/trajectory' },
      { path: path + '?agentId=agent' }, { path: path + '?cursor=a&after=b' }, { path: path + '?after=a&after=b' },
    ]) {
      page.send({ ...request, id: ++id, ...input })
      await tick()
      expect(page.events.at(-1)).toMatchObject({ id, status: 404 })
    }
    expect(requests).toHaveLength(3)
  } finally {
    page.dispose()
  }
})

test.each([local, lan, paired])('session inspection exposes MCP names and status without connection configuration on $name', async host => {
  const status = { sessionId, workDir: '/work', permissionMode: 'default', model: 'test-model' }
  const usage = { totalTokens: 42 }
  const page = workspace(host, async url => {
    if (url.includes('contextOnly=1')) return Response.json({ message: 'private-url', error: 'credentials' }, { status: 403 })
    return Response.json({
      active: true, usage, status: { ...status, mcpServers: [
        { name: 'fixture', status: 'connected', config: { headers: 'secret' }, error: 'private-url' },
        null, { name: 1, status: 'failed' }, { name: 'invalid', status: {} },
      ] },
    })
  })
  page.send({ type: 'hello' })
  const path = '/api/sessions/' + sessionId + '/inspection'
  for (const [i, query] of ['', '?statusOnly=1', '?includeContext=0', '?usageOnly=1', '?includeContext=1&contextOnly=1'].entries()) {
    page.send({ type: 'request', method: 'GET', path: path + query, id: i + 1 })
    await tick()
    const body = { active: true, usage, status: { ...status, mcpServers: [{ name: 'fixture', status: 'connected' }] } }
    expect(page.events.at(-1)).toEqual(i === 4
      ? { type: 'response', id: 5, status: 403 }
      : { type: 'response', id: i + 1, status: 200, body })
  }
  page.dispose()
})

test.each([local, lan, paired])('session inspection forwards only public MCP details from new and older hosts on $name', async host => {
  const page = workspace(host, async () => Response.json({
    active: true,
    status: { sessionId, mcpServers: [
      { name: 'docs', status: 'connected', scope: 'project', transport: 'http', toolCount: 0,
        summary: 'private-url', statusDetail: 'private-error' },
      { name: 'legacy', status: 'Connected', scope: 'user', config: {
        type: 'stdio', command: 'private-command', args: ['private-arg'], env: { KEY: 'private-key' },
      }, tools: [{ name: 'private-tool' }] },
      { name: 'login', status: 'needs-auth', config: {
        type: 'sse', url: 'private-url', headers: { Authorization: 'private-key' }, oauth: { clientId: 'private-id' },
      }, serverInfo: { name: 'private-info' } },
      { name: 'future', status: 'private-detail', scope: 'private-path', transport: 'private-url', toolCount: -1 },
    ] },
  }))
  try {
    page.send({ type: 'hello' })
    page.send({ type: 'request', method: 'GET', path: '/api/sessions/' + sessionId + '/inspection?statusOnly=1', id: 1 })
    await tick()
    expect(page.events.at(-1)).toEqual({
      type: 'response', id: 1, status: 200,
      body: { active: true, status: { sessionId, mcpServers: [
        { name: 'docs', status: 'connected', scope: 'project', transport: 'http', toolCount: 0 },
        { name: 'legacy', status: 'connected', scope: 'user', transport: 'stdio', toolCount: 1 },
        { name: 'login', status: 'needs-auth', transport: 'sse' },
        { name: 'future', status: 'unknown' },
      ] } },
    })
    expect(page.connections).toHaveLength(0)
  } finally {
    page.dispose()
  }
})

test.each([local, lan, paired])('only the local device can open installed extension files and save custom Agents on $name', async host => {
  const calls: string[] = []
  const page = workspace(host, async (url, init) => {
    calls.push((init?.method ?? 'GET') + ' ' + url.slice(host.url.length))
    return Response.json({})
  })
  const cwd = '%2Fprivate%2Fproject'
  const body = { scope: 'project', cwd: '/private/project', name: 'reviewer' }
  const reads = ['/api/skills?cwd=' + cwd, '/api/skills/detail?source=project&name=test&cwd=' + cwd,
    '/api/plugins?cwd=' + cwd, '/api/plugins/detail?id=test&cwd=' + cwd]
  page.send({ type: 'hello' })
  for (const [i, path] of reads.entries()) page.send({ type: 'request', id: i + 1, method: 'GET', path })
  page.send({ type: 'request', id: 5, method: 'POST', path: '/api/agents', body })
  page.send({ type: 'request', id: 6, method: 'PUT', path: '/api/agents/reviewer', body })
  page.send({ type: 'request', id: 7, method: 'PUT', path: '/api/agents/reviewer?cwd=other', body })
  page.send({ type: 'request', id: 8, method: 'POST', path: '/api/plugins/reload' })
  page.send({ type: 'request', id: 9, method: 'POST', path: '/api/agents/reload' })
  page.send({ type: 'request', id: 10, method: 'POST', path: '/api/agents?', body })
  page.send({ type: 'request', id: 11, method: 'PUT', path: '/api/agents/not.valid', body })
  page.send({ type: 'request', id: 12, method: 'POST', path: '/api/agents', image: true, body })
  page.send({ type: 'request', id: 13, method: 'GET', path: reads[0], image: true })
  page.send({ type: 'request', id: 14, method: 'DELETE', path: '/api/agents/reviewer' })
  page.send({ type: 'request', id: 15, method: 'GET', path: reads[2], body: {} })
  page.send({ type: 'request', id: 16, method: 'POST', path: '/api/agents', body: { name: 'no-scope', cwd: '/private/project' } })
  page.send({ type: 'request', id: 17, method: 'PUT', path: '/api/agents/reviewer', body: { ...body, cwd: '' } })
  page.send({ type: 'request', id: 18, method: 'PUT', path: '/api/agents/reviewer', body: { ...body, scope: 'system' } })
  await tick()
  expect(calls).toEqual(host === local
    ? [...reads.map(path => 'GET ' + path), 'POST /api/agents', 'PUT /api/agents/reviewer']
    : [])
  page.dispose()
})

test('phone memory stays on this device while usage belongs to the selected host', async () => {
  for (const host of [local, lan, paired]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(url)
      return Response.json({})
    })
    page.send({ type: 'hello' })
    page.send({ type: 'request', id: 1, method: 'GET', path: '/api/activity-stats/7d' })
    page.send({ type: 'request', id: 2, method: 'GET', path: '/api/memory/projects?cwd=%2Fprivate%2Fproject' })
    page.send({ type: 'request', id: 3, method: 'PUT', path: '/api/memory/file', body: { projectId: 'demo' } })
    page.send({ type: 'request', id: 4, method: 'DELETE', path: '/api/memory/file' })
    await tick()
    const allowed = ['/api/activity-stats/7d']
    if (host === local) allowed.push('/api/memory/projects?cwd=%2Fprivate%2Fproject', '/api/memory/file')
    expect(calls).toEqual(allowed.map(path => host.url + path))
    page.dispose()
  }
})

test('only a workspace session and a literal relative file can reach the native reader', async () => {
  for (const host of [local, lan, paired]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(url)
      return Response.json({})
    })
    const message = { type: 'file', sessionId, path: 'notes/tasks.md' }
    page.send(message)
    page.send({ type: 'hello' })
    for (const id of ['../other', 'live-status', '', 3, null, [sessionId]]) page.send({ ...message, sessionId: id })
    for (const path of [undefined, null, 3, '', '.', '/tmp/tasks.md', '~/.env', 'C:/repo/tasks.md', 'file:///tasks.md',
      'notes/../tasks.md', '..\\tasks.md', 'dir//file', 'notes/./tasks.md', 'bad\0name', 'bad\nname', 'a'.repeat(4097)])
      page.send({ ...message, path })
    page.send(message)
    page.send({ ...message, path: '报告/literal%20name #1.md' })
    for (const [i, path] of ['/api/open-targets', '/api/open-targets/open', '/api/filesystem/file?path=tasks.md'].entries())
      page.send({ type: 'request', id: i + 1, method: i === 1 ? 'POST' : 'GET', path })
    await tick()
    page.dispose()
    page.send(message)
    expect(page.actions).toEqual([{ id: sessionId, path: message.path }, { id: sessionId, path: '报告/literal%20name #1.md' }])
    expect(calls).toEqual([])
  }
})

test('a request is authenticated only by the selected host and never replayed', async () => {
  const calls: Parameters<FetchAdapter>[] = []
  const page = workspace(local, async (...args) => {
    calls.push(args)
    return Response.json({ id: sessionId })
  })
  const message = { type: 'request', id: 1, method: 'POST', path: '/api/sessions', body: { title: 'Test' } }
  page.send(message)
  page.send({ type: 'hello' })
  for (const id of [0, null, '1', undefined, 1, 1]) page.send({ ...message, id, headers: { Authorization: 'other' } })
  for (const [i, path] of [
    '//other.org/api/sessions', 'https://other.org/api/sessions', '/api/../api/sessions',
    '/api/settings/user#fragment', '/api/other/%2E%2E/sessions', '/api/providers/settings',
    '/api/filesystem/browse', '/api/sessions/repository-context', '/api/status', '/api/sessions\\bad',
    '/api/scheduled-tasks/notification-capabilities',
  ].entries()) page.send({ ...message, method: 'GET', id: i + 2, path })
  await tick()
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject([local.url + '/api/sessions', {
    redirect: 'error', credentials: 'omit', method: 'POST',
    headers: { Authorization: 'Bearer ' + credential }, body: JSON.stringify(message.body),
  }])
  expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: { id: sessionId } })
  expect(page.events.filter(e => e.type === 'response' && e.status === 404)).toHaveLength(11)
  expect(JSON.stringify(page.events)).not.toContain(credential)
  page.dispose()
})

test.each([local, lan, paired])('only an exact recovery POST can look up a first send on $name', async host => {
  const path = '/api/sessions/recover-create'
  const body = { requestId: '11111111-1111-4111-8111-111111111111', workDir: '/project', title: '任务' }
  const calls: Parameters<FetchAdapter>[] = []
  const page = workspace(host, async (...args) => {
    calls.push(args)
    return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  })
  try {
    page.send({ type: 'hello' })
    const request = { type: 'request', method: 'POST', path, body, id: 1 }
    page.send(request)
    page.send(request)
    const invalid = [
      { method: 'GET' }, { method: 'PUT' }, { path: path + '?retry=1' }, { path: path + '?' },
      { path: path + '/extra' }, { image: true }, { body: {} }, { body: { requestId: ' ' } },
      { path: '/api/workflows/save' }, { path: '/api/sessions/repository-branch' }, { path: '/api/agents' },
    ]
    for (const [index, change] of invalid.entries()) page.send({ ...request, ...change, id: index + 2 })
    await tick()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject([host.url + path, { method: 'POST', body: JSON.stringify(body) }])
    expect(page.events.filter(event => event.type === 'response' && event.status === 404)).toHaveLength(invalid.length + 1)
  } finally {
    page.dispose()
  }
})

test('team recovery forwards the original request once to the phone or LAN host and returns the paused roster', async () => {
  const path = '/api/teams/review%20team/plan/recover'
  const body = { sessionId, planId: 'plan', incarnationId: 'run', expectedRevision: 3, requestId: 'recover-once' }
  const result = {
    plan: { sessionId, planId: 'plan', incarnationId: 'run', revision: 4, state: 'running' },
    control: { revision: 1, state: 'paused', members: [{ id: 'worker', sessionId: 'worker-cli', selectable: true }] },
  }
  for (const host of [local, lan]) {
    const calls: Parameters<FetchAdapter>[] = []
    const page = workspace(host, async (...args) => {
      calls.push(args)
      return Response.json(result)
    })
    try {
      page.send({ type: 'hello' })
      const request = { type: 'request', id: 1, method: 'POST', path, body }
      page.send(request)
      page.send(request)
      page.send({ ...request, id: 2, method: 'PATCH' })
      page.send({ ...request, id: 3, path: path + '/extra' })
      await tick()
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject([host.url + path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + credential }, body: JSON.stringify(body),
      }])
      expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: result })
      expect(page.events.filter(event => event.type === 'response' && event.status === 404)).toHaveLength(2)
    } finally {
      page.dispose()
    }
  }
})

test.each([local, lan, paired])('only the phone can save a workflow by completed run identity ($name)', async host => {
  const path = '/api/workflows/save'
  const body = { sessionId, runId: 'wf_d72215ac-24b', taskId: 'task-a', scope: 'project', name: 'review' }
  const calls: unknown[] = []
  const page = workspace(host, async (url, request) => {
    calls.push([url, JSON.parse(String(request.body))])
    return Response.json({ ok: true, name: 'review', filePath: '/private/command.js' })
  })
  page.send({ type: 'hello' })
  let id = 0
  for (const value of [body, { ...body, cwd: '/other' }, { ...body, script: 'return 1' },
    { ...body, sessionId: 'other' }, { ...body, taskId: '' }, { ...body, name: '../outside' }, { ...body, scope: 'team' }]) {
    page.send({ type: 'request', id: ++id, method: 'POST', path, body: value })
  }
  page.send({ type: 'request', id: ++id, method: 'POST', path: path + '?extra=1', body })
  page.send({ type: 'request', id: ++id, method: 'POST', path, image: true, body })
  page.send({ type: 'request', id: ++id, method: 'PUT', path, body })
  await tick()
  expect(calls).toEqual(host === local ? [[host.url + path, body]] : [])
  if (host === local) {
    expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: { ok: true, name: 'review' } })
  }
  page.dispose()
})

test.each([local, lan, paired])('only an authenticated LAN computer can read a workflow run and save its command ($name)', async host => {
  const calls: string[] = []
  const runId = 'wf_d72215ac-24b'
  const detail = '/api/workflows/runs/' + sessionId + '/' + runId
  const save = '/api/workflows/save'
  const body = { name: 'my-review', cwd: '/projects/a', scope: 'project', script: 'return "done"' }
  const page = workspace(host, async (url, request) => {
    calls.push(url)
    if (url.endsWith(detail)) return Response.json({ sessionId, runId, status: 'completed', script: body.script, workflowName: 'review',
      scriptPath: '/private/script.js', agents: [{ result: 'private' }] })
    expect(JSON.parse(String(request.body))).toMatchObject({ name: body.name, script: body.script })
    return Response.json({ ok: true, name: body.name, filePath: '/private/saved.js' })
  })
  page.send({ type: 'hello' })
  let id = 0
  for (const path of [detail, detail + '?x=1', detail + '/extra', detail.replace(sessionId, 'other'),
    detail.replace(runId, 'file'), '/api/workflows/runs', save])
    page.send({ type: 'request', id: ++id, method: 'GET', path })
  for (const input of [body, { ...body, cwd: 'C:\\Dev\\a', scope: 'user' }, { ...body, scope: 'all' },
    { ...body, script: '' }, { ...body, name: '../escape' }, { ...body, cwd: 'relative' }, { ...body, extra: true }])
    page.send({ type: 'request', id: ++id, method: 'POST', path: save, body: input })
  for (const path of [save + '?extra=1', detail, '/api/workflows/validate'])
    page.send({ type: 'request', id: ++id, method: 'POST', path, body })
  page.send({ type: 'request', id: ++id, method: 'GET', path: detail, body: {} })
  page.send({ type: 'request', id: ++id, method: 'GET', path: detail, image: true })
  await tick()
  expect(calls).toEqual(host !== lan ? [] : [host.url + detail, host.url + save, host.url + save])
  if (host === lan) {
    expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: {
      sessionId, runId, status: 'completed', workflowName: 'review', script: body.script,
    } })
    expect(page.events).toContainEqual({ type: 'response', id: 8, status: 200, body: { ok: true, name: body.name } })
    expect(JSON.stringify(page.events)).not.toContain('private/')
  }
  page.dispose()
})

test('restores public workflow history through the paired session without a global history request', async () => {
  const full = '/api/workflows/session-runs/' + sessionId
  const projected = '/api/sessions/' + sessionId + '/workflows'
  for (const host of [local, lan, paired]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(new URL(url).pathname)
      const row = { runId: 'r1', taskId: 't1', status: 'completed', startedAt: 12, agents: [] }
      if (host.auth === 'remote') {
        if (calls[0] !== projected) return Response.json({ error: 'Forbidden' }, { status: 403 })
        return Response.json({ runs: [row] })
      }
      return Response.json({ runs: [{ ...row, updatedAt: 26 }] })
    })
    page.send({ type: 'hello' })
    page.send({ type: 'request', method: 'GET', path: full, id: 1 })
    await tick()
    expect(calls).toEqual([host.auth === 'remote' ? projected : full])
    expect(page.events[1]).toMatchObject({
      type: 'response', status: 200, body: { runs: [{ taskId: 't1', updatedAt: host.auth === 'remote' ? 12 : 26 }] },
    })
    page.dispose()
  }
})

test('a paired computer uses its own repository context and image transport', async () => {
  const calls: string[] = []
  const page = workspace(paired, async (url, init) => {
    calls.push(url)
    expect(init.headers.Origin).toEqual(paired.url)
    if (init.headers.Accept === 'image/*') return new Response('png', { headers: { 'Content-Type': 'image/png' } })
    return new Response(null, { status: 204 })
  })
  page.send({ type: 'hello' })
  const image = '/api/sessions/' + sessionId + '/media-image?path=photo.png&variant=full'
  const paths = ['/api/sessions/repository-context?workDir=%2Fproject', '/api/filesystem/browse?path=%2Fproject', image]
  for (const [i, path] of paths.entries()) page.send({ type: 'request', method: 'GET', path, id: i + 1, image: path === image })
  page.send({ type: 'request', method: 'GET', path: '/api/filesystem/browse?host=bad', id: 4 })
  await tick()
  expect(page.events[0]).toEqual({ type: 'welcome', name: 'Desk', remote: true, voice: true, projectRoot: undefined })
  expect(calls).toEqual(paths.map(path => paired.url + path))
  expect(page.events).toContainEqual({ type: 'response', id: 3, status: 200, body: 'data:image/png;base64,cG5n' })
  expect(page.events).toContainEqual({ type: 'response', id: 2, status: 204 })
  expect(page.events.find(e => e.type === 'response' && e.id === 2)).not.toHaveProperty('body')
  page.dispose()
})

test('the native client owns the destination and authorization for both kinds of paired computers', async () => {
  for (const host of [paired, lan]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(url)
      return Response.json({})
    })
    page.send({ type: 'hello' })
    const welcome = page.events[0]
    expect(welcome?.type === 'welcome' && welcome.remote === true).toBe(host.auth === 'remote')
    expect(welcome?.type === 'welcome' && welcome.projectRoot).toBeUndefined()
    const session = '/api/sessions/' + sessionId
    const supported = [
      session + '/git-info', '/api/filesystem/browse?path=%2Fproject', session + '/messages?mode=full',
      session + '/messages?cursor=older&batch=1', '/api/sessions/project-history?projectRoot=%2Fproject',
      '/api/tasks/lists/' + sessionId, '/api/scheduled-tasks/runs?limit=100&summaryOnly=true',
      '/api/connectors', '/api/models/catalog?provider=claude-official',
      '/api/scheduled-tasks/notification-capabilities', '/api/desktop-ui/preferences/profile',
    ]
    const rejected = [
      session + '/git-info/extra', session + '/git-info?host=other', '/api/sessions/live-status/git-info',
      '/api/sessions/a%2Fb/git-info', '/api/filesystem/browse?includeFiles=true', '/api/connectors/other',
      '/api/models?token=fake', '/api/models?local%54oken=fake', '/api/models?h5Token=fake',
      '/api/models?serverUrl=https://other.example', '/api/public-access/session', '/api/status',
      '/api/scheduled-tasks/notification-capabilities?extra=true', '/api/adapters/config',
      '/api/desktop-ui/preferences', '/api/desktop-ui/preferences/profile?extra=true',
      '/api/h5-access', '/api/remote-host', '/api/providers/settings', '/api/filesystem/browse?path=x&host=other',
      '/api/teams/..%2Fother/members/reader/transcript', '/api/sessions/' + sessionId + '/workspace/raw',
    ]
    for (const [i, path] of [...supported, ...rejected].entries()) {
      page.send({ type: 'request', id: i + 1, method: 'GET', path, url: 'https://other.example' })
    }
    await tick()
    expect(calls).toEqual(supported.map(path => host.url + path))
    expect(page.events.filter(e => e.type === 'response' && e.status === 404)).toHaveLength(rejected.length)
    page.dispose()
  }
})

const voiceCatalog = '/api/voice/catalog'
const transcribe = '/api/voice/transcribe'
const wav = encodeVoiceWav(Float32Array.of(-1, 0.5, 1))
const audio = { providerId: 'sensevoice-local', language: 'zh', wavBase64: bytesToBase64(wav) }

test('both paired transports send one authenticated binary WAV and preserve the transcript and voice errors', async () => {
  for (const host of [paired, lan]) {
    const calls: Parameters<FetchAdapter>[] = []
    const page = workspace(host, async (...args) => {
      calls.push(args)
      if (args[0].endsWith(voiceCatalog)) return Response.json({ supported: true })
      if (calls.length === 2) return Response.json({ text: '原始转写' })
      return Response.json({ error: 'voice/not-ready', message: 'Not ready' }, { status: 409 })
    })
    page.send({ type: 'hello' })
    expect(page.events[0]).toMatchObject({ voice: true })
    page.send({ type: 'request', id: 1, method: 'GET', path: voiceCatalog })
    for (const id of [2, 2, 3]) page.send({ type: 'request', id, method: 'POST', path: transcribe, body: audio })
    await tick()
    expect(calls).toHaveLength(3)
    expect(calls[0]).toMatchObject([host.url + voiceCatalog, { method: 'GET' }])
    const [url, init] = calls[1]!
    expect(url).toBe(host.url + transcribe + '?provider=sensevoice-local&language=zh')
    expect(init).toMatchObject({
      method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { 'Content-Type': 'audio/wav', Authorization: 'Bearer ' + credential },
    })
    if (host === paired) expect(init.headers.Origin).toBe(host.url)
    else expect(init.headers).not.toHaveProperty('Origin')
    expect(init.body).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(init.body as ArrayBuffer))).toEqual(Array.from(wav))
    expect(page.events).toContainEqual({ type: 'response', id: 2, status: 200, body: { text: '原始转写' } })
    expect(page.events).toContainEqual({ type: 'response', id: 3, status: 409,
      body: { code: 'voice/not-ready', error: 'voice/not-ready', message: 'Not ready' } })
    page.dispose()
  }
})

test('only the paired catalog and transcription are reachable, with a bounded WAV and no arbitrary query', async () => {
  for (const host of [local, { ...paired, page: true as const }, paired]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(url)
      return Response.json({})
    })
    page.send({ type: 'hello' })
    const rejected: [string, string, unknown?][] = [
      ['GET', voiceCatalog + '?extra=true'], ['POST', voiceCatalog], ['GET', transcribe],
      ['POST', transcribe + '?provider=other', audio], ['POST', '/api/voice/correct', { text: 'draft' }],
      ['GET', '/api/voice/vocabulary'], ['POST', '/api/voice/vocabulary/terms'],
      ['GET', '/api/voice/providers/sensevoice-local/status'], ['POST', '/api/voice/providers/sensevoice-local/prepare'],
      ['PUT', '/api/voice/preferences'], ['DELETE', '/api/voice/providers/sensevoice-local/assets'],
    ]
    if (host !== paired) {
      expect(page.events[0]).not.toHaveProperty('voice')
      rejected.push(['GET', voiceCatalog], ['POST', transcribe, audio])
    }
    for (const [i, [method, path, body]] of rejected.entries()) page.send({ type: 'request', id: i + 1, method, path, body })
    if (host === paired) {
      const invalid = [
        null, 'wav', { ...audio, providerId: 3 }, { ...audio, language: 'invalid' },
        { ...audio, wavBase64: audio.wavBase64 + '!!!!' }, { ...audio, wavBase64: '' },
        { ...audio, wavBase64: 'A'.repeat(4 * Math.ceil(4194304 / 3)) },
      ]
      for (const [i, body] of invalid.entries()) page.send({ type: 'request', id: i + 100, method: 'POST', path: transcribe, body })
      expect(page.events.filter(e => e.type === 'response' && e.status === 400)).toHaveLength(invalid.length)
    }
    await tick()
    expect(page.events.filter(e => e.type === 'response' && e.status === 404)).toHaveLength(rejected.length)
    expect(calls).toEqual([])
    page.dispose()
  }
})

test('cancelling dictation or retiring the workspace aborts the upload and discards late recognition', async () => {
  const uploads: { signal: AbortSignal; finish(): void }[] = []
  const page = workspace(paired, (_, { signal }) => new Promise(resolve => {
    uploads.push({ signal, finish: () => resolve(Response.json({ text: 'stale' })) })
  }))
  page.send({ type: 'hello' })
  for (const id of [1, 2]) page.send({ type: 'request', id, method: 'POST', path: transcribe, body: audio })
  page.send({ type: 'cancel', id: 1 })
  expect(uploads.map(upload => upload.signal.aborted)).toEqual([true, false])
  page.dispose()
  for (const upload of uploads) {
    expect(upload.signal.aborted).toBe(true)
    upload.finish()
  }
  await tick()
  expect(page.events).toHaveLength(1)
})

test('paired computer controls expose only status, global consent and the permission card, without queries', async () => {
  const status = '/api/computer-use/status'
  const consent = '/api/computer-use/authorized-apps'
  const card = '/api/computer-use/open-permission-card'
  const enable = { enabled: true, grantFlags: { clipboardRead: true, clipboardWrite: true, systemKeyCombos: true } }
  const allowed: [string, string, unknown?][] = [
    ['GET', status], ['GET', consent], ['PUT', consent, enable], ['PUT', consent, { enabled: false }], ['POST', card],
  ]
  const rejected: [string, string, unknown?][] = [
    ['GET', card], ['POST', status], ['DELETE', consent], ['PUT', consent + '/extra', enable],
    ['GET', '/api/computer-use/apps'], ['POST', '/api/computer-use/setup'], ['POST', '/api/computer-use/execute'],
    ['POST', '/api/computer-use/open-settings'], ['PUT', consent, { enabled: true, authorizedApps: [] }],
    ['PUT', consent, { pythonPath: '/tmp/tool' }], ['PUT', consent, { grantFlags: { extra: true } }],
    ['PUT', consent, { grantFlags: { clipboardRead: 1 } }], ['PUT', consent, { enabled: 'yes' }],
    ['POST', card, { pane: 'other' }],
  ]
  for (const [method, path, body] of allowed) rejected.push([method, path + '?extra=1', body])
  for (const host of [paired, lan, local]) {
    const calls: unknown[] = []
    const page = workspace(host, async (url, init) => {
      calls.push([init.method, url, init.body])
      return Response.json({ ok: true })
    })
    page.send({ type: 'hello' })
    for (const [i, [method, path, body]] of [...allowed, ...rejected].entries()) {
      page.send({ type: 'request', method, path, body, id: i + 1 })
    }
    await tick()
    expect(calls).toEqual(host === local ? [] : allowed.map(([method, path, body]) => [method, host.url + path, JSON.stringify(body)]))
    expect(page.events.filter(e => e.type === 'response' && e.status === 200)).toHaveLength(host === local ? 0 : allowed.length)
    page.dispose()
  }
})

test('the bridge keeps the permission card open for the native ten-minute wait and cancels it on disposal', async () => {
  const timer = spyOn(globalThis, 'setTimeout')
  let pending: AbortSignal | undefined
  const page = workspace(lan, (_, { signal }) => new Promise((_, reject) => {
    pending = signal
    signal.addEventListener('abort', () => reject(new Error('closed')), { once: true })
  }))
  try {
    page.send({ type: 'hello' })
    page.send({ type: 'request', id: 1, method: 'POST', path: '/api/computer-use/open-permission-card' })
    expect(timer.mock.calls.map(call => call[1])).toEqual([600_000])
    expect(pending?.aborted).toBe(false)
  } finally {
    page.dispose()
    timer.mockRestore()
  }
  expect(pending?.aborted).toBe(true)
  await tick()
  expect(page.events).toHaveLength(1)
})

test('git metadata is read-only on paired computers and unavailable on the phone sidecar', async () => {
  for (const host of [paired, local]) {
    const calls: string[] = []
    const page = workspace(host, async url => {
      calls.push(url)
      return Response.json({ branch: 'main' })
    })
    page.send({ type: 'hello' })
    const path = '/api/sessions/' + sessionId + '/git-info'
    for (const [i, method] of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].entries()) {
      page.send({ type: 'request', method, path, id: i + 1 })
    }
    await tick()
    expect(calls).toEqual(host === paired ? [paired.url + path] : [])
    if (host === paired) expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: { branch: 'main' } })
    expect(page.events.filter(e => e.type === 'response' && e.status === 404)).toHaveLength(host === paired ? 4 : 5)
    page.dispose()
  }
})

test.each([local, lan, paired])('paired Git status reads stay scoped to the chosen computer ($name)', async host => {
  const calls: string[] = []
  const page = workspace(host, async (url, request) => {
    calls.push(request.method + ' ' + url)
    return Response.json({})
  })
  page.send({ type: 'hello' })
  const git = '/api/sessions/' + sessionId + '/workspace/git'
  const checks = git + '?pr=' + 'a'.repeat(64)
  const branch = '/api/sessions/repository-branch'
  let id = 0
  for (const path of [git, checks, checks + '&pr=other', git + '?pr=bad', git + '?cwd=/', git + '/extra',
    git.replace(sessionId, 'other'), git.replace('workspace/git', 'git-info?pr=bad'), branch]) {
    page.send({ type: 'request', id: ++id, method: 'GET', path })
  }
  for (const path of [branch, git, git + '/branch']) {
    page.send({ type: 'request', id: ++id, method: 'POST', path, body: {} })
  }
  page.send({ type: 'request', id: ++id, method: 'GET', path: git, image: true })
  page.send({ type: 'request', id: ++id, method: 'GET', path: git, body: {} })
  await tick()
  expect(calls).toEqual(host === local ? [] : ['GET ' + host.url + git, 'GET ' + host.url + checks])
  page.dispose()
})

test.each([local, lan, paired, { ...paired, page: true as const }])('only a paired computer accepts an explicit repository branch on $name', async host => {
  const calls: Parameters<FetchAdapter>[] = []
  const page = workspace(host, async (...args) => {
    calls.push(args)
    return Response.json({ branch: 'fix/phone', baseRef: 'main' }, { status: 201 })
  })
  try {
    page.send({ type: 'hello' })
    const path = '/api/sessions/repository-branch'
    const request = { type: 'request', method: 'POST', path }
    const branch = { workDir: '/project', name: 'fix/phone' }
    const bodies = [{ ...branch, from: 'main' }, { ...branch, from: null }, branch]
    let id = 0
    for (const body of bodies) {
      const message = { ...request, id: ++id, body }
      page.send(message)
      page.send(message)
    }
    for (const change of [
      { path: path + '?host=another' }, { path: path + '/extra' }, { path: path + '?' },
      { method: 'GET' }, { method: 'DELETE' }, { method: 'PUT' }, { image: true },
      { body: undefined }, { body: { name: branch.name } }, { body: { ...branch, workDir: ' ' } },
      { body: { ...branch, name: '' } }, { body: { ...branch, from: 1 } },
      { body: { ...branch, requestId: 'recover' } }, { body: { ...branch, host: 'another' } },
    ]) page.send({ ...request, body: branch, id: ++id, ...change })
    await tick()
    const permitted = host.id !== phoneId && !host.page
    expect(calls).toHaveLength(permitted ? bodies.length : 0)
    if (permitted) {
      for (const [index, body] of bodies.entries()) {
        expect(calls[index]).toMatchObject([host.url + path, {
          method: 'POST', headers: { Authorization: 'Bearer ' + credential }, body: JSON.stringify(body),
        }])
      }
    }
    expect(page.events.filter(event => event.type === 'response' && event.status === 404)).toHaveLength(id - calls.length)
  } finally {
    page.dispose()
  }
})

test.each([local, lan, paired])('Git review accepts paired read-only sources and literal workspace paths on $name', async host => {
  const path = '/api/sessions/' + sessionId + '/review'
  const allowed = [
    '?source=uncommitted', '?source=unstaged', '/revision?source=staged',
    '?source=branch&baseRef=origin%2Ffeature%2F%E4%BB%BB%E5%8A%A1',
    '/diff?source=commit&commit=153ca83&path=new%2Fa.txt&oldPath=old%2Ffile.txt',
    '/diff?source=unstaged&path=a+b.txt',
  ]
  const denied = [
    '', '?source=turn', '?source=commit', '?source=commit&commit=--all', '?source=staged&source=branch',
    '?source=staged&path=test', '?source=staged&extra=1', '?source=branch&baseRef=-q',
    '?source=branch&baseRef=origin%2F..%2Fmain', '?source=branch&baseRef=', '?source=branch&baseRef=one&baseRef=two',
    '/stage?source=unstaged', '/diff?source=unstaged', '/diff?source=unstaged&path=..%2Fx',
    '/diff?source=unstaged&path=test&oldPath=%2Ffile', '/diff?source=unstaged&path=A&path=B',
    '/diff?source=unstaged&path=test&oldPath=', '/revision?source=unstaged&path=file',
  ]
  const calls: string[] = []
  const page = workspace(host, async url => {
    calls.push(url)
    return Response.json({ state: 'ready' })
  })
  page.send({ type: 'hello' })
  let id = 0
  for (const suffix of [...allowed, ...denied]) {
    page.send({ type: 'request', id: ++id, method: 'GET', path: path + suffix })
  }
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    page.send({ type: 'request', id: ++id, method, path: path + allowed[0] })
  }
  page.send({ type: 'request', id: ++id, method: 'GET', path: path + allowed[0], image: true })
  page.send({ type: 'request', id: ++id, method: 'GET', path: path + allowed[0], body: {} })
  page.send({ type: 'request', id: ++id, method: 'GET', path: path.replace(sessionId, 'other') + allowed[0] })
  await tick()
  expect(calls).toEqual(host === local ? [] : allowed.map(suffix => host.url + path + suffix))
  page.dispose()
})

test.each([local, lan, paired, { ...paired, page: true as const }])('only the selected device can conditionally discard an unused session on $name', async host => {
  const calls: string[] = []
  const page = workspace(host, async (url, init) => {
    calls.push(init.method + ' ' + url)
    return Response.json({ ok: true })
  })
  page.send({ type: 'hello' })
  const path = '/api/sessions/' + sessionId + '/discard-placeholder'
  const request = { type: 'request', id: 1, method: 'POST', path }
  page.send(request)
  page.send(request)
  let id = 1
  for (const change of [
    { path: path + '/extra' }, { path: path.replace(sessionId, 'live-status') }, { path: path + '?force=1' },
    { path: path + '?' }, { method: 'DELETE' }, { method: 'PATCH' }, { method: 'GET' }, { image: true },
    { body: {} }, { body: null }, { body: { force: true } },
  ]) {
    page.send({ ...request, id: ++id, ...change })
  }
  await tick()
  expect(calls).toEqual(host.page ? [] : ['POST ' + host.url + path])
  expect(page.events.filter(event => event.type === 'response' && event.status === 404)).toHaveLength(id - calls.length)
  page.dispose()
})

test('phone writes stay on the allowed routes and API failures keep desktop error codes', async () => {
  const calls: string[] = []
  const page = workspace(local, async (url, init) => {
    calls.push(init.method + ' ' + url)
    if (url.endsWith('/branch')) return Response.json({ error: 'HISTORY_CHANGED', message: 'Changed' }, { status: 409 })
    if (url.endsWith('/rewind')) return Response.json({ message: init.headers.Authorization }, { status: 400 })
    return new Response('invalid JSON')
  })
  page.send({ type: 'hello' })
  const path = '/api/sessions/' + sessionId
  for (const [i, suffix] of ['/branch', '/rewind', '/optimize-draft', '/discard-placeholder'].entries()) {
    page.send({ type: 'request', id: i + 1, method: 'POST', path: path + suffix })
  }
  page.send({ type: 'request', id: 5, method: 'GET', path: '/api/models/catalog?provider=claude-official' })
  page.send({ type: 'request', id: 6, method: 'DELETE', path, image: true })
  await tick()
  expect(calls).toEqual(['/branch', '/rewind', '/optimize-draft', '/discard-placeholder'].map(suffix => 'POST ' + local.url + path + suffix))
  expect(page.events).toContainEqual({ type: 'response', id: 1, status: 409,
    body: { error: 'HISTORY_CHANGED', code: 'HISTORY_CHANGED', message: 'Changed' } })
  expect(page.events).toContainEqual(expect.objectContaining({ type: 'response', id: 2, status: 400 }))
  expect(JSON.stringify(page.events)).not.toContain(credential)
  expect(page.events).toContainEqual(expect.objectContaining({ type: 'response', id: 3, status: 502 }))
  expect(page.events).toContainEqual(expect.objectContaining({ type: 'response', id: 4, status: 502 }))
  page.dispose()
})

test('cancellation and replacement discard late results even when transport ignores abort', async () => {
  const requests: { signal: AbortSignal; finish(): void }[] = []
  const page = workspace(local, (_, { signal }) => new Promise(resolve => {
    requests.push({ signal, finish: () => resolve(Response.json({ old: true })) })
  }))
  page.send({ type: 'hello' })
  for (const id of [1, 2]) page.send({ type: 'request', method: 'GET', path: '/api/models', id })
  page.send({ type: 'cancel', id: 1 })
  expect(requests.map(r => r.signal.aborted)).toEqual([true, false])
  page.dispose()
  for (const request of requests) {
    expect(request.signal.aborted).toBe(true)
    request.finish()
  }
  await tick()
  expect(page.events).toHaveLength(1)
})

test.each(['switch', 'replace', 'failed', 'remove'])('retires late recover-create and socket callbacks on %s before unmount', async action => {
  const drafts = new Drafts()
  const response = Promise.withResolvers<Response>()
  let pending: AbortSignal | undefined
  const old = workspace(paired, (_, { signal }) => {
    pending = signal
    return response.promise
  }, drafts)
  old.send({ type: 'hello' })
  old.send({
    type: 'request', id: 1, method: 'POST', path: '/api/sessions/recover-create',
    body: { requestId: '11111111-1111-4111-8111-111111111111', title: '任务' },
  })
  old.send({ type: 'connect', id: 2, sessionId })
  const socket = old.sockets[0]!
  const next = action === 'switch' ? workspace(local, undefined, drafts)
    : action === 'replace' ? workspace(paired, undefined, drafts) : undefined
  try {
    if (action === 'failed') old.send({ type: 'failed' })
    if (action === 'remove') await drafts.removeHost(paired.id)
    next?.send({ type: 'hello' })
    response.resolve(Response.json({ sessionId }))
    socket.onopen?.()
    socket.onmessage?.({ data: 'late' })
    socket.onclose?.({ code: 1000 })
    await tick()
    expect(old.events).toHaveLength(1)
    if (next) expect(next.events).toHaveLength(1)
    expect(pending?.aborted).toBe(true)
    expect(socket.readyState).toBe(3)
  } finally {
    old.dispose()
    next?.dispose()
  }
})

test('session sockets pin the origin, pass messages once and drop callbacks on replacement', () => {
  const page = workspace(paired)
  page.send({ type: 'hello' })
  page.send({ type: 'connect', id: 1, sessionId: '../escape' })
  page.send({ type: 'connect', id: 2, sessionId })
  page.send({ type: 'connect', id: 2, sessionId })
  expect(page.connections).toEqual([{
    url: 'wss://desk.example.org/ws/' + sessionId,
    headers: { Origin: paired.url, Authorization: 'Bearer ' + credential },
  }])
  const socket = page.sockets[0]!
  socket.onopen?.()
  socket.onmessage?.({ data: 'response' })
  page.send({ type: 'send', id: 2, data: 'approval' })
  page.dispose()
  expect(socket.readyState).toBe(3)
  socket.onopen?.()
  socket.onmessage?.({ data: 'late' })
  page.send({ type: 'send', id: 2, data: 'late' })
  expect(page.events.slice(1)).toEqual([
    { type: 'closed', id: 1 }, { type: 'open', id: 2 }, { type: 'message', id: 2, data: 'response' },
  ])
  expect(page.sent).toEqual(['approval'])
})

test('phone activity follows the first pending approval and the end of each live turn', () => {
  const page = workspace(local)
  try {
    page.send({ type: 'hello' })
    page.send({ type: 'connect', id: 1, sessionId })
    const socket = page.sockets[0]!
    const publish = (message: unknown) => socket.onmessage!({ data: JSON.stringify(message) })
    const request = { type: 'permission_request', requestId: 'write', requestInstanceId: 'old', toolName: 'Write', input: {} }
    const resolve = { type: 'permission_resolved', requestId: 'write', requestInstanceId: 'old', permissionType: 'tool' }
    const complete = { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } }
    publish({ type: 'session_state', turnState: 'idle' })
    publish({ type: 'status', state: 'idle' })
    publish({ type: 'session_state', turnState: 'running' })
    publish({ ...request, requestId: '' })
    publish({ ...request, sessionId: 'other' })
    publish({ type: 'agent_run_event', runAgentId: 'a', streamId: 'b', targetAgentId: 'c', event: complete })
    publish({ type: 'message_complete' })
    publish({ type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'settings' })
    expect(page.actions).toEqual([])
    publish(request)
    publish({ ...request, submitting: true })
    publish({ ...request, requestId: 'second' })
    expect(page.actions).toEqual(['activity'])
    publish({ ...request, requestInstanceId: 'new' })
    publish(resolve)
    publish({ ...resolve, permissionType: 'computer_use' })
    expect(page.actions).toHaveLength(2)
    publish({ ...resolve, requestInstanceId: 'new' })
    publish({ ...resolve, requestInstanceId: 'new' })
    expect(page.actions).toHaveLength(3)
    publish({ type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [] })
    expect(page.actions).toHaveLength(4)
    publish(complete)
    publish(complete)
    publish({ type: 'status', state: 'idle' })
    expect(page.actions).toHaveLength(5)
    publish({ type: 'status', state: 'thinking' })
    publish({ type: 'error', code: 'CLI_ERROR', message: 'failed' })
    publish(complete)
    expect(page.actions).toHaveLength(6)
    // A worker request can outlive the root turn. Refreshing its card must not start a new turn.
    publish({ input: { type: 'status' }, type: 'permission_request', requestId: 'worker', toolName: 'Read' })
    expect(page.actions).toHaveLength(7)
    publish({ type: 'session_state', turnState: ['idle'] })
    expect(page.actions).toHaveLength(7)
    publish(complete)
    publish({ ...request, requestId: 'worker', requestInstanceId: undefined })
    publish({ type: 'status', state: ['thinking'] })
    publish({ type: 'status', state: 'idle' })
    expect(page.actions).toHaveLength(8)
    expect(page.sent).toEqual([])
  } finally {
    page.dispose()
  }
})

test('only the current phone socket for each session can signal activity', () => {
  const drafts = new Drafts()
  const page = workspace(local, undefined, drafts)
  try {
    page.send({ type: 'hello' })
    const connect = (id: number, session: string) => {
      page.send({ type: 'connect', id, sessionId: session })
      const socket = page.sockets.at(-1)!
      return (state: string) => socket.onmessage!({ data: JSON.stringify({ type: 'status', state }) })
    }
    const old = connect(1, sessionId)
    const other = connect(2, 'another')
    old('thinking')
    other('streaming')
    const current = connect(3, sessionId)
    old('idle')
    expect(page.actions).toEqual([])
    other('idle')
    current('idle')
    expect(page.actions).toEqual(['activity', 'activity'])
    current('thinking')
    page.send({ type: 'close', id: 3 })
    current('idle')
    other('thinking')
    drafts.workspace.bind(local.id)
    other('idle')
    expect(page.actions).toHaveLength(2)
  } finally {
    page.dispose()
  }
})

test('a failed send closes one socket and never replays the accepted command', () => {
  const page = workspace(local)
  page.send({ type: 'hello' })
  for (const id of [1, 2, 3]) page.send({ type: 'connect', id, sessionId })
  page.sockets[0]!.send = () => { throw new Error('unavailable') }
  page.send({ type: 'send', id: 1, data: 'write' })
  page.send({ type: 'send', id: 1, data: 'stale' })
  page.send({ type: 'close', id: 2 })
  page.sockets[2]!.close()
  expect(page.events.slice(1)).toEqual([{ type: 'closed', id: 1 }, { type: 'closed', id: 2 }, { type: 'closed', id: 3 }])
  expect(page.connections).toHaveLength(3)
  expect(page.sent).toEqual([])
  page.dispose()
})

test('a delayed native close and a synchronous tunnel close each acknowledge once', () => {
  const page = workspace(local)
  page.send({ type: 'hello' })
  for (const id of [1, 2]) page.send({ type: 'connect', id, sessionId })
  expect(page.connections[0]).toEqual({
    url: 'ws://127.0.0.1:40888/ws/' + sessionId,
    headers: { Origin: '', Authorization: 'Bearer ' + credential },
  })
  const socket = page.sockets[0]!
  const finish = socket.onclose!
  const stale = socket.onmessage!
  socket.close = () => { socket.readyState = 2 }
  page.send({ type: 'close', id: 1 })
  stale({ data: 'late' })
  expect(page.events).toHaveLength(1)
  page.sockets[1]!.close = function () { this.readyState = 3 }
  page.send({ type: 'close', id: 2 })
  finish({ code: 1000 })
  finish({ code: 1000 })
  expect(page.events.slice(1)).toEqual([{ type: 'closed', id: 2 }, { type: 'closed', id: 1 }])
  page.dispose()
})

test('a 900 KiB question image exceeds the remote frame budget before the native write', () => {
  const data = JSON.stringify({
    type: 'permission_response', requestId: 'q', allowed: true,
    updatedInput: { answers: { Which: '蓝色' } },
    attachments: [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,' + btoa('x'.repeat(900 * 1024)) }],
  })
  for (const host of [paired, lan, local]) {
    const page = workspace(host)
    try {
      page.send({ type: 'hello' })
      page.send({ type: 'connect', id: 1, sessionId })
      page.sockets[0]!.onopen?.()
      page.send({ type: 'send', id: 1, data })
      if (host.auth === 'remote') {
        expect(page.sent).toHaveLength(0)
        expect(page.events.slice(1)).toEqual([{ type: 'open', id: 1 }, { type: 'closed', id: 1 }])
      } else {
        expect(page.sent).toEqual([data])
        expect(page.sockets[0]!.readyState).toBe(1)
      }
    } finally {
      page.dispose()
    }
  }
})

test('the public link rejects a 1 MiB UTF-8 frame while local delivery allows it once', () => {
  const data = '字'.repeat(349525) + '!'
  for (const host of [paired, local]) {
    const page = workspace(host)
    page.send({ type: 'hello' })
    page.send({ type: 'connect', id: 1, sessionId })
    page.send({ type: 'send', id: 1, data })
    const remote = host.auth === 'remote'
    expect(page.sent).toHaveLength(remote ? 0 : 1)
    expect(page.sockets[0]!.readyState).toBe(remote ? 3 : 1)
    page.dispose()
  }
})
