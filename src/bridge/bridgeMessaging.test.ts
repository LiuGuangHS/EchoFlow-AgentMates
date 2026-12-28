import '../../preload.ts'
import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { HybridTransport } from '../cli/transports/HybridTransport.js'
import {
  SDKControlInitializeResponseSchema,
  SDKControlRequestSchema,
} from '../entrypoints/sdk/controlSchemas.js'
import { BoundedUUIDSet, handleIngressMessage, handleServerControlRequest } from './bridgeMessaging.js'
import { createV1ReplTransport } from './replBridgeTransport.js'

function send(request: unknown) {
  const transport = createV1ReplTransport(new HybridTransport(new URL('ws://127.0.0.1/fixture')))
  const write = spyOn(transport, 'write').mockResolvedValue(undefined)
  const modes: string[] = []
  const frame = { type: 'control_request', requestId: 'legacy', request }
  try {
    handleIngressMessage(JSON.stringify(frame), new BoundedUUIDSet(4), new BoundedUUIDSet(4),
      undefined, undefined, incoming => handleServerControlRequest(incoming, {
        sessionId: 'fixture',
        transport,
        onSetPermissionMode(mode) {
          modes.push(mode)
          return { ok: false, error: 'Unavailable in this session' }
        },
      }))
    return { modes, replies: write.mock.calls.map(([event]) => event) }
  } finally {
    write.mockRestore()
    transport.close()
  }
}

test('bridge initialization replies with SDK capabilities for absent, empty and partial hook maps', () => {
  const partial = { PreToolUse: [{ hookCallbackIds: ['review'], matcher: 'Read' }] }
  for (const hooks of [{}, partial, undefined]) {
    const { replies } = send({ subtype: 'initialize', hooks })
    expect(replies).toHaveLength(1)
    const event = replies[0]!
    expect(event).toMatchObject({
      type: 'control_response', session_id: 'fixture',
      response: { request_id: 'legacy', subtype: 'success' },
    })
    if (event.type !== 'control_response' || event.response.subtype !== 'success') throw Error('missing reply')
    const data = SDKControlInitializeResponseSchema().parse(event.response.response)
    expect(data.agents).toEqual([])
    expect(data.commands).toEqual([])
  }
  for (const hooks of [{ Unknown: [] }, { PreToolUse: [{ hookCallbackIds: [123] }] }]) {
    expect(send({ subtype: 'initialize', hooks }).replies).toEqual([])
  }
})

test('bridge-only auto mode reaches the session policy only with classifier support', () => {
  const request = { subtype: 'set_permission_mode', mode: 'auto' }
  expect(SDKControlRequestSchema().safeParse({ type: 'control_request', request_id: 'sdk', request }).success).toBe(false)
  const denied = [{
    type: 'control_response' as const, session_id: 'fixture',
    response: { subtype: 'error' as const, request_id: 'legacy', error: 'Unavailable in this session' },
  }]
  expect(send({ ...request, mode: 'plan' })).toEqual({ modes: ['plan'], replies: denied })
  expect(send(request)).toEqual(feature('TRANSCRIPT_CLASSIFIER')
    ? { modes: ['auto'], replies: denied }
    : { modes: [], replies: [] })
  for (const mode of ['bubble', 'future', 1]) {
    expect(send({ ...request, mode })).toEqual({ modes: [], replies: [] })
  }
})
