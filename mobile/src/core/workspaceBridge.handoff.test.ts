import { expect, test } from 'bun:test'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { handoffRoute, type HandoffTicket } from '../../../src/shared/workspaceHandoff'
import { Drafts } from '../state/storage'
import { ApiClient, type FetchAdapter } from './client'
import { phoneId } from './localRuntime'
import type { Host } from './types'
import { createWorkspaceBridge } from './workspaceBridge'

const remote: Host = { id: 'remote', name: 'Desktop', auth: 'remote', url: 'https://paired.example.org' }
const lan: Host = { ...remote, id: 'lan', auth: 'lan', url: 'http://192.168.1.2:3456' }
const sessionId = crypto.randomUUID()
const hostId = crypto.randomUUID()
const id = crypto.randomUUID()
const ticket: HandoffTicket = { hostId, id, sessionId, expiresAt: Date.now() + 300_000 }
const submission = { hostId, id, sessionId, target: { kind: 'file', path: 'src/example.ts', line: 5 } }
const prepare = { sessionId, review: false }
const credential = 'native_' + 'f'.repeat(43)

function fixture(host: Host, adapter?: FetchAdapter, onResponse?: () => void) {
  const events: WorkspaceEvent[] = []
  const cleanup: string[] = []
  const drafts = new Drafts()
  const calls: { url: string; body: unknown }[] = []
  let focused = true
  const client = new ApiClient(host, credential, {
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(String(options.body)) })
      if (adapter) return adapter(url, options)
      return Response.json(url.endsWith('/prepare') ? ticket : { sent: true, secret: 'private' })
    },
  })
  const bridge = createWorkspaceBridge({
    client, credential, drafts, canHandoff: () => focused,
    socketFactory: () => ({
      readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
      send() { throw new Error('No chat commands expected') },
      close() {
        this.readyState = 3
        cleanup.push('close')
      },
    }),
    onDispose() { cleanup.push('dispose') },
    post(event) {
      events.push(event)
      if (event.type === 'response') onResponse?.()
    },
    startup() {}, setBackEnabled() {}, openExternal() {}, navigate() {}, openFiles() {}, openFile() {},
  })
  const send = (value: unknown) => bridge.receive(JSON.stringify(value))
  send({ type: 'hello' })
  send({ type: 'ready' })
  send({ type: 'connect', id: 1, sessionId })
  async function request(sequence: number, body: unknown, suffix = '') {
    send({ type: 'request', id: sequence, method: 'POST', path: handoffRoute + suffix, body })
    await Bun.sleep(0)
    return events.find(event => event.type === 'response' && event.id === sequence)
  }
  return { events, calls, cleanup, drafts, request, send, blur() { focused = false }, dispose: bridge.dispose }
}

test.each([lan, remote])('hands off through the paired $auth request transport once without leaking native state', async host => {
  const page = fixture(host)
  try {
    expect(page.events[0]).toMatchObject({ handoff: true })
    expect(await page.request(2, prepare, '/prepare')).toMatchObject({ body: ticket })
    expect(await page.request(3, { ...submission, hostId: crypto.randomUUID() })).toMatchObject({ status: 409 })
    expect(await page.request(4, { ...submission, command: 'open' })).toMatchObject({ status: 409 })
    expect(await page.request(5, submission)).toEqual({ type: 'response', id: 5, status: 200, body: { sent: true } })
    expect(await page.request(6, submission)).toMatchObject({ status: 409 })
    expect(page.calls).toEqual([
      { url: host.url + handoffRoute + '/prepare', body: prepare },
      { url: host.url + handoffRoute, body: submission },
    ])
    expect(JSON.stringify(page.events)).not.toContain(credential)
    expect(JSON.stringify(page.events)).not.toContain('private')
  } finally { page.dispose() }
})

test('forwards the file digest once and consumes a stale preview before another submit', async () => {
  const page = fixture(remote, async url => url.endsWith('/prepare')
    ? Response.json(ticket)
    : Response.json({ error: 'HANDOFF_STALE' }, { status: 409 }))
  const input = { ...submission, target: { ...submission.target, version: 'f'.repeat(64) } }
  try {
    await page.request(2, prepare, '/prepare')
    expect(await page.request(3, input)).toEqual({ type: 'response', id: 3, status: 409 })
    expect(await page.request(4, submission)).toMatchObject({ status: 409 })
    expect(page.calls.map(call => call.body)).toEqual([prepare, input])
  } finally { page.dispose() }
})

test('draft receipts and handoffs share one request sequence and deliver each response once', async () => {
  const page = fixture(remote)
  const start = { type: 'request', method: 'POST', path: handoffRoute + '/prepare', body: prepare }
  try {
    page.send({ type: 'flushDrafts', id: 2 })
    page.send({ ...start, id: 2 })
    await Bun.sleep(0)
    page.send({ ...start, id: 3 })
    page.send({ type: 'flushDrafts', id: 3 })
    await Bun.sleep(0)
    const submit = { type: 'request', id: 4, method: 'POST', path: handoffRoute, body: submission }
    page.send(submit)
    page.send(submit)
    await Bun.sleep(0)
    await page.request(5, submission)
    expect(page.events.slice(1)).toEqual([
      { type: 'response', id: 2, status: 507 },
      { type: 'response', id: 3, status: 200, body: ticket },
      { type: 'response', id: 4, status: 200, body: { sent: true } },
      { type: 'response', id: 5, status: 409 },
    ])
    expect(page.calls).toHaveLength(2)
  } finally { page.dispose() }
})

test('a port failure after accepting a response never triggers a second receipt', async () => {
  let delivered = 0
  const page = fixture(lan, undefined, () => {
    if (++delivered === 1) throw new Error('Port closed after delivery')
  })
  try {
    await page.request(2, prepare, '/prepare')
    expect(page.events.slice(1)).toEqual([{ type: 'response', id: 2, status: 200, body: ticket }])
    expect(page.calls).toHaveLength(1)
  } finally { page.dispose() }
})

test('a ticket that expired in transit never reaches the renderer', async () => {
  const page = fixture(lan, async () => Response.json({ ...ticket, expiresAt: Date.now() - 1 }))
  try {
    expect(await page.request(2, prepare, '/prepare')).toEqual({ type: 'response', id: 2, status: 409 })
    expect(await page.request(3, submission)).toEqual({ type: 'response', id: 3, status: 409 })
    expect(page.calls).toHaveLength(1)
  } finally { page.dispose() }
})

test('rejects a stale socket, a changed host, a covered document, an old server and local phone requests', async () => {
  let count = 0
  const page = fixture(remote, async () => Response.json(++count === 1 ? ticket : { ...ticket, hostId: crypto.randomUUID() }))
  try {
    await page.request(2, prepare, '/prepare')
    page.send({ type: 'close', id: 1 })
    page.send({ type: 'connect', id: 3, sessionId })
    expect(await page.request(4, submission)).toMatchObject({ status: 409 })
    expect(await page.request(5, prepare, '/prepare')).toMatchObject({ status: 409 })
    page.blur()
    expect(await page.request(6, prepare, '/prepare')).toMatchObject({ status: 403 })
    expect(page.calls).toHaveLength(2)
  } finally { page.dispose() }
  const old = fixture(lan, async () => Response.json({ message: 'private detail' }, { status: 404 }))
  const local = fixture({ ...lan, id: phoneId })
  try {
    expect(await old.request(2, prepare, '/prepare')).toEqual({ type: 'response', id: 2, status: 404 })
    expect(await old.request(3, submission)).toMatchObject({ status: 409 })
    expect(old.calls).toHaveLength(1)
    expect(local.events[0]).not.toHaveProperty('handoff')
    expect(await local.request(2, prepare, '/prepare')).toMatchObject({ status: 403 })
    expect(local.calls).toHaveLength(0)
  } finally {
    old.dispose()
    local.dispose()
  }
})

test('ignores a late preparation from an earlier workspace and consumes an uncertain send before reconnect', async () => {
  const reply = Promise.withResolvers<Response>()
  const page = fixture(lan, () => reply.promise)
  const lost = fixture(remote, async url => {
    if (url.endsWith('/prepare')) return Response.json(ticket)
    throw new Error('lost confirmation')
  })
  try {
    const late = page.request(2, prepare, '/prepare')
    page.drafts.workspace.bind(remote.id)
    expect(page.cleanup).toEqual(['close', 'dispose'])
    reply.resolve(Response.json(ticket))
    expect(await late).toBeUndefined()
    page.dispose()
    expect(page.cleanup).toEqual(['close', 'dispose'])
    await lost.request(2, prepare, '/prepare')
    expect(await lost.request(3, submission)).toMatchObject({ status: 0 })
    expect(await lost.request(4, submission)).toMatchObject({ status: 409 })
    expect(lost.calls).toHaveLength(2)
  } finally {
    page.dispose()
    lost.dispose()
  }
})

test.each(['prepare', 'submit'])('cancelling a pending %s drops late success and leaves no reusable ticket', async phase => {
  const reply = Promise.withResolvers<Response>()
  let pending: AbortSignal | undefined
  const page = fixture(remote, async (url, { signal }) => {
    if (phase === 'submit' && url.endsWith('/prepare')) return Response.json(ticket)
    pending = signal
    return reply.promise
  })
  try {
    if (phase === 'submit') await page.request(2, prepare, '/prepare')
    const late = phase === 'prepare' ? page.request(3, prepare, '/prepare') : page.request(3, submission)
    expect(pending?.aborted).toBe(false)
    page.send({ type: 'cancel', id: 3 })
    expect(pending?.aborted).toBe(true)
    reply.resolve(Response.json(phase === 'prepare' ? ticket : { sent: true }))
    expect(await late).toBeUndefined()
    expect(await page.request(4, submission)).toEqual({ type: 'response', id: 4, status: 409 })
    expect(page.calls).toHaveLength(phase === 'prepare' ? 1 : 2)
    expect(page.cleanup).toEqual([])
  } finally {
    reply.resolve(Response.json({}))
    page.dispose()
  }
})

test('a replacement socket cannot restore a previous socket ticket when it closes first', async () => {
  const page = fixture(remote)
  try {
    expect(await page.request(2, prepare, '/prepare')).toMatchObject({ body: ticket })
    page.send({ type: 'connect', id: 3, sessionId })
    page.send({ type: 'close', id: 3 })
    expect(await page.request(4, submission)).toMatchObject({ status: 409 })
    expect(await page.request(5, prepare, '/prepare')).toMatchObject({ status: 409 })
    expect(page.calls).toHaveLength(1)
  } finally { page.dispose() }
})

test.each(['prepare', 'submit'])('drops a late %s response after the session reconnects', async phase => {
  const reply = Promise.withResolvers<Response>()
  const page = fixture(lan, async url => {
    if (phase === 'submit' && url.endsWith('/prepare')) return Response.json(ticket)
    return reply.promise
  })
  try {
    if (phase === 'submit') await page.request(2, prepare, '/prepare')
    const late = phase === 'prepare' ? page.request(3, prepare, '/prepare') : page.request(3, submission)
    page.send({ type: 'connect', id: 4, sessionId })
    page.send({ type: 'close', id: 4 })
    reply.resolve(Response.json(phase === 'prepare' ? ticket : { sent: true }))
    expect(await late).toMatchObject({ status: phase === 'prepare' ? 409 : 502 })
    expect(await page.request(5, submission)).toMatchObject({ status: 409 })
    expect(page.calls).toHaveLength(phase === 'prepare' ? 1 : 2)
  } finally { page.dispose() }
})
