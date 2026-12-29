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

function workspace(host: Host, fetch: FetchAdapter = async () => Response.json({}), drafts = new Drafts(),
  pickImages?: Parameters<typeof createWorkspaceBridge>[0]['pickImages']) {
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
    post(event) { events.push(event) },
    navigate(page) { actions.push(page) },
    openExternal(url) { actions.push(url) },
    openFiles(id) { actions.push(id) },
    openFile(id, path) { actions.push({ id, path }) },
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
    type: 'welcome', name: local.name, projectRoot: '/private/project',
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

test('only a paired computer can conditionally discard a valid placeholder', async () => {
  const calls: string[] = []
  const page = workspace(paired, async url => {
    calls.push(url)
    return Response.json({ ok: true })
  })
  page.send({ type: 'hello' })
  const path = '/api/sessions/' + sessionId + '/discard-placeholder'
  for (const [index, target] of [path, path + '/extra', path.replace(sessionId, 'live-status')].entries()) {
    page.send({ type: 'request', id: index + 1, method: 'POST', path: target })
  }
  await tick()
  expect(calls).toEqual([paired.url + path])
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
  expect(calls).toEqual(['/branch', '/rewind', '/optimize-draft'].map(suffix => 'POST ' + local.url + path + suffix))
  expect(page.events).toContainEqual({ type: 'response', id: 1, status: 409,
    body: { error: 'HISTORY_CHANGED', code: 'HISTORY_CHANGED', message: 'Changed' } })
  expect(page.events).toContainEqual(expect.objectContaining({ type: 'response', id: 2, status: 400 }))
  expect(JSON.stringify(page.events)).not.toContain(credential)
  expect(page.events).toContainEqual(expect.objectContaining({ type: 'response', id: 3, status: 502 }))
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
