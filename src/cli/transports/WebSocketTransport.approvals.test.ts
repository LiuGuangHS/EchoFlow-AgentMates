import { expect, spyOn, test } from 'bun:test'
import { EMPTY_USAGE } from '../../services/api/emptyUsage.js'
import * as debug from '../../utils/debug.js'
import { isSessionActivityTrackingActive } from '../../utils/sessionActivity.js'
import { HybridTransport } from './HybridTransport.js'
import { WebSocketTransport } from './WebSocketTransport.js'

type SentFrame = {
  type: string
  uuid?: string
  request_id?: string
  response?: { request_id: string; response: unknown }
}

type FixtureSocket = {
  sent: SentFrame[]
  send(line: string): void
  drop(): void
}

async function withSockets<T>(
  sessionId: string,
  url: URL,
  bridge: boolean,
  run: (transport: WebSocketTransport, connect: () => Promise<FixtureSocket>) => Promise<T>,
) {
  const original = globalThis.WebSocket
  const env = {
    ECHOFLOW_DESKTOP_SERVER_URL: process.env.ECHOFLOW_DESKTOP_SERVER_URL,
    ECHOFLOW_SESSION_ID: process.env.ECHOFLOW_SESSION_ID,
  }
  const sockets: Socket[] = []
  class Socket extends EventTarget {
    sent: SentFrame[] = []
    constructor() {
      super()
      sockets.push(this)
    }
    send(line: string) {
      this.sent.push(JSON.parse(line))
    }
    drop() {
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
    }
    close() {}
  }

  const transport = new WebSocketTransport(url, {}, undefined, undefined, { isBridge: bridge })
  const connect = async () => {
    await transport.connect()
    const socket = sockets.at(-1)!
    socket.dispatchEvent(new Event('open'))
    return socket
  }
  try {
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:4987'
    process.env.ECHOFLOW_SESSION_ID = sessionId
    globalThis.WebSocket = Socket as unknown as typeof WebSocket
    return await run(transport, connect)
  } finally {
    transport.close()
    globalThis.WebSocket = original
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('closing during the connect callback leaves no activity sender behind', async () => {
  await withSockets('main', new URL('ws://127.0.0.1:4987/sdk/main'), false, async (transport, connect) => {
    transport.setOnConnect(() => transport.close())
    await connect()
    expect(transport.isConnectedStatus()).toBe(false)
    expect(isSessionActivityTrackingActive()).toBe(false)
  })
})

test('an older socket disconnect cannot remove a newer activity sender', async () => {
  const url = new URL('ws://127.0.0.1:4987/sdk/main')
  await withSockets('main', url, false, async (older, connect) => {
    await connect()
    await withSockets('main', url, false, async (newer, reconnect) => {
      await reconnect()
      older.close()
      expect(newer.isConnectedStatus()).toBe(true)
      expect(isSessionActivityTrackingActive()).toBe(true)
    })
    expect(isSessionActivityTrackingActive()).toBe(false)
  })
})

function result(uuid: string) {
  return {
    type: 'result' as const,
    subtype: 'success' as const,
    uuid,
    session_id: 'fixture',
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: 'done',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: EMPTY_USAGE,
    modelUsage: {},
    permission_denials: [],
  }
}

function streamEvent(uuid: string) {
  return {
    type: 'stream_event' as const, uuid, session_id: 'fixture', parent_tool_use_id: null,
    event: { type: 'message_stop' },
  }
}

async function captureReplay(sessionId: string, url: URL, bridge = false) {
  return withSockets(sessionId, url, bridge, async (transport, connect) => {
    const first = await connect()
    await transport.write({ type: 'control_request', request_id: 'pending',
      request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool', input: {} } })
    await transport.write({ type: 'control_response',
      response: { subtype: 'success', request_id: 'stop', response: {} } })
    await transport.write({ type: 'control_response', response: {
      subtype: 'success', request_id: 'answered',
      response: { behavior: 'allow', updatedInput: { answer: 'private' }, contentBlocks: [{ type: 'image' }] },
    } })
    await transport.write({ type: 'control_cancel_request', request_id: 'a' })
    first.drop()
    const cancel = { type: 'control_cancel_request', request_id: 'b', uuid: 'existing' } as const
    await transport.write(cancel)
    await transport.write({ type: 'control_response',
      response: { subtype: 'success', request_id: 'rejected', response: { behavior: 'deny', message: 'private' } } })
    await transport.write(result('result'))
    const second = await connect()
    second.drop()
    const third = await connect()
    return [first.sent, second.sent, third.sent]
  })
}

test.each(['main', 'side-abc'])('replays each approval terminal before the result on %s', async id => {
  const [first, replay, repeated] = await captureReplay(id, new URL('ws://127.0.0.1:4987/sdk/' + id))
  expect(first[2].response?.response).toMatchObject({ updatedInput: { answer: 'private' }, contentBlocks: [{ type: 'image' }] })
  expect(replay.map(m => m.request_id ?? m.response?.request_id ?? m.type)).toEqual([
    'answered', 'a', 'b', 'rejected', 'result',
  ])
  expect(replay[0].response?.response).toEqual({ behavior: 'allow' })
  expect(replay[3].response?.response).toEqual({ behavior: 'deny' })
  expect(replay[0].uuid).toBe(first[2].uuid)
  expect(replay[1].uuid).toBe(first[3].uuid)
  expect(replay[2].uuid).toBe('existing')
  expect(replay.every(m => typeof m.uuid === 'string')).toBe(true)
  expect(new Set(replay.map(m => m.uuid)).size).toBe(5)
  expect(repeated).toEqual(replay)
})

test.each(['ws://127.0.0.1:4987/sdk/other', 'ws://127.0.0.1:5987/sdk/main', 'wss://example.invalid/sdk/main'])(
  'preserves the original replay contract outside the assigned SDK endpoint (%s)', async address => {
    const [first, replay] = await captureReplay('main', new URL(address))
    expect(first[2].uuid).toBeUndefined()
    expect(first[3].uuid).toBeUndefined()
    expect(replay).toEqual([
      { type: 'control_cancel_request', request_id: 'b', uuid: 'existing' },
      result('result'),
    ])
  },
)

test('an independent bridge keeps its own delivery contract', async () => {
  const [first, replay] = await captureReplay('main', new URL('ws://127.0.0.1:4987/sdk/main'), true)
  expect(first[3].uuid).toBeUndefined()
  expect(replay).toEqual([
    { type: 'control_cancel_request', request_id: 'b', uuid: 'existing' },
    result('result'),
  ])
})

const assigned = new URL('ws://127.0.0.1:4987/sdk/main')

function prompt(request_id: string) {
  return {
    type: 'control_request', request_id,
    request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool', input: { file_path: 'fixture' } },
  } as const
}

test('a prompt created offline follows replay and disappears once delivered or cancelled', async () => {
  await withSockets('main', assigned, false, async (transport, connect) => {
    const first = await connect()
    first.drop()
    await transport.write(result('prior'))
    await transport.write(prompt('waiting'))
    await transport.write(prompt('cancelled'))
    await transport.write({ type: 'control_cancel_request', request_id: 'cancelled' })
    const second = await connect()
    expect(second.sent.map(frame => frame.type)).toEqual(['result', 'control_cancel_request', 'control_request'])
    expect(second.sent[2]).toMatchObject(prompt('waiting'))
    second.drop()
    expect((await connect()).sent).toEqual(second.sent.slice(0, 2))
  })
})

test('a failed prompt write uses the same UUID on reconnect', async () => {
  await withSockets('main', assigned, false, async (transport, connect) => {
    const first = await connect()
    const send = first.send.bind(first)
    first.send = line => {
      send(line)
      throw new Error('connection dropped after write')
    }
    await transport.write(prompt('waiting'))
    expect(first.sent[0]?.uuid).toBeTruthy()
    const second = await connect()
    expect(second.sent).toEqual(first.sent)
    second.drop()
    expect((await connect()).sent).toEqual([])
  })
})

test('long outputs keep only the approval receipt through replay of the matching result', async () => {
  await withSockets('main', assigned, false, async (transport, connect) => {
    const first = await connect()
    first.drop()
    await transport.write({ type: 'control_response', response: {
      subtype: 'success', request_id: 'early', response: { behavior: 'allow', updatedInput: { text: 'private' } },
    } })
    for (let i = 0; i < 1010; i++) {
      await transport.write(streamEvent('chunk-' + i))
    }
    const second = await connect()
    expect(second.sent[0]?.response?.response).toEqual({ behavior: 'allow' })
    second.drop()
    await transport.write({ type: 'control_cancel_request', request_id: 'late' })
    await transport.write(result('end'))
    const third = await connect()
    const decisions = third.sent.filter(frame => frame.type !== 'stream_event')
    expect(decisions.map(frame => frame.response?.request_id ?? frame.request_id ?? frame.type))
      .toEqual(['early', 'late', 'result'])
    expect(decisions[0]).toEqual(second.sent[0])
    third.drop()
    for (let i = 0; i < 1000; i++) {
      await transport.write(streamEvent('next-' + i))
    }
    expect((await connect()).sent.every(frame => frame.type === 'stream_event')).toBe(true)
  })
})

test('WebSocket and hybrid debug logs omit SDK credentials, including on failed sends', async () => {
  const logs = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  const url = new URL('ws://127.0.0.1:4987/sdk/main?token=fixture-ticket')
  const hybrid = new HybridTransport(url)
  try {
    await withSockets('main', url, false, async (transport, connect) => {
      const socket = await connect()
      socket.send = () => { throw Object.assign(new Error('failed at ' + url.href), { code: 'ECONNRESET' }) }
      await transport.write(prompt('read'))
      const messages = logs.mock.calls.map(([message]) => message).join('\n')
      expect(messages).toContain('WebSocketTransport: Opening')
      expect(messages).toContain('HybridTransport:')
      expect(messages).not.toContain('fixture-ticket')
      expect(messages).toContain('ECONNRESET')
    })
  } finally {
    hybrid.close()
    logs.mockRestore()
  }
})
