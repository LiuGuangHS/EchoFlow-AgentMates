import { expect, test } from 'bun:test'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { ApiClient, type FetchAdapter } from './client'
import { phoneId } from './localRuntime'
import type { SocketLike, SocketFactory } from './sessionTransport'
import type { Host } from './types'
import { createWorkspaceBridge } from './workspaceBridge'

const sessionId = 'e46a17fc-a381-42af-bab6-ed9d2135661b'
const local: Host = { id: phoneId, name: '此手机', url: 'http://127.0.0.1:40888', auth: 'lan' }
const paired: Host = { id: 'desk', name: 'Desk', url: 'https://desk.example.org', auth: 'remote' }
const credential = 'fixture-credential'
const tick = () => Bun.sleep(0)

function workspace(host: Host, fetch: FetchAdapter = async () => Response.json({})) {
  const events: WorkspaceEvent[] = []
  const actions: unknown[] = []
  const sent: string[] = []
  const connections: Parameters<SocketFactory>[0][] = []
  const sockets: SocketLike[] = []
  const bridge = createWorkspaceBridge({
    client: new ApiClient(host, credential, { fetch }),
    credential,
    projectRoot: '/private/project',
    post(event) { events.push(event) },
    navigate(page) { actions.push(page) },
    openFiles(id) { actions.push(id) },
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
  for (const name of ['hosts', 'settings', 'dashboard', 'phone']) page.send({ type: 'navigate', page: name })
  page.send({ type: 'files', sessionId: '../another' })
  page.send({ type: 'files', sessionId })
  page.send({ type: 'failed' })
  page.dispose()
  page.send({ type: 'navigate', page: 'phone' })
  expect(page.actions).toEqual([true, false, 'hosts', 'settings', 'dashboard', 'phone', sessionId, false])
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
  ].entries()) page.send({ ...message, method: 'GET', id: i + 2, path })
  await tick()
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject([local.url + '/api/sessions', {
    redirect: 'error', credentials: 'omit', method: 'POST',
    headers: { Authorization: 'Bearer ' + credential }, body: JSON.stringify(message.body),
  }])
  expect(page.events).toContainEqual({ type: 'response', id: 1, status: 200, body: { id: sessionId } })
  expect(page.events.filter(e => e.type === 'response' && e.status === 404)).toHaveLength(10)
  expect(JSON.stringify(page.events)).not.toContain(credential)
  page.dispose()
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
  expect(page.events[0]).toEqual({ type: 'welcome', name: 'Desk', projectRoot: undefined })
  expect(calls).toEqual(paths.map(path => paired.url + path))
  expect(page.events).toContainEqual({ type: 'response', id: 3, status: 200, body: 'data:image/png;base64,cG5n' })
  expect(page.events).toContainEqual({ type: 'response', id: 2, status: 204, body: undefined })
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
  page.send({ type: 'close', id: 2 })
  page.sockets[2]!.close()
  expect(page.events.slice(1)).toEqual([{ type: 'closed', id: 1 }, { type: 'closed', id: 3 }])
  expect(page.connections).toHaveLength(3)
  expect(page.sent).toEqual([])
  page.dispose()
})
