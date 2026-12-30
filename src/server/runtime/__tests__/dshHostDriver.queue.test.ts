import { afterEach, expect, mock, test } from 'bun:test'
import { join } from 'node:path'
import { createHostSessions } from '../../../../harness/src/hostSessions.js'
import { startContractDriver } from '../__fixtures__/contractSuite.js'
import { createDshHostDriver, type HostSessionLike } from '../dshHostDriver.js'

const accepted = { ok: true, value: { accepted: true } } as const
const content = [{ type: 'text', text: 'same' }]
const clients: ReturnType<typeof createHostSessions>[] = []

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose()
})

function createSessions(methods: {
  prompt?: (request: { requestId: string }) => unknown
  updateQueue?: (request: { action: unknown }) => unknown
}) {
  const client = createHostSessions({
    session: {
      async *follow() { yield { type: 'snapshot', records: [] } },
      ...methods,
    },
  })
  clients.push(client)
  return async (id = 'session'): Promise<HostSessionLike> => {
    const ref = client.retain(id)
    await ref.ready
    return ref.binding.session
  }
}

test('queue edits use locked Host text blocks without flattening native edits or retrying invalid input', async () => {
  const harness = join(import.meta.dir, '../../../../harness')
  const remote = await import(Bun.resolveSync('@deepseek-ai/dsh-api-session-controller/remote', harness))
  const schema = remote.default.methods['session/updateQueue'].input().create()
  const updateQueue = mock(async (request: { action: unknown }) => {
    if (!schema.safeParse({ request }).success) return { ok: false, error: 'invalid' }
    return accepted
  })
  const retain = createSessions({ updateQueue })
  const session = await retain()
  const legacy = Object.freeze({ kind: 'edit', text: '  changed\n' })
  const native = { kind: 'edit', content: [...content, ...content] }
  for (const action of [legacy, native, { kind: 'steer' }, { kind: 'remove' }]) {
    expect(await session.updateQueue('item', action)).toEqual(accepted)
  }
  const invalid = { kind: 'edit', content: null, text: 'do not resend' }
  expect(await session.updateQueue('item', invalid)).toMatchObject({ error: 'invalid' })
  expect(updateQueue.mock.calls.map(([request]) => request.action)).toEqual([
    { kind: 'edit', content: [{ type: 'text', text: legacy.text }] },
    native,
    { kind: 'steer' },
    { kind: 'remove' },
    invalid,
  ])
})

test('only matching pending prompts share admission across references to the same native session', async () => {
  const gate = Promise.withResolvers<typeof accepted>()
  const prompt = mock(() => gate.promise)
  const retain = createSessions({ prompt })
  const [owner, peer, other] = await Promise.all([retain(), retain(), retain('other')])
  const first = owner.prompt(content, 'queue', undefined, 'id')
  const duplicate = peer.prompt(structuredClone(content), 'queue', undefined, 'id')
  const conflict = peer.prompt(content, 'steer', undefined, 'id')
  const others = [
    other.prompt(content, 'queue', undefined, 'id'),
    owner.prompt(content, 'queue', undefined, 'different'),
    owner.prompt(content, 'queue'),
    owner.prompt(content, 'queue'),
  ]
  gate.resolve(accepted)
  for (const result of await Promise.all([first, duplicate, ...others])) expect(result).toEqual(accepted)
  expect(await conflict).toMatchObject({ ok: false })
  expect(prompt).toHaveBeenCalledTimes(5)
})

test('cancelling a duplicate stops only its own wait and a pre-aborted call sends nothing', async () => {
  const gate = Promise.withResolvers<typeof accepted>()
  const prompt = mock(() => gate.promise)
  const retain = createSessions({ prompt })
  const session = await retain()
  const owner = new AbortController()
  const follower = new AbortController()
  const first = session.prompt(content, 'queue', owner.signal, 'id')
  const duplicate = session.prompt(content, 'queue', follower.signal, 'id')
  follower.abort()
  gate.resolve(accepted)
  expect(await duplicate).toMatchObject({ error: { code: 'gateway/cancelled' } })
  expect(await first).toEqual(accepted)
  expect(owner.signal.aborted).toBe(false)
  expect(await session.prompt(content, 'queue', follower.signal, 'new')).toMatchObject({ error: { code: 'gateway/cancelled' } })
  expect(prompt).toHaveBeenCalledTimes(1)
})

test.each(['gateway/internal', 'gateway/cancelled', 'session/agent-busy'])(
  'a refusal releases the ID, but %s may follow admission and must not replay it',
  async code => {
    const invalid = { ok: false, error: { code: 'gateway/bad-request' } }
    const unknown = { ok: false, error: { code } }
    const results = [invalid, unknown]
    const prompt = mock(async () => results.shift() ?? accepted)
    const retain = createSessions({ prompt })
    const send = async () => (await retain()).prompt(content, 'queue', undefined, 'id')
    expect(await send()).toEqual(invalid)
    expect(await send()).toEqual(unknown)
    expect(await send()).toEqual(unknown)
    expect(prompt).toHaveBeenCalledTimes(2)
  },
)

test('a synchronous transport throw is shared with reentrant and later callers', async () => {
  const failure = new Error('delivery unknown')
  let nested: ReturnType<HostSessionLike['prompt']> | undefined
  let reentered = false
  const prompt = mock(() => {
    if (!reentered) {
      reentered = true
      nested = session.prompt(content, 'queue', undefined, 'id')
    }
    throw failure
  })
  const retain = createSessions({ prompt })
  const session = await retain()
  const send = async () => session.prompt(content, 'queue', undefined, 'id')
  const first = send()
  const results = await Promise.allSettled([first, nested])
  expect(nested).toBeDefined()
  for (const result of results) expect(result).toEqual({ status: 'rejected', reason: failure })
  await expect(send()).rejects.toBe(failure)
  expect(prompt).toHaveBeenCalledTimes(1)
})

test('product IDs survive reference changes but never replace the native prompt ID', async () => {
  const prompt = mock(async (_request: { requestId: string }) => accepted)
  const retain = createSessions({ prompt })
  const [owner, peer, other] = await Promise.all([retain(), retain(), retain('elsewhere')])
  const send = (session: HostSessionLike, rpcId: string, messageId: string) =>
    session.prompt(content, 'queue', undefined, rpcId, messageId)
  expect(await send(owner, 'rpc-a', 'product-a')).toEqual(accepted)
  expect(await send(peer, 'rpc-b', 'product-a')).toMatchObject({ ok: false })
  expect(await send(other, 'rpc-c', 'product-a')).toEqual(accepted)
  expect(await send(peer, 'rpc-d', 'product-b')).toEqual(accepted)
  expect(prompt.mock.calls.map(([request]) => request.requestId)).toEqual(['rpc-a', 'rpc-c', 'rpc-d'])
  for (const [request] of prompt.mock.calls) expect(request).not.toHaveProperty('messageUuid')
})

test('only a confirmed refusal frees the product ID for a new admission', async () => {
  const invalid = { ok: false, error: { code: 'session/attachment-invalid' } }
  const lost = { ok: false, error: { code: 'gateway/internal' } }
  const results = [invalid, lost]
  const prompt = mock(async () => results.shift() ?? accepted)
  const retain = createSessions({ prompt })
  const send = async (id: string) => (await retain()).prompt(content, 'queue', undefined, id, 'message')
  expect(await send('first')).toEqual(invalid)
  expect(await send('corrected')).toEqual(lost)
  expect(await send('late')).toMatchObject({ ok: false })
  expect(prompt).toHaveBeenCalledTimes(2)
})

test('a closed follow stream settles an accepted prompt and rejects later sends', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const prompt = mock(async () => {
    started.resolve()
    return accepted
  })
  const sessions = createHostSessions({
    session: {
      async *follow() {
        yield { type: 'snapshot', records: [] }
        await started.promise
        yield { type: 'event', event: { type: 'turn/start', seq: 1 } }
        await finish.promise
      },
      prompt,
    },
  })
  const driver = createDshHostDriver({ connectHost: async () => ({ sessions, close: async () => sessions.dispose() }) })
  const connection = await startContractDriver(driver, 'follow')
  try {
    const view = await connection.resumeSession({ sessionId: 'product', nativeSessionId: 'native', cwd: '/tmp' })
    const background: string[] = []
    const reading = Promise.withResolvers<void>()
    view.onEngineTurn(async events => {
      for await (const event of events) {
        background.push(event.kind === 'turn.completed' ? event.reason : event.kind)
        reading.resolve()
      }
    })
    const events = Array.fromAsync(view.send({ text: 'hello', messageUuid: 'id' }))
    await reading.promise
    finish.resolve()
    const result = await Promise.race([events, Bun.sleep(500)])
    if (!result) throw new Error('Timed out waiting for the closed Host stream to settle the turn')
    expect(result.every(event => event.runId === 'follow' && event.sessionId === 'product')).toBe(true)
    expect(result.filter(event => event.kind === 'turn.completed')).toEqual([
      expect.objectContaining({ reason: 'error' }),
    ])
    expect(result.at(-1)).toMatchObject({ kind: 'session.state', state: 'idle' })
    expect(background).toEqual(['turn.started', 'error'])
    await expect(Array.fromAsync(view.send({ text: 'late' }))).rejects.toThrow('stream')
    expect(prompt).toHaveBeenCalledTimes(1)
  } finally {
    finish.resolve()
    await connection.close()
  }
})
