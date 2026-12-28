import { expect, test } from 'bun:test'
import { WebSocketTransport } from './WebSocketTransport.js'

type SentFrame = {
  type: string
  uuid?: string
  request_id?: string
  response?: { request_id: string; response: unknown }
}

async function captureReplay(sessionId: string, url: URL, bridge = false) {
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
    first.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
    const cancel = { type: 'control_cancel_request', request_id: 'b', uuid: 'existing' } as const
    await transport.write(cancel)
    await transport.write({ type: 'control_response',
      response: { subtype: 'success', request_id: 'rejected', response: { behavior: 'deny', message: 'private' } } })
    await transport.write({ type: 'result', uuid: 'result' })
    const second = await connect()
    second.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
    const third = await connect()
    return [first.sent, second.sent, third.sent]
  } finally {
    transport.close()
    globalThis.WebSocket = original
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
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
      { type: 'result', uuid: 'result' },
    ])
  },
)

test('an independent bridge keeps its own delivery contract', async () => {
  const [first, replay] = await captureReplay('main', new URL('ws://127.0.0.1:4987/sdk/main'), true)
  expect(first[3].uuid).toBeUndefined()
  expect(replay).toEqual([
    { type: 'control_cancel_request', request_id: 'b', uuid: 'existing' },
    { type: 'result', uuid: 'result' },
  ])
})
