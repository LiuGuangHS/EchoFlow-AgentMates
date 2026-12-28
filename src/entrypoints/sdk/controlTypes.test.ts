import { expect, expectTypeOf, test } from 'bun:test'
import { BoundedUUIDSet, type BridgeControlRequest, handleIngressMessage } from '../../bridge/bridgeMessaging.js'
import { normalizeControlMessageKeys } from '../../utils/controlMessageCompat.js'
import { StdinMessageSchema, StdoutMessageSchema } from './controlSchemas.js'
import type {
  SDKControlCancelRequest,
  SDKControlPermissionRequest,
  SDKControlRequest,
  SDKControlRequestInner,
  SDKControlResponse,
  StdinMessage,
  StdoutMessage,
} from './controlTypes.js'

const permission: SDKControlPermissionRequest = {
  subtype: 'can_use_tool',
  tool_name: 'Read',
  tool_use_id: 'tool',
  input: {},
}
const request: SDKControlRequest = {
  type: 'control_request',
  request_id: 'a',
  request: permission,
}
const response: SDKControlResponse = {
  type: 'control_response',
  response: { subtype: 'success', request_id: 'a', response: { behavior: 'allow' } },
}
const cancel: SDKControlCancelRequest = {
  type: 'control_cancel_request',
  request_id: 'a',
}

test('the bridge ignores incomplete controls and still routes legacy and future peers', () => {
  const requests: BridgeControlRequest[] = []
  const responses: SDKControlResponse[] = []
  const sent = new BoundedUUIDSet(4)
  const received = new BoundedUUIDSet(4)
  const deliver = (frame: unknown) => handleIngressMessage(
    JSON.stringify(frame), sent, received, undefined,
    frame => responses.push(frame), frame => requests.push(frame),
  )
  deliver({ ...request, request: {} })
  deliver({ ...request, request_id: '   ' })
  deliver({ ...request, request: { subtype: 'set_model', model: 1 } })
  deliver({ ...request, request: { subtype: 'can_use_tool' } })
  deliver({ ...response, response: { subtype: 'success' } })
  deliver({ ...response, response: null })
  expect(requests).toHaveLength(0)
  expect(responses).toHaveLength(0)
  const future = { ...request, request: { subtype: 'future_command' } }
  deliver(future)
  deliver({ type: 'control_request', requestId: 'a', request: permission })
  deliver({ type: 'control_response', response: { requestId: 'a', subtype: 'success' } })
  expect(requests).toHaveLength(2)
  expect(requests[0]).toMatchObject(future)
  expect(requests[1]).toEqual(request)
  expect(responses).toEqual([{ type: 'control_response', response: { request_id: 'a', subtype: 'success' } }])
})

test('draft optimization accepts up to 64,000 characters', () => {
  const schema = StdinMessageSchema()
  const draft = {
    subtype: 'optimize_prompt', request_id: crypto.randomUUID(), prompt: 'a'.repeat(64_000),
  } satisfies SDKControlRequestInner
  expect(schema.parse({ ...request, request: draft })).toEqual({ ...request, request: draft })
  expect(schema.safeParse({ ...request, request: { ...draft, prompt: draft.prompt + 'b' } }).success).toBe(false)
})

test('approval frames and heartbeats preserve optional transport IDs', () => {
  const schema = StdoutMessageSchema()
  const heartbeat = { type: 'keep_alive' } as const
  for (const frame of [request, response, cancel, heartbeat]) {
    expect(schema.parse(frame)).toEqual(frame)
    for (const uuid of ['existing', '00000000-0000-4000-8000-000000000001']) {
      const replay: StdoutMessage = { ...frame, uuid }
      expect(schema.parse(replay)).toEqual(replay)
    }
    for (const uuid of [42, null, '', '  ']) {
      expect(schema.safeParse({ ...frame, uuid }).success).toBe(false)
    }
  }
})

test('input accepts normalized legacy controls and keeps the outer delivery ID', () => {
  for (const frame of [request, response]) {
    const replay: StdinMessage = { ...frame, uuid: 'delivery' }
    expect(StdinMessageSchema().parse(replay)).toEqual(replay)
  }
  const legacy = normalizeControlMessageKeys({
    type: 'control_response',
    uuid: 'delivery',
    response: { subtype: 'success', requestId: 'a', response: { behavior: 'allow' } },
  })
  expect(StdinMessageSchema().parse(legacy)).toEqual({ ...response, uuid: 'delivery' })
})

test('graceful session shutdown is an input control, with an optional migration reason', () => {
  const end = { type: 'control_request', request_id: 'stop', request: { subtype: 'end_session' } } as const
  const migration = { ...end, request: { ...end.request, reason: 'data_migration' } }
  expectTypeOf<typeof migration>().toExtend<StdinMessage>()
  expectTypeOf<typeof migration>().not.toExtend<StdoutMessage>()
  for (const frame of [end, migration]) {
    expect(StdinMessageSchema().parse(frame)).toStrictEqual(frame)
    expect(StdoutMessageSchema().safeParse(frame).success).toBe(false)
  }
  expect(StdinMessageSchema().safeParse({ ...end, request: { ...end.request, reason: 1 } }).success).toBe(false)
  expect(StdinMessageSchema().safeParse({ ...end, request_id: undefined }).success).toBe(false)
  expect(StdinMessageSchema().safeParse({ ...end, uuid: ' ' }).success).toBe(false)
  expect(StdinMessageSchema().safeParse({
    type: 'control_response',
    response: { subtype: 'error', request_id: 'b', error: 'waiting', pending_permission_requests: [migration] },
  }).success).toBe(false)
})

test('control payloads remain mandatory, including pending approvals in an error', () => {
  const missing = { type: 'control_request', request_id: 'a' } as const
  const error = {
    subtype: 'error' as const,
    request_id: 'b',
    error: 'waiting',
    pending_permission_requests: [{ ...request, uuid: 'pending' }],
  }
  const frame: SDKControlResponse = { type: 'control_response', response: error }
  const schema = StdinMessageSchema()
  expect(schema.parse(frame)).toEqual(frame)
  const invalid = { ...error, pending_permission_requests: [missing] }
  expect(schema.safeParse({ ...frame, response: invalid }).success).toBe(false)
  expect(schema.safeParse({ type: 'control_response' }).success).toBe(false)
  expect(schema.safeParse(missing).success).toBe(false)
  expect(schema.safeParse(cancel).success).toBe(false)
  expectTypeOf<SDKControlPermissionRequest>().toExtend<SDKControlRequestInner>()
  expectTypeOf<typeof missing>().not.toExtend<StdinMessage>()
  expectTypeOf<{ type: 'control_response' }>().not.toExtend<SDKControlResponse>()
  expectTypeOf<SDKControlCancelRequest>().not.toExtend<StdinMessage>()
})

test('each control message needs a request ID independent of the transport ID', () => {
  const schema = StdoutMessageSchema()
  for (const request_id of ['', '  ']) {
    expect(schema.safeParse({ ...request, request_id, uuid: 'delivery' }).success).toBe(false)
    expect(schema.safeParse({ ...cancel, request_id, uuid: 'delivery' }).success).toBe(false)
    for (const payload of [response.response, { subtype: 'error', error: 'failed' }]) {
      expect(schema.safeParse({ ...response, response: { ...payload, request_id } }).success).toBe(false)
    }
  }
})

test('stdout rejects input-only frames, missing fields and malformed replay IDs', () => {
  const update = { type: 'update_environment_variables', variables: { X: 'fixture' } } as const
  const invalid = { ...cancel, uuid: 42 }
  const schema = StdoutMessageSchema()
  expectTypeOf<SDKControlRequest['request']>().toEqualTypeOf<SDKControlRequestInner>()
  expectTypeOf<typeof update>().toExtend<StdinMessage>()
  expectTypeOf<typeof update>().not.toExtend<StdoutMessage>()
  expectTypeOf<{
    type: 'control_request'
    request_id: string
  }>().not.toExtend<StdoutMessage>()
  expectTypeOf<{ type: 'control_response' }>().not.toExtend<StdoutMessage>()
  expectTypeOf<{ type: 'control_cancel_request' }>().not.toExtend<StdoutMessage>()
  expectTypeOf<typeof invalid>().not.toExtend<StdoutMessage>()
  expect(schema.safeParse(update).success).toBe(false)
  expect(schema.safeParse({ type: 'control_cancel_request' }).success).toBe(false)
  const incomplete = { ...request, request: { subtype: 'can_use_tool' } }
  expect(schema.safeParse(incomplete).success).toBe(false)
})
