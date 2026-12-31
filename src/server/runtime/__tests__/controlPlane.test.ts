import { describe, expect, test } from 'bun:test'
import type { ServerMessage } from '../../ws/events.js'
import type { SessionConnection } from '../../ws/handler.js'
import { drainRuntimeEvents, readScriptedApproval } from '../__fixtures__/contractSuite.js'
import { createFakeDshShapedDriver } from '../__fixtures__/fakeDrivers.js'
import { createEventStamper } from '../eventStamp.js'
import {
  UnsupportedRuntimeCapabilityError,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimeExit,
  type RuntimeInstallation,
} from '../contract.js'
import {
  RuntimeHostClosedError,
  RuntimeInstallationConflictError,
  RuntimeSessionAlreadyOpenError,
  UnknownRuntimeDriverError,
  UnknownRuntimeInstallationError,
  UnknownRuntimeSessionError,
  createRuntimeHost,
  type RuntimeHost,
  type RuntimeHostOptions,
} from '../controlPlane.js'

const installation: RuntimeInstallation = {
  installationId: 'inst-1',
  engineId: 'dsh',
  driverId: 'dsh-acp',
  distribution: 'bundled',
  location: { kind: 'local' },
  executablePath: '/bin/true',
  version: null,
}

async function hostWithSession(options: RuntimeHostOptions = {}) {
  const host = createRuntimeHost(options)
  host.registerDriver(createFakeDshShapedDriver())
  const { runId } = await host.connect({ installation, cwd: '/tmp' })
  const session = await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
  return { host, session, runId }
}

async function approvalClient(host: RuntimeHost) {
  const { handleWebSocket } = await import('../../ws/handler.js')
  const replies: ServerMessage[] = []
  const socket: SessionConnection = {
    data: {
      sessionId: 'session-1', runtimeHost: host, channel: 'client', connectedAt: Date.now(),
      sdkToken: null, serverPort: 0, serverHost: '127.0.0.1',
    },
    send(payload) {
      replies.push(JSON.parse(String(payload)))
      return 1
    },
    close() {},
  }
  return {
    replies,
    allow(requestId: string) {
      handleWebSocket.message(socket, JSON.stringify({ type: 'permission_response', requestId, allowed: true }))
    },
  }
}

async function collect(iterable: AsyncIterable<RuntimeEvent>) {
  const events: RuntimeEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

describe('runtime control plane', () => {
  test('send routes to the session opened for that product id', async () => {
    const { host, runId } = await hostWithSession()
    const events = await collect(host.send('session-1', { text: 'hello' }))
    expect(events.every(event => event.sessionId === 'session-1' && event.runId === runId)).toBe(true)
    expect(events.map((event) => event.kind)).toEqual([
      'session.state',
      'assistant.delta',
      'assistant.delta',
      'turn.completed',
      'session.state',
    ])
    await host.close()
  })

  test('unknown session ids are rejected, never routed by accident', async () => {
    const { host } = await hostWithSession()
    expect(() => host.send('session-404', { text: 'hello' })).toThrow(UnknownRuntimeSessionError)
    expect(() => host.getSession('session-404')).toThrow(UnknownRuntimeSessionError)
    expect(() => host.respondApproval('session-404', 'approval-1', 'allow')).toThrow(UnknownRuntimeSessionError)
    await host.close()
  })

  test('a second connect with the same context reuses the first connection', async () => {
    const base = createFakeDshShapedDriver()
    let closed = 0
    const driver: RuntimeDriver = {
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async close() {
            closed += 1
            await connection.close()
          },
        }
      },
    }
    const host = createRuntimeHost()
    host.registerDriver(driver)
    const first = await host.connect({ installation, cwd: '/tmp' })
    const second = await host.connect({ installation, cwd: '/tmp' })
    expect(second).toEqual(first)
    expect(closed).toBe(0)
    await host.close()
    expect(closed).toBe(1)
  })

  test('a changed execution context requires an explicit replacement', async () => {
    const base = createFakeDshShapedDriver()
    let closed = 0
    const driver: RuntimeDriver = {
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async close() {
            closed += 1
            await connection.close()
          },
        }
      },
    }
    const host = createRuntimeHost()
    host.registerDriver(driver)
    await host.connect({ installation, cwd: '/tmp' })
    await expect(host.connect({ installation, cwd: '/tmp/other' })).rejects.toBeInstanceOf(RuntimeInstallationConflictError)
    const replacement = await host.connect({ installation, cwd: '/tmp/other', replace: true })
    expect(replacement.runId).toBeDefined()
    expect(closed).toBe(1)
    await host.close()
  })

  test('does not reuse a pending or live connection for a different installation or account', async () => {
    const host = createRuntimeHost()
    host.registerDriver(createFakeDshShapedDriver())
    const options = { installation, cwd: '/tmp', env: { ACCOUNT: 'first', REGION: 'a' } }
    const otherEngine = { ...installation, engineId: 'antigravity', driverId: 'antigravity-acp' } as const
    const first = host.connect(options)
    const conflict = host.connect({ ...options, installation: otherEngine })
    await expect(conflict).rejects.toBeInstanceOf(RuntimeInstallationConflictError)
    const { connection } = await first
    await host.openSession({ installationId: installation.installationId, sessionId: 'a', cwd: '/work/a' })
    for (const changed of [
      { installation: otherEngine },
      { installation: { ...installation, executablePath: '/other/agy' } },
      { installation: { ...installation, location: { kind: 'wsl', distro: 'Ubuntu' } as const } },
      { env: { ACCOUNT: 'second', REGION: 'a' } },
    ]) {
      await expect(host.connect({ ...options, ...changed })).rejects.toBeInstanceOf(RuntimeInstallationConflictError)
    }
    expect((await host.connect({ ...options, env: { REGION: 'a', ACCOUNT: 'first' } })).connection).toBe(connection)
    await host.openSession({ installationId: installation.installationId, sessionId: 'b', cwd: '/work/b' })
    await host.closeSession('a')
    expect(await collect(host.send('b', { text: 'still here' }))).toContainEqual(expect.objectContaining({ kind: 'turn.completed' }))
    await host.close()
  })

  test('explicitly unsetting an inherited variable survives launch and differs from inheritance', async () => {
    const host = createRuntimeHost()
    const base = createFakeDshShapedDriver()
    let cleared = false
    host.registerDriver({
      ...base,
      async start(input) {
        const effective = { REGION: 'inherited', ...input.env }
        cleared = effective.REGION === undefined
        return base.start(input)
      },
    })
    try {
      await host.connect({ installation, cwd: '/tmp', env: { REGION: undefined } })
      expect(cleared).toBe(true)
      await expect(host.connect({ installation, cwd: '/tmp' })).rejects.toBeInstanceOf(RuntimeInstallationConflictError)
    } finally {
      await host.close()
    }
  })

  test('shutdown during replacement closes the old connection without starting another engine', async () => {
    const host = createRuntimeHost()
    const base = createFakeDshShapedDriver()
    let starts = 0
    host.registerDriver({
      ...base,
      async start(input) {
        starts++
        return base.start(input)
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    const replacement = host.connect({ installation, cwd: '/other', replace: true })
    const closing = host.close()
    await expect(replacement).rejects.toBeInstanceOf(RuntimeHostClosedError)
    await closing
    expect(starts).toBe(1)
  })

  test('a late exit from the replaced connection leaves the new one usable', async () => {
    const exits: Array<(exit: RuntimeExit) => void> = []
    const base = createFakeDshShapedDriver()
    const driver: RuntimeDriver = {
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          onExit(listener) {
            exits.push(listener)
            // A real child process cannot be unsubscribed from: its exit may
            // arrive after the connection was replaced.
            return () => {}
          },
        }
      },
    }
    const host = createRuntimeHost()
    host.registerDriver(driver)
    await host.connect({ installation, cwd: '/tmp' })
    const second = await host.connect({ installation, cwd: '/tmp', replace: true })
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    expect(exits).toHaveLength(2)
    const [previousExit] = exits
    if (!previousExit) throw new Error('Expected an exit listener for the replaced connection')
    previousExit({ code: 1, signal: null })
    expect(host.capabilitiesOf('session-1')).toBeDefined()
    const events = await collect(host.send('session-1', { text: 'hello' }))
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([{ runId: second.runId, reason: 'end_turn' }])
    await second.connection.close()
    await host.close()
  })

  test('concurrent connects for one installation leave no connection the host cannot close', async () => {
    const base = createFakeDshShapedDriver()
    let started = 0
    let closed = 0
    const driver: RuntimeDriver = {
      ...base,
      async start(input) {
        started += 1
        await new Promise(resolve => setTimeout(resolve, 10))
        const connection = await base.start(input)
        return {
          ...connection,
          async close() {
            closed += 1
            await connection.close()
          },
        }
      },
    }
    const host = createRuntimeHost()
    host.registerDriver(driver)
    await Promise.allSettled([host.connect({ installation, cwd: '/tmp' }), host.connect({ installation, cwd: '/tmp' })])
    await host.close()
    expect(closed).toBe(started)
  })

  test('concurrent opens of one product session id open one engine session', async () => {
    const base = createFakeDshShapedDriver()
    let opened = 0
    const driver: RuntimeDriver = {
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            opened += 1
            await new Promise(resolve => setTimeout(resolve, 10))
            return connection.openSession(request)
          },
        }
      },
    }
    const host = createRuntimeHost()
    host.registerDriver(driver)
    await host.connect({ installation, cwd: '/tmp' })
    const results = await Promise.allSettled([
      host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' }),
      host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' }),
    ])
    expect(opened).toBe(1)
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejected = results.find(result => result.status === 'rejected')
    if (!rejected) throw new Error('Expected one of the concurrent opens to be rejected')
    expect(rejected.reason).toBeInstanceOf(RuntimeSessionAlreadyOpenError)
    await host.close()
  })

  test('close waits for an in-flight connect and closes its eventual connection', async () => {
    const base = createFakeDshShapedDriver()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    let closed = 0
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        await gate
        const connection = await base.start(input)
        return {
          ...connection,
          async close() {
            closed += 1
            await connection.close()
          },
        }
      },
    })
    const connecting = host.connect({ installation, cwd: '/tmp' })
    const closing = host.close()
    release()
    await Promise.all([connecting, closing])
    expect(closed).toBe(1)
    await expect(host.openSession({ installationId: 'inst-1', sessionId: 'late', cwd: '/tmp' }))
      .rejects.toBeInstanceOf(RuntimeHostClosedError)
  })

  test('host close releases open sessions before closing their connection', async () => {
    const base = createFakeDshShapedDriver()
    const closed: string[] = []
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            return {
              ...session,
              async close() { closed.push('session'); await session.close() },
            }
          },
          async close() { closed.push('connection'); await connection.close() },
        }
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    await host.close()
    expect(closed).toEqual(['session', 'connection'])
  })

  test('replacing a connection releases its sessions before starting the replacement', async () => {
    const base = createFakeDshShapedDriver()
    const lifecycle: string[] = []
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        lifecycle.push('start')
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            return { ...session, async close() { lifecycle.push('session-close'); await session.close() } }
          },
        }
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    await host.connect({ installation, cwd: '/tmp/other', replace: true })
    expect(lifecycle).toEqual(['start', 'session-close', 'start'])
    await host.close()
  })

  test('host routes engine turns and disposes their listener with the session', async () => {
    const base = createFakeDshShapedDriver()
    let emitEngineTurn: ((events: AsyncIterable<RuntimeEvent>) => void | Promise<void>) | undefined
    let listenerDisposals = 0
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            return {
              ...session,
              onEngineTurn(listener) {
                emitEngineTurn = listener
                return () => { listenerDisposals += 1 }
              },
            }
          },
        }
      },
    })
    const { runId } = await host.connect({ installation, cwd: '/tmp' })
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    const received: RuntimeEvent[] = []
    host.onEngineTurn('session-1', async events => {
      for await (const event of events) received.push(event)
    })
    const event: RuntimeEvent = {
      kind: 'assistant.delta', text: 'scheduled', eventId: 'event-1', sessionId: 'session-1',
      runId, seq: 1, at: 1, source: 'engine',
    }
    await emitEngineTurn?.((async function* () {
      yield { ...event, runId: 'other' }
      yield { ...event, sessionId: 'other' }
      yield event
    })())
    expect(received).toEqual([event])
    await host.closeSession('session-1')
    expect(listenerDisposals).toBe(1)
    await emitEngineTurn?.((async function* () { yield event })())
    expect(received).toEqual([event])
    await host.close()
  })

  test('a suspended turn cannot finish in a reopened product session', async () => {
    const { host } = await hostWithSession()
    const old = host.send('session-1', { text: 'hello' })[Symbol.asyncIterator]()
    expect((await old.next()).value).toMatchObject({ state: 'running' })
    await host.closeSession('session-1')
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    expect((await old.next()).done).toBe(true)
    const next = host.send('session-1', { text: 'hello' })[Symbol.asyncIterator]()
    await next.next()
    await next.return?.()
    expect(await collect(host.send('session-1', { text: 'hello' }))).toHaveLength(5)
    const closing = host.close()
    expect(() => host.send('session-1', { text: 'late' })).toThrow(RuntimeHostClosedError)
    await closing
  })

  test('an open finishing after connection replacement is closed and never registered', async () => {
    const base = createFakeDshShapedDriver()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    let staleClosed = 0
    let starts = 0
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        const connection = await base.start(input)
        if (++starts !== 1) return connection
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            await gate
            return {
              ...session,
              async close() {
                staleClosed += 1
                await session.close()
              },
            }
          },
        }
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    const opening = host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    const outcome = Promise.allSettled([opening])
    await host.connect({ installation, cwd: '/tmp', replace: true })
    release()
    const [result] = await outcome
    expect(result?.status).toBe('rejected')
    expect(staleClosed).toBe(1)
    expect(() => host.getSession('session-1')).toThrow(UnknownRuntimeSessionError)
    await host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    await host.close()
  })

  test('close waits for an in-flight session open and closes its eventual session', async () => {
    const base = createFakeDshShapedDriver()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    let sessionClosed = 0
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            await gate
            return {
              ...session,
              async close() {
                sessionClosed += 1
                await session.close()
              },
            }
          },
        }
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    const opening = host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' })
    let closeFinished = false
    const closing = host.close().then(() => { closeFinished = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(closeFinished).toBe(false)
    release()
    const [result] = await Promise.allSettled([opening, closing])
    expect(result?.status).toBe('rejected')
    expect(sessionClosed).toBe(1)
    expect(() => host.getSession('session-1')).toThrow(UnknownRuntimeSessionError)
  })

  test('close does not wait forever for a session open the engine never answers', async () => {
    const base = createFakeDshShapedDriver()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    let connectionClosed = 0
    const host = createRuntimeHost()
    host.registerDriver({
      ...base,
      async start(input) {
        const connection = await base.start(input)
        return {
          ...connection,
          async openSession(request) {
            await gate
            return connection.openSession(request)
          },
          async close() {
            connectionClosed += 1
            release()
            await connection.close()
          },
        }
      },
    })
    await host.connect({ installation, cwd: '/tmp' })
    void host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' }).catch(() => {})
    const closing = host.close()
    await expect(closing).resolves.toBeUndefined()
    expect(connectionClosed).toBe(1)
  })

  test('reopening the same product session id is a typed error', async () => {
    const { host } = await hostWithSession()
    await expect(host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' }))
      .rejects.toBeInstanceOf(RuntimeSessionAlreadyOpenError)
    await host.close()
  })

  test('connect rejects an installation whose driver was never registered', async () => {
    const host = createRuntimeHost()
    await expect(host.connect({ installation, cwd: '/tmp' })).rejects.toBeInstanceOf(UnknownRuntimeDriverError)
  })

  test('openSession rejects an installation with no live connection', async () => {
    const host = createRuntimeHost()
    host.registerDriver(createFakeDshShapedDriver())
    await expect(
      host.openSession({ installationId: 'inst-1', sessionId: 'session-1', cwd: '/tmp' }),
    ).rejects.toBeInstanceOf(UnknownRuntimeInstallationError)
  })

  test('approvals and interrupts reach the right session', async () => {
    const { host } = await hostWithSession()
    try {
      const iterator = host.send('session-1', { text: 'ask' })[Symbol.asyncIterator]()
      const { requestId } = await readScriptedApproval(iterator)
      await host.respondApproval('session-1', requestId, 'allow')
      const resolved = await iterator.next()
      if (resolved.done) throw new Error('Turn ended before approval.resolved')
      expect(resolved.value).toMatchObject({ kind: 'approval.resolved', requestId, decision: { optionId: 'allow' } })
    } finally {
      await host.close()
    }
  })

  test.each(['pending', 'claimed', 'resolved'])('a duplicate approval ID cannot replace a %s Read or reuse its card', async state => {
    const { runtimePermissionMessage, runtimeRequestId } = await import('../../ws/handler.js')
    const cards: Extract<ServerMessage, { type: 'permission_request' }>[] = []
    const retired: string[] = []
    const published: RuntimeEvent[] = []
    const { host, session, runId } = await hostWithSession({
      onTurnEvent(event, turnId) {
        published.push(event)
        const card = runtimePermissionMessage(event, turnId)
        if (card?.type === 'permission_request') cards.push(card)
      },
      onApprovalRetired(_sessionId, turnId, id) { retired.push(runtimeRequestId(turnId, id)) },
    })
    const stamp = createEventStamper({ sessionId: 'session-1', runId })
    const decisions: string[] = []
    let waitingFor = ''
    let returned = false
    const request = (dir: string) => {
      waitingFor = `/${dir}/same.txt`
      return stamp({
        kind: 'approval.requested',
        request: {
          kind: 'tool', requestId: '42', toolUseId: dir, title: 'Read same.txt', details: null, native: null,
          tool: { name: 'Read', input: { file_path: waitingFor } },
          options: [
            { id: 'allow', label: 'Allow', effect: 'allow-once' },
            { id: 'deny', label: 'Deny', effect: 'deny' },
          ],
        },
      })
    }
    session.send = async function* () {
      try {
        yield stamp({ kind: 'session.state', state: 'running' })
        yield request('first')
        if (state === 'resolved') yield stamp({
          kind: 'approval.resolved', requestId: '42',
          decision: { requestId: '42', optionId: 'deny', decidedBy: 'user', at: 1 },
        })
        yield request('second')
        throw new Error('The driver is waiting for a decision')
      } finally {
        returned = true
      }
    }
    session.respondApproval = async (id, option) => {
      decisions.push(`${id} ${option} ${waitingFor}`)
      if (state === 'claimed') throw new Error('Delivery unknown')
      waitingFor = ''
    }
    const close = session.close.bind(session)
    session.close = async () => {
      waitingFor = ''
      await close()
    }
    try {
      const client = await approvalClient(host)
      const iterator = host.send('session-1', { text: 'read' })[Symbol.asyncIterator]()
      await readScriptedApproval(iterator)
      const [card] = cards
      if (!card) throw new Error('Missing first approval card')
      expect(card).toMatchObject({ toolUseId: 'first', input: { file_path: '/first/same.txt' } })
      if (state === 'claimed') {
        await expect(host.respondApproval('session-1', '42', 'deny')).rejects.toThrow('Delivery unknown')
        expect(host.pendingApprovals('session-1')).toEqual([])
        await expect(host.respondApproval('session-1', '42', 'allow')).rejects.toThrow('expired')
      }
      if (state === 'resolved') {
        await host.respondApproval('session-1', '42', 'deny')
        const resolved = await iterator.next()
        if (resolved.done) throw new Error('Turn ended before approval.resolved')
        expect(resolved.value).toMatchObject({ kind: 'approval.resolved', requestId: '42' })
      }
      await expect(iterator.next()).rejects.toThrow('Duplicate runtime approval')
      client.allow(card.requestId)
      expect(client.replies).toMatchObject([{ code: 'RUNTIME_APPROVAL_SYNC_REQUIRED', requestId: card.requestId }])
      expect(decisions).toEqual(state === 'pending' ? [] : ['42 deny /first/same.txt'])
      expect(cards).toHaveLength(1)
      expect(retired).toEqual(state === 'resolved' ? [] : [card.requestId])
      expect(host.pendingApprovals('session-1')).toEqual([])
      expect(host.hasSession('session-1')).toBe(false)
      expect(waitingFor).toBe('')
      expect(returned).toBe(true)
      expect((await iterator.next()).done).toBe(true)
      expect(published.filter(event => event.kind === 'turn.completed')).toMatchObject([{ reason: 'error' }])
      expect(published.map(event => event.seq)).toEqual(published.map((_, index) => index + 1))
    } finally {
      await host.close()
    }
  })

  test('a later turn may reuse the approval ID but only its own card can answer', async () => {
    const { runtimePermissionMessage } = await import('../../ws/handler.js')
    const { host } = await hostWithSession()
    try {
      const client = await approvalClient(host)
      let previous: { requestId: string, cardId: string } | undefined
      for (let turn = 0; turn < 2; turn++) {
        const iterator = host.send('session-1', { text: 'ask' })[Symbol.asyncIterator]()
        const { requestId } = await readScriptedApproval(iterator)
        const [pending] = host.pendingApprovals('session-1')
        if (!pending) throw new Error('Expected a pending approval')
        const card = runtimePermissionMessage(pending.event, pending.turnId)
        if (card?.type !== 'permission_request') throw new Error('Missing approval card')
        if (previous) {
          expect(requestId).toBe(previous.requestId)
          expect(card.requestId).not.toBe(previous.cardId)
          client.allow(previous.cardId)
          expect(client.replies).toMatchObject([{ code: 'RUNTIME_APPROVAL_SYNC_REQUIRED', requestId: previous.cardId }])
          expect(host.pendingApprovals('session-1')).toEqual([pending])
        }
        client.allow(card.requestId)
        expect(await drainRuntimeEvents(iterator)).toMatchObject([
          { kind: 'approval.resolved', requestId, decision: { optionId: 'allow' } },
          { kind: 'turn.completed', reason: 'end_turn' },
          { kind: 'session.state', state: 'idle' },
        ])
        previous = { requestId, cardId: card.requestId }
      }
    } finally {
      await host.close()
    }
  })

  test('interrupt reaches the running turn', async () => {
    const { host } = await hostWithSession()
    const iterator = host.send('session-1', { text: 'slow' })[Symbol.asyncIterator]()
    await iterator.next()
    expect(await host.interrupt('session-1')).toMatchObject({ status: 'cancelled' })
    await host.close()
  })

  test('requireCapability passes native paths and rejects unsupported ones', async () => {
    const { host } = await hostWithSession()
    expect(() => host.requireCapability('session-1', 'prompt.text')).not.toThrow()
    expect(() => host.requireCapability('session-1', 'prompt.image')).toThrow(UnsupportedRuntimeCapabilityError)
    expect(host.capabilitiesOf('session-1').prompt.image.state).toBe('unsupported')
    await host.close()
  })

  test('a connection exit is forwarded once and forgets its sessions', async () => {
    const { host } = await hostWithSession()
    const exits: Array<{ installationId: string, exit: RuntimeExit }> = []
    host.onConnectionExit((event) => exits.push(event))
    await host.close()
    expect(exits).toEqual([{ installationId: 'inst-1', exit: { code: 0, signal: null } }])
    expect(() => host.getSession('session-1')).toThrow(UnknownRuntimeSessionError)
  })

  test('close is idempotent', async () => {
    const { host } = await hostWithSession()
    await host.close()
    await host.close()
    expect(() => host.getSession('session-1')).toThrow(UnknownRuntimeSessionError)
  })
})
