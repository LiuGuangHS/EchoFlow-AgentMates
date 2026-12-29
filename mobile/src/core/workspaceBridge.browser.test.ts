import { expect, test } from 'bun:test'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { Drafts } from '../state/storage'
import { ApiClient, type FetchAdapter } from './client'
import { phoneId } from './localRuntime'
import type { Host } from './types'
import { createWorkspaceBridge } from './workspaceBridge'

const remote: Host = { id: 'desk', name: 'Desk', url: 'https://desk.example.org', auth: 'remote' }
const credential = 'native_' + 'a'.repeat(43)
const path = '/api/browser-use'
const status = { enabled: true, driver: 'system', revision: 3 }
const disable = { enabled: false, revision: 3, confirmed: false }
const enable = { enabled: true, revision: 4, confirmed: true }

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
  const lan: Host = { ...remote, auth: 'lan', url: 'http://192.168.1.2:3456' }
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
  const rejected: [string, string, unknown?, boolean?][] = [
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
