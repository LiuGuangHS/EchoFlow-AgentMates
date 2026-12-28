import { describe, expect, test } from 'bun:test'
import { createDshHostDriver, type HostClientLike, type HostRemoteResult, type HostSessionBinding } from '../dshHostDriver.js'
import type { RuntimeEvent } from '../contract.js'
import { projectHostRecord, type HostRecord } from '../hostProjection.js'

function createHost(options: {
  beginSubmissionError?: Error
  promptGate?: { promise: Promise<HostRemoteResult<{ accepted: true }>>; resolve: (result: HostRemoteResult<{ accepted: true }>) => void }
} = {}) {
  const records = new Map<string, HostRecord[]>()
  const listeners = new Map<string, Set<() => void>>()
  const calls: string[] = []
  let nextId = 0
  let beginAttempts = 0
  const client: HostClientLike = {
    sessions: {
      list: { getSnapshot: () => ({ items: [...records.keys()].map(sessionId => ({ sessionId })) }) },
      async create() {
        const id = `host-${++nextId}`
        records.set(id, [])
        listeners.set(id, new Set())
        return id
      },
      retain(sessionId) {
        if (!records.has(sessionId)) throw Object.assign(new Error('missing session'), { openError: 'session/not-found' })
        const source = {
          getSnapshot: () => ({ entries: records.get(sessionId)!.map(event => ({ type: 'event', event })) }),
          subscribe(listener: () => void) {
            listeners.get(sessionId)!.add(listener)
            return () => listeners.get(sessionId)!.delete(listener)
          },
        }
        const session = {
          sessionId,
          beginSubmission: () => {
            beginAttempts += 1
            if (options.beginSubmissionError && beginAttempts === 1) throw options.beginSubmissionError
            return { requestId: `request-${sessionId}`, abandon() {} }
          },
          async prompt() {
            calls.push('prompt')
            push(sessionId, { seq: 1, type: 'assistant/message', time: 1, data: { text: 'hello' } })
            if (options.promptGate) return options.promptGate.promise
            push(sessionId, { seq: 2, type: 'turn/end', time: 2, data: { reason: 'end_turn' } })
            return { value: { accepted: true as const } }
          },
          async updateQueue(itemId: string, action: unknown) {
            calls.push(`queue:${itemId}:${JSON.stringify(action)}`)
            return { value: { accepted: true as const } }
          },
          async cancel() {
            calls.push('cancel')
            return { value: { accepted: true as const } }
          },
        }
        const binding = { session, eventSource: source }
        return {
          sessionId,
          binding,
          ready: Promise.resolve(binding),
          release() {
            records.delete(sessionId)
            listeners.delete(sessionId)
          },
        }
      },
    },
    close: async () => {},
  }
  function push(sessionId: string, event: HostRecord) {
    records.get(sessionId)!.push(event)
    for (const listener of listeners.get(sessionId) ?? []) listener()
  }
  return { client, calls, push }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(value => { resolve = value })
  return { promise, resolve }
}

describe('Host record projection', () => {
  test('unwraps durable assistant content and turn reason kind', () => {
    expect(projectHostRecord({ seq: 1, type: 'assistant/message', data: { message: { content: 'hello' } } })).toEqual([
      { kind: 'assistant.message', text: 'hello', native: expect.anything() },
    ])
    expect(projectHostRecord({ seq: 2, type: 'turn/end', data: { reason: { kind: 'end_turn' } } })).toEqual([
      { kind: 'turn.completed', reason: 'end_turn', native: expect.anything() },
    ])
  })
})

describe('dsh Host runtime driver', () => {
  test('creates a session, projects assistant text, and completes the turn', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'product-1', cwd: '/tmp' })
    const events = []
    for await (const event of session.send({ text: 'hello' })) events.push(event)
    expect(events.some(event => event.kind === 'assistant.delta' && event.text === 'hello')).toBe(true)
    expect(events.findLast(event => event.kind === 'turn.completed')).toMatchObject({ kind: 'turn.completed', reason: 'end_turn' })
  })

  test('shares concurrent opens and exposes queue mutation', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const [first, second] = await Promise.all([
      connection.openSession({ sessionId: 'same', cwd: '/tmp' }),
      connection.openSession({ sessionId: 'same', cwd: '/tmp' }),
    ])
    expect(first.nativeSessionId).toBe(second.nativeSessionId)
    const inFlight = first.send({ text: 'hello', messageUuid: 'message' })[Symbol.asyncIterator]()
    await inFlight.next()
    for (const messageUuid of ['message', 'different']) {
      const other = second.send({ text: 'hello', messageUuid })[Symbol.asyncIterator]()
      await expect(other.next()).rejects.toMatchObject({ name: 'RuntimeBusyError' })
    }
    expect((await second.interrupt()).status).toBe('not-running')
    await inFlight.return?.()
    await first.updateQueue('item-1', { kind: 'edit', text: 'changed' })
    expect(host.calls[0]).toContain('queue:item-1')
  })

  test('concurrent views keep their shared reference until the last close', async () => {
    const host = createHost()
    const connection = await createDshHostDriver({ connectHost: async () => host.client })
      .start({ installation: {} as never, runId: 'views', cwd: '/tmp' })
    try {
      const input = { sessionId: 'product', cwd: '/tmp' }
      const [first, second] = await Promise.all([connection.openSession(input), connection.openSession(input)])
      await first.close()
      expect(host.client.sessions.list.getSnapshot().items).toHaveLength(1)
      await expect(first.updateQueue('item', { kind: 'remove' })).rejects.toThrow('closed')
      expect(() => first.onEngineTurn(() => {})).toThrow('closed')
      const events = await Array.fromAsync(second.send({ text: 'from surviving view' }))
      expect(events).toContainEqual(expect.objectContaining({ kind: 'turn.completed', reason: 'end_turn' }))
      await second.close()
      expect(host.client.sessions.list.getSnapshot().items).toHaveLength(0)
    } finally {
      await connection.close()
    }
  })

  test('an opening view cannot inherit a different workspace or native identity', async () => {
    const host = createHost()
    const connection = await createDshHostDriver({ connectHost: async () => host.client })
      .start({ installation: {} as never, runId: 'mismatch', cwd: '/tmp' })
    try {
      const input = { sessionId: 'product', cwd: '/tmp' }
      const opening = connection.openSession(input)
      const otherDir = connection.openSession({ ...input, cwd: '/elsewhere' })
      const resume = connection.resumeSession({ ...input, nativeSessionId: 'other' })
      const [owner, wrongDir, wrongResume] = await Promise.allSettled([opening, otherDir, resume])
      expect(owner.status).toBe('fulfilled')
      expect(wrongDir.status).toBe('rejected')
      expect(wrongResume.status).toBe('rejected')
      expect(host.client.sessions.list.getSnapshot().items).toHaveLength(1)
    } finally {
      await connection.close()
    }
  })

  test('a connection closed during creation never retains the late native session', async () => {
    const host = createHost()
    const created = deferred<string>()
    host.client.sessions.create = () => created.promise
    let attempts = 0
    const retain = host.client.sessions.retain
    host.client.sessions.retain = (...args) => {
      attempts++
      return retain(...args)
    }
    const connection = await createDshHostDriver({ connectHost: async () => host.client })
      .start({ installation: {} as never, runId: 'late-create', cwd: '/tmp' })
    const opening = connection.openSession({ sessionId: 'product', cwd: '/tmp' })
    await connection.close()
    created.resolve('late')
    await expect(opening).rejects.toThrow('closed')
    expect(attempts).toBe(0)
  })

  test('closing during the initial snapshot releases exactly once and rejects both waiters', async () => {
    const host = createHost()
    const retained = deferred<void>()
    const ready = deferred<HostSessionBinding>()
    const retain = host.client.sessions.retain
    let releases = 0
    host.client.sessions.retain = (...args) => {
      const ref = retain(...args)
      retained.resolve()
      return {
        ...ref,
        ready: ready.promise,
        release() {
          releases++
          ref.release()
          ready.resolve(ref.binding)
        },
      }
    }
    const connection = await createDshHostDriver({ connectHost: async () => host.client })
      .start({ installation: {} as never, runId: 'late-snapshot', cwd: '/tmp' })
    const input = { sessionId: 'product', cwd: '/tmp' }
    const outcomes = Promise.allSettled([connection.openSession(input), connection.openSession(input)])
    await retained.promise
    await connection.close()
    expect(releases).toBe(1)
    expect((await outcomes).map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(host.client.sessions.list.getSnapshot().items).toEqual([])
  })

  test('resume retains the native session while events keep the product session id', async () => {
    const host = createHost()
    const nativeSessionId = await host.client.sessions.create({ cwd: '/tmp' })
    const connection = await createDshHostDriver({ connectHost: async () => host.client }).start({ installation: {} as never, runId: 'resume-run', cwd: '/tmp' })
    try {
      const session = await connection.resumeSession({ sessionId: 'product-resumed', nativeSessionId, cwd: '/tmp' })
      expect(session.nativeSessionId).toBe(nativeSessionId)
      const events: RuntimeEvent[] = []
      for await (const event of session.send({ text: 'hello' })) events.push(event)
      expect(events.some(event => event.kind === 'assistant.delta')).toBe(true)
      expect(events.every(event => event.sessionId === 'product-resumed' && event.runId === 'resume-run')).toBe(true)
      expect(host.client.sessions.list.getSnapshot().items).toHaveLength(1)
    } finally {
      await connection.close()
    }
  })

  test('advertises list and resume as Host capabilities while leaving fork unsupported', async () => {
    const host = createHost()
    const connection = await createDshHostDriver({ connectHost: async () => host.client }).start({ installation: {} as never, runId: 'capabilities-run', cwd: '/tmp' })
    expect(connection.capabilities.session.list).toMatchObject({ state: 'native', source: 'extension' })
    expect(connection.capabilities.session.resume).toMatchObject({ state: 'native', source: 'extension' })
    expect(connection.capabilities.session.fork.state).toBe('unsupported')
    await connection.close()
  })

  test('a missing resumed session rejects with an open error', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    await expect(connection.resumeSession({ sessionId: 'missing', nativeSessionId: '', cwd: '/tmp' })).rejects.toThrow('native session ID')
    expect(host.client.sessions.list.getSnapshot().items).toHaveLength(0)
    await expect(connection.resumeSession({ sessionId: 'missing', nativeSessionId: 'missing', cwd: '/tmp' })).rejects.toMatchObject({ openError: 'session/not-found' })
  })

  test('rejects unsupported options before creating or resuming a Host session and reports unavailable approvals', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'options', cwd: '/tmp' })
    const input = { sessionId: 'product', cwd: '/tmp' }
    try {
      await expect(connection.openSession({ ...input, textOnly: true })).rejects.toThrow('prompt.textOnly')
      await expect(connection.openSession({ ...input, systemPromptAppend: 'Only summarize' })).rejects.toThrow('prompt.context')
      await expect(connection.openSession({ ...input, permissionMode: 'plan' })).rejects.toThrow('config.permissionMode')
      await expect(connection.openSession({ ...input, model: { provider: 'fixture', model: 'test' } })).rejects.toThrow('config.model')
      await expect(connection.openSession({ ...input, reasoningEffort: 'high' })).rejects.toThrow('config.reasoningEffort')
      await expect(connection.openSession({ ...input, mcpServers: [{ kind: 'stdio', name: 'test', command: 'fixture' }] })).rejects.toThrow('extensions.mcpStdio')
      await expect(connection.openSession({ ...input, mcpServers: [{ kind: 'http', name: 'test', url: 'http://localhost' }] })).rejects.toThrow('extensions.mcpHttp')
      expect(host.client.sessions.list.getSnapshot().items).toEqual([])
      const session = await connection.openSession({ ...input, mcpServers: [] })
      const resume = { ...input, sessionId: 'helper', nativeSessionId: session.nativeSessionId }
      await expect(connection.resumeSession({ ...resume, textOnly: true })).rejects.toThrow('prompt.textOnly')
      await expect(connection.resumeSession({ ...resume, model: { provider: 'p', model: 'm' } })).rejects.toThrow('config.model')
      await expect(connection.resumeSession({ ...resume, permissionMode: 'plan' })).rejects.toThrow('config.permissionMode')
      expect(session.capabilities.approval.tool.state).toBe('unsupported')
      await expect(session.respondApproval('req', 'allow')).rejects.toThrow('approval.tool')
    } finally {
      await connection.close()
    }
  })

  test('streams records before prompt resolves', async () => {
    const gate = deferred<HostRemoteResult<{ accepted: true }>>()
    const host = createHost({ promptGate: gate })
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const iterator = session.send({ text: 'hello' })[Symbol.asyncIterator]()
    expect(await iterator.next()).toMatchObject({ value: { kind: 'session.state', state: 'running' }, done: false })
    const streamed = await Promise.race([
      iterator.next(),
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 20)),
    ])
    expect(streamed).not.toBe('timeout')
    expect(streamed).toMatchObject({ value: { kind: 'assistant.delta', text: 'hello' }, done: false })
    gate.resolve({ value: { accepted: true } })
  })

  test('beginSubmission failure does not poison the next send', async () => {
    const host = createHost({ beginSubmissionError: new Error('reject') })
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const first: RuntimeEvent[] = []
    for await (const event of session.send({ text: 'hello' })) first.push(event)
    expect(first.some(event => event.kind === 'turn.completed' && event.reason === 'error')).toBe(true)
    const retry: RuntimeEvent[] = []
    for await (const event of session.send({ text: 'retry' })) retry.push(event)
    expect(retry.some(event => event.kind === 'turn.completed' && event.reason === 'end_turn')).toBe(true)
  })

  test.each(['interrupt', 'close'] as const)('%s after running prevents a late prompt', async operation => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'before-prompt', cwd: '/tmp' })
    try {
      const session = await connection.openSession({ sessionId: 'product', cwd: '/tmp' })
      const turn = session.send({ text: 'stop' })[Symbol.asyncIterator]()
      expect((await turn.next()).value).toMatchObject({ kind: 'session.state', state: 'running' })
      await session[operation]()
      expect((await turn.next()).value).toMatchObject({
        kind: 'turn.completed', reason: operation === 'interrupt' ? 'cancelled' : 'error',
      })
      expect(host.calls).not.toContain('prompt')
      expect(host.calls).not.toContain('cancel')
      await turn.return?.()
      if (operation === 'close') {
        const late = session.send({ text: 'late' })[Symbol.asyncIterator]()
        await expect(late.next()).rejects.toThrow('closed')
      }
    } finally {
      await connection.close()
    }
  })

  test('interrupt completes a pending turn as cancelled', async () => {
    const gate = deferred<HostRemoteResult<{ accepted: true }>>()
    const host = createHost({ promptGate: gate })
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const collecting = (async () => {
      const events = []
      for await (const event of session.send({ text: 'hello' })) events.push(event)
      return events
    })()
    await new Promise(resolve => setTimeout(resolve, 0))
    await session.interrupt()
    gate.resolve({ value: { accepted: true } })
    await expect(collecting).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'turn.completed', reason: 'cancelled' })]))
  })

  test('close completes a pending turn with an error', async () => {
    const gate = deferred<HostRemoteResult<{ accepted: true }>>()
    const host = createHost({ promptGate: gate })
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const collecting = (async () => {
      const events = []
      for await (const event of session.send({ text: 'hello' })) events.push(event)
      return events
    })()
    await new Promise(resolve => setTimeout(resolve, 0))
    await session.close()
    gate.resolve({ value: { accepted: true } })
    await expect(collecting).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'turn.completed', reason: 'error' })]))
  })

  test('delivers engine turns to the registered listener', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const received: RuntimeEvent[] = []
    const stop = session.onEngineTurn(async events => {
      for await (const event of events) received.push(event)
    })
    host.push('host-1', { seq: 1, type: 'assistant/message', time: 1, data: { text: 'background' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    stop()
    expect(received.some(event => event.kind === 'assistant.delta' && event.text === 'background')).toBe(true)
  })

  test('starts an engine listener after the existing Host history', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    host.push('host-1', { seq: 1, type: 'assistant/message', time: 1, data: { text: 'old' } })
    const received: RuntimeEvent[] = []
    const stop = session.onEngineTurn(async events => {
      for await (const event of events) received.push(event)
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(received).toHaveLength(0)
    host.push('host-1', { seq: 2, type: 'assistant/message', time: 2, data: { text: 'new' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    stop()
    expect(received.map(event => event.kind === 'assistant.delta' ? event.text : event.kind))
      .toContain('new')
    expect(received.map(event => event.kind === 'assistant.delta' ? event.text : event.kind))
      .not.toContain('old')
  })

  test('one subscription follows multiple Host turns across and within snapshots', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const turns: string[][] = []
    const stop = session.onEngineTurn(async events => {
      const kinds: string[] = []
      for await (const event of events) kinds.push(event.kind)
      turns.push(kinds)
    })
    host.push('host-1', { seq: 1, type: 'turn/start' })
    await Bun.sleep(0)
    host.push('host-1', { seq: 2, type: 'assistant/message', data: { text: 'note' } })
    host.push('host-1', { seq: 3, type: 'turn/end' })
    host.push('host-1', { seq: 4, type: 'turn/start' })
    host.push('host-1', { seq: 5, type: 'turn/end' })
    await Bun.sleep(0)
    stop()
    await connection.close()
    expect(turns).toEqual([['turn.started', 'assistant.delta', 'turn.completed'], ['turn.started', 'turn.completed']])
  })

  test('background listeners do not consume foreground turn events', async () => {
    const gate = deferred<HostRemoteResult<{ accepted: true }>>()
    const host = createHost({ promptGate: gate })
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const background: RuntimeEvent[] = []
    const stop = session.onEngineTurn(async events => {
      for await (const event of events) background.push(event)
    })
    const iterator = session.send({ text: 'hello' })[Symbol.asyncIterator]()
    await iterator.next()
    const foreground = await iterator.next()
    gate.resolve({ value: { accepted: true } })
    await new Promise(resolve => setTimeout(resolve, 0))
    stop()
    expect(foreground.value).toMatchObject({ kind: 'assistant.delta', text: 'hello' })
    expect(background.some(event => event.kind === 'assistant.delta' && event.text === 'hello')).toBe(true)
  })

  test('stopping an engine listener prevents later delivery', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const received: RuntimeEvent[] = []
    const stop = session.onEngineTurn(async events => {
      for await (const event of events) received.push(event)
    })
    stop()
    host.push('host-1', { seq: 1, type: 'assistant/message', time: 1, data: { text: 'late' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(received).toHaveLength(0)
  })

  test('deduplicates repeated Host records for each consumer', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const iterator = session.send({ text: 'hello' })[Symbol.asyncIterator]()
    await iterator.next()
    host.push('host-1', { seq: 1, type: 'assistant/message', eventId: 'event-1', time: 1, data: { text: 'once' } })
    host.push('host-1', { seq: 1, type: 'assistant/message', eventId: 'event-1', time: 1, data: { text: 'once' } })
    const first = await iterator.next()
    await iterator.return?.()
    expect(first.value).toMatchObject({ kind: 'assistant.delta', text: 'once' })
    expect((await iterator.next()).done).toBe(true)
  })

  test('closing a view after turn/end cannot replace or duplicate its terminal event', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'terminal', cwd: '/tmp' })
    try {
      const view = await connection.openSession({ sessionId: 'product', cwd: '/tmp' })
      const events: RuntimeEvent[] = []
      for await (const event of view.send({ text: 'hello' })) {
        events.push(event)
        if (event.kind === 'turn.completed') await view.close()
      }
      expect(events.filter(event => event.kind === 'turn.completed')).toEqual([
        expect.objectContaining({ reason: 'end_turn' }),
      ])
      expect(events.at(-1)).toMatchObject({ kind: 'session.state', state: 'idle' })
    } finally {
      await connection.close()
    }
  })

  test('early iterator return releases the active turn', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    const iterator = session.send({ text: 'hello' })[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.return?.()
    const retry = session.send({ text: 'retry' })[Symbol.asyncIterator]()
    await expect(retry.next()).resolves.toMatchObject({ value: { kind: 'session.state', state: 'running' }, done: false })
    await retry.return?.()
    await connection.close()
  })

  test('close releases a reference idempotently', async () => {
    const host = createHost()
    const driver = createDshHostDriver({ connectHost: async () => host.client })
    const connection = await driver.start({ installation: {} as never, runId: 'run-1', cwd: '/tmp' })
    const session = await connection.openSession({ sessionId: 'same', cwd: '/tmp' })
    await session.close()
    await session.close()
    expect(host.client.sessions.list.getSnapshot().items).toHaveLength(0)
  })
})
