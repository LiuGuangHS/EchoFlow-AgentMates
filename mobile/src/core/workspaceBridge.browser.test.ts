import { expect, test } from 'bun:test'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { Drafts } from '../state/storage'
import { ApiClient, type FetchAdapter } from './client'
import { phoneId } from './localRuntime'
import type { SocketLike } from './sessionTransport'
import type { Host } from './types'
import { createWorkspaceBridge, type WorkspaceBrowser } from './workspaceBridge'

const remote: Host = { id: 'desk', name: 'Desk', url: 'https://desk.example.org', auth: 'remote' }
const credential = 'native_' + 'a'.repeat(43)
const path = '/api/browser-use'
const status = { enabled: true, driver: 'system', revision: 3 }
const disable = { enabled: false, revision: 3, confirmed: false }
const enable = { enabled: true, revision: 4, confirmed: true }

const lan: Host = { ...remote, auth: 'lan', url: 'http://192.168.1.2:3456' }
const tab = {
  hostId: 'local', sessionId: 'session', turnId: 'turn', messageId: 'msg', runId: 'run', tabId: 'a+b',
  action: 'open', driver: 'system', state: 'active', revision: 1, sequence: 1, timestamp: 10,
} as const
const target = { runId: 'run', tabId: 'a+b' }

function viewer(host: Host, token = credential) {
  const drafts = new Drafts()
  const sockets: SocketLike[] = []
  const sent: string[] = []
  const events: WorkspaceEvent[] = []
  const views: (WorkspaceBrowser | undefined)[] = []
  const bridge = createWorkspaceBridge({
    client: new ApiClient(host, token, { fetch: async () => { throw Error('Unexpected request') } }),
    credential: token, drafts,
    post(event) { events.push(event) },
    showBrowser(view) { views.push(view) },
    socketFactory() {
      const socket: SocketLike = {
        readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(data) { sent.push(data) },
        close() { this.readyState = 3 },
      }
      sockets.push(socket)
      return socket
    },
    navigate() {}, openExternal() {}, openFiles() {}, openFile() {}, startup() {}, setBackEnabled() {},
  })
  const send = (message: unknown) => bridge.receive(JSON.stringify(message))
  send({ type: 'hello' })
  send({ type: 'ready' })
  function connect(id: number, sessionId = 'session') {
    send({ type: 'connect', id, sessionId })
    const socket = sockets.at(-1)!
    socket.onopen?.()
    return (activities: unknown[], owner = sessionId) => {
      const data = JSON.stringify({ type: 'browser_activity', sessionId: owner, activities })
      socket.onmessage?.({ data })
      return data
    }
  }
  return { ...bridge, send, connect, sockets, sent, events, views, drafts }
}

test.each([lan, remote])('the paired viewer consumes only its existing session socket ($auth)', host => {
  const page = viewer(host)
  try {
    expect(page.events[0]).toMatchObject({ type: 'welcome', browserViewer: true })
    const publish = page.connect(1)
    const other = page.connect(2, 'other')
    const open = { type: 'browser', id: 1, target }
    page.send(open)
    publish([tab], 'other')
    page.send(open)
    expect(page.views).toEqual([])
    const data = publish([{ ...tab, hostId: 'other' }, tab, { ...tab, sessionId: 'other' }])
    expect(page.events.at(-1)).toEqual({ type: 'message', id: 1, data })
    for (const invalid of [
      { ...open, id: 2 }, { ...open, id: 99 }, { ...open, target: null }, { ...open, target: {} },
      { ...open, target: { ...target, runId: 'stale' } }, { ...open, target: { ...target, tabId: 'stale' } },
      { ...open, target: { ...target, action: 'takeover' } }, { ...open, sessionId: 'other' },
    ]) page.send(invalid)
    expect(page.views).toEqual([])
    page.send(open)
    page.send(open)
    expect(page.views).toHaveLength(1)
    expect(page.views[0]).toMatchObject({
      sessionId: 'session', ready: true, tabs: [tab], initialKey: '["local","session","run","turn","msg","a+b","system"]',
    })
    other([{ ...tab, sessionId: 'other' }])
    expect(page.views).toHaveLength(1)
    const closed = { ...tab, state: 'closed', action: 'close', sequence: 2, revision: 2 } as const
    publish([closed])
    expect(page.views.at(-1)?.tabs).toEqual([closed])
    page.dismissBrowser()
    const count = page.views.length
    publish([])
    page.send(open)
    expect(page.views).toHaveLength(count)
    page.send({ type: 'browser', id: 1 })
    expect(page.views.at(-1)).toMatchObject({ sessionId: 'session', tabs: [], ready: true })
    expect(page.views.at(-1)?.initialKey).toBeUndefined()
    expect(page.sockets).toHaveLength(2)
    expect(page.sent).toEqual([])
  } finally {
    page.dispose()
  }
})

test('rebinding closes the native viewer and drops frames from the previous device', () => {
  const page = viewer(remote)
  try {
    const publish = page.connect(1)
    publish([tab])
    page.send({ type: 'browser', id: 1, target })
    expect(page.views.at(-1)?.ready).toBe(true)
    const count = page.events.length
    page.drafts.workspace.bind(phoneId)
    publish([tab])
    page.send({ type: 'browser', id: 1, target })
    expect(page.views.at(-1)).toBeUndefined()
    expect(page.events).toHaveLength(count)
    expect(page.sent).toEqual([])
  } finally {
    page.dispose()
  }
})

test('a dropped browser waits for its own fresh snapshot and ignores a retiring socket and its commands', () => {
  const page = viewer(remote)
  try {
    const first = page.connect(1)
    first([tab])
    page.send({ type: 'browser', id: 1, target })
    const original = page.views.at(-1)
    expect(original?.ready).toBe(true)
    page.sockets[0]!.onerror?.()
    expect(page.views.at(-1)?.ready).toBe(false)
    expect(page.views.at(-1)?.tabs).toBeUndefined()
    page.connect(2, 'other')([{ ...tab, sessionId: 'other' }])
    const second = page.connect(3)
    first([tab])
    page.send({ type: 'browser', id: 1 })
    expect(page.views.at(-1)?.ready).toBe(false)
    second([tab])
    expect(page.views.at(-1)).toMatchObject({ ready: true, tabs: [tab], initialKey: original?.initialKey })
    expect(page.views.at(-1)?.syncEpoch).not.toBe(original?.syncEpoch)
    page.dispose()
    const count = page.views.length
    second([])
    page.send({ type: 'browser', id: 3 })
    expect(page.views).toHaveLength(count)
    expect(page.sent).toEqual([])
  } finally {
    page.dispose()
  }
})

test('an overlapping session replacement immediately retires the previous browser snapshot', () => {
  const page = viewer(lan)
  try {
    const first = page.connect(1)
    first([tab])
    page.send({ type: 'browser', id: 1, target })
    expect(page.views.at(-1)?.ready).toBe(true)
    const second = page.connect(2)
    first([tab])
    expect(page.views.at(-1)?.ready).toBe(false)
    second([])
    expect(page.views.at(-1)).toMatchObject({ ready: true, tabs: [] })
    page.dismissBrowser()
    page.send({ type: 'browser', id: 1, target })
    expect(page.views.at(-1)).toBeUndefined()
  } finally {
    page.dispose()
  }
})

test('local, web and credentialless hosts cannot request a native browser even with a matching activity', () => {
  for (const [host, token] of [
    [{ ...lan, id: phoneId, url: 'http://127.0.0.1:40900' }, credential],
    [{ ...remote, page: true }, credential], [remote, ''],
  ] as const) {
    const page = viewer(host, token)
    try {
      expect(page.events[0]).not.toHaveProperty('browserViewer')
      if (token) page.connect(1)([tab])
      page.send({ type: 'browser', id: 1, target })
      page.send({ type: 'browser', id: 1 })
      expect(page.views).toEqual([])
    } finally {
      page.dispose()
    }
  }
})

function workspace(fetch: FetchAdapter, host = remote, token = credential, timeoutMs?: number) {
  const replies: Extract<WorkspaceEvent, { type: 'response' }>[] = []
  const bridge = createWorkspaceBridge({
    client: new ApiClient(host, token, { fetch, timeoutMs }),
    credential: token,
    drafts: new Drafts(),
    post(event) { if (event.type === 'response') replies.push(event) },
    socketFactory() { throw new Error('Unexpected socket') },
    navigate() {}, openExternal() {}, openFiles() {}, openFile() {}, startup() {}, setBackEnabled() {},
  })
  const send = (message: unknown) => bridge.receive(JSON.stringify(message))
  send({ type: 'hello' })
  return { send, replies, dispose: bridge.dispose }
}

test('the public device uses its own bearer for the projected browser switch and never repeats a write', async () => {
  const calls: Parameters<FetchAdapter>[] = []
  const page = workspace(async (...args) => {
    calls.push(args)
    return Response.json({
      ...status, enabled: calls.length !== 2, revision: calls.length + 2,
      systemBrowser: 'chrome', external: { connectionId: 'private' }, available: { system: true },
    })
  })
  try {
    page.send({ type: 'request', id: 1, method: 'GET', path })
    for (const id of [2, 2]) page.send({ type: 'request', id, method: 'PUT', path, body: disable })
    page.send({ type: 'request', id: 3, method: 'PUT', path, body: enable })
    await Bun.sleep(0)
    expect(calls.map(([, init]) => [init.method, init.body])).toEqual([
      ['GET', undefined], ['PUT', JSON.stringify(disable)], ['PUT', JSON.stringify(enable)],
    ])
    for (const [url, init] of calls) {
      expect(url).toBe(remote.url + path)
      expect(init).toMatchObject({
        credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer ' + credential, Origin: remote.url },
      })
    }
    expect(page.replies).toEqual([
      { type: 'response', id: 1, status: 200, body: status },
      { type: 'response', id: 2, status: 200, body: { ...status, enabled: false, revision: 4 } },
      { type: 'response', id: 3, status: 200, body: { ...status, revision: 5 } },
    ])
  } finally {
    page.dispose()
  }
})

test('the native bridge rejects the phone, LAN, page hosts and unpaired connections', async () => {
  const local: Host = { ...lan, id: phoneId, url: 'http://127.0.0.1:40888' }
  for (const [host, token] of [
    [local, credential], [lan, credential], [{ ...remote, page: true }, credential], [remote, ''],
  ] as const) {
    let calls = 0
    const page = workspace(async () => {
      calls++
      return Response.json(status)
    }, host, token)
    try {
      page.send({ type: 'request', id: 1, method: 'GET', path })
      page.send({ type: 'request', id: 2, method: 'PUT', path, body: enable })
      await Bun.sleep(0)
      expect(calls).toBe(0)
      expect(page.replies).toMatchObject([{ status: 404 }, { status: 404 }])
    } finally {
      page.dispose()
    }
  }
})

test('the browser switch rejects queries, images, missing consent, invalid revisions and all driver actions before transport', async () => {
  const browser = '/api/sessions/073b8670-9249-4ea5-8241-93295d30d2e6/workspace/browser?runId=r&tabId=t'
  const rejected: [string, string, unknown?, boolean?][] = [
    ['GET', browser], ['GET', browser + '&replay=1'], ['POST', browser, { action: 'takeover', revision: 1 }],
    ['GET', path + '?driver=system'], ['GET', path + '?'], ['GET', path, {}], ['GET', path, undefined, true],
    ['GET', path + '/status'], ['PUT', path + '?local=true', disable], ['POST', path, enable], ['DELETE', path],
    ['PUT', '/api/public-access/browser-settings', enable], ['PUT', path, { enabled: true, revision: 3 }],
    ['PUT', path, { ...enable, confirmed: false }], ['PUT', path, { ...disable, confirmed: 'yes' }],
    ['PUT', path, { enabled: false }], ['PUT', path, { ...disable, enabled: 0 }],
  ]
  for (const revision of [-1, 0.1, '2', Number.MAX_SAFE_INTEGER + 1])
    rejected.push(['PUT', path, { ...disable, revision }])
  for (const field of ['driver', 'systemBrowser', 'action', 'endpoint', 'connectionId', 'local'])
    rejected.push(['PUT', path, { ...enable, [field]: 'extra' }])
  let calls = 0
  const page = workspace(async () => {
    calls++
    return Response.json(status)
  })
  try {
    for (const [i, [method, url, body, image]] of rejected.entries())
      page.send({ type: 'request', id: i + 1, method, path: url, body, image })
    await Bun.sleep(0)
    expect(calls).toBe(0)
    expect(page.replies).toHaveLength(rejected.length)
    expect(page.replies.every(reply => reply.status === 404)).toBe(true)
  } finally {
    page.dispose()
  }
})

test('browser denial, conflicts, revocation and old hosts reach the renderer by status only', async () => {
  const responses = [
    new Response(null, { status: 403 }), Response.json(status),
    Response.json({ error: 'private' }, { status: 409 }), new Response(null, { status: 403 }),
    new Response(null, { status: 401 }), new Response(null, { status: 404 }),
  ]
  const page = workspace(async () => responses.shift()!)
  try {
    for (const [index, method] of ['GET', 'GET', 'PUT', 'PUT', 'GET', 'GET'].entries()) {
      page.send({ type: 'request', id: index + 1, method, path, body: method === 'PUT' ? disable : undefined })
    }
    await Bun.sleep(0)
    expect(page.replies).toHaveLength(6)
    for (const [index, code] of [403, 200, 409, 403, 401, 404].entries()) {
      expect(page.replies).toContainEqual({ type: 'response', id: index + 1, status: code, ...(code === 200 && { body: status }) })
    }
  } finally {
    page.dispose()
  }
})

test('an incomplete old browser response yields no usable switch or write receipt', async () => {
  const page = workspace(async () => Response.json({ enabled: false, driver: 'system', endpoint: 'private' }))
  try {
    page.send({ type: 'request', id: 1, method: 'GET', path })
    page.send({ type: 'request', id: 2, method: 'PUT', path, body: { enabled: false, revision: 3 } })
    await Bun.sleep(0)
    expect(page.replies).toEqual([
      { type: 'response', id: 1, status: 204 },
      { type: 'response', id: 2, status: 204 },
    ])
  } finally {
    page.dispose()
  }
})

test('browser writes respect the native timeout and disposal without replay', async () => {
  const signals: AbortSignal[] = []
  const page = workspace((_, { signal }) => new Promise((_, reject) => {
    signals.push(signal)
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }), remote, credential, 1)
  try {
    page.send({ type: 'request', id: 1, method: 'PUT', path, body: enable })
    await Bun.sleep(10)
    expect(page.replies).toMatchObject([{ id: 1, status: 0 }])
    page.send({ type: 'request', id: 2, method: 'PUT', path, body: enable })
  } finally {
    page.dispose()
  }
  await Bun.sleep(0)
  expect(signals.map(signal => signal.aborted)).toEqual([true, true])
  expect(page.replies).toHaveLength(1)
})
