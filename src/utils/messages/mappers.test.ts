import { expect, test } from 'bun:test'
import type { SDKMessage } from '../../entrypoints/agentSdkTypes.js'
import { StdinMessageSchema, StdoutMessageSchema } from '../../entrypoints/sdk/controlSchemas.js'
import { SDKMessageSchema } from '../../entrypoints/sdk/coreSchemas.js'
import { convertSDKMessage } from '../../remote/sdkMessageAdapter.js'
import { userMessageToMessageParam } from '../../services/api/claude.js'
import {
  buildMessageLookups,
  createAssistantMessage,
  createUserMessage,
  normalizeMessages,
  reorderMessagesInUI,
} from '../messages.js'
import { normalizeMessage } from '../queryHelpers.js'
import { toInternalMessages, toSDKMessages } from './mappers.js'

const call = { type: 'tool_use', id: 'Read:0', name: 'Read', input: {} } as const
const result = { type: 'tool_result', tool_use_id: call.id, content: 'ok' } as const
const first = createAssistantMessage({ content: [call] })
const second = createAssistantMessage({ content: [call] })
const receipt = createUserMessage({
  content: [result],
  sourceToolAssistantUUID: first.uuid,
  toolUseResult: { output: 'structured' },
})

test('SDK and stdio schemas retain the CLI receipt issuer on live and replay frames', () => {
  const [frame] = [...normalizeMessage(receipt)]
  const live = JSON.parse(JSON.stringify(frame))
  expect(live.sourceToolAssistantUUID).toBe(first.uuid)
  expect(StdinMessageSchema().parse(live)).toStrictEqual(live)
  for (const schema of [SDKMessageSchema(), StdoutMessageSchema()]) {
    const replay = { ...live, isReplay: true }
    expect(schema.parse(live)).toStrictEqual(live)
    expect(schema.parse(replay)).toStrictEqual(replay)
  }
})

test('bridge round trip keeps reversed receipts for a reused tool ID outside the model payload', () => {
  const other = createUserMessage({
    content: [{ type: 'text', text: 'note' }, result],
    sourceToolAssistantUUID: second.uuid,
  })
  const frames = toSDKMessages([first, second, other, receipt])
  const parsed = frames.map(frame => SDKMessageSchema().parse(frame))
  const wire: SDKMessage[] = JSON.parse(JSON.stringify(parsed))
  const restored = toInternalMessages(wire)
  expect(restored.slice(2)).toMatchObject([
    { uuid: other.uuid, sourceToolAssistantUUID: second.uuid },
    { uuid: receipt.uuid, sourceToolAssistantUUID: first.uuid },
  ])
  const mixed = restored[2]
  if (mixed?.type !== 'user') throw Error('Missing mixed receipt')
  const [note, tool] = normalizeMessages([mixed])
  expect(note?.sourceToolAssistantUUID).toBeUndefined()
  expect(tool?.sourceToolAssistantUUID).toBe(second.uuid)
  const row = restored[3]
  if (row?.type !== 'user') throw Error('Missing restored receipt')
  expect(row.message).toStrictEqual({ role: 'user', content: [result] })
  const request = userMessageToMessageParam(row, false, false)
  expect(request).toStrictEqual(row.message)
  expect(JSON.stringify(request)).not.toContain('sourceToolAssistantUUID')
})

test('split SDK assistant frames keep distinct row ids and the original issuer through terminal replay', () => {
  const parallel = createAssistantMessage({ content: [
    { type: 'text', text: 'reading', citations: null }, call, { ...call, id: 'Read:1' },
  ] })
  const receipts = ['Read:1', 'Read:0'].map(id => createUserMessage({
    sourceToolAssistantUUID: parallel.uuid,
    content: [{ ...result, tool_use_id: id, content: id }],
  }))
  const frames = [parallel, ...receipts].flatMap(message => [...normalizeMessage(message)])
  const wire: SDKMessage[] = JSON.parse(JSON.stringify(frames.map(frame => SDKMessageSchema().parse(frame))))
  const remote = wire.map(frame => {
    const converted = convertSDKMessage(frame, { convertToolResults: true })
    if (converted.type !== 'message') throw Error('Missing SDK row')
    return converted.message
  })
  for (const restored of [remote, toInternalMessages(wire)]) {
    const normalized = normalizeMessages(restored)
    const display = reorderMessagesInUI(normalized.filter(row => row.type !== 'progress'), [])
    const lookups = buildMessageLookups(normalized, display)
    expect(lookups.toolResultByToolUseID.get('Read:0')?.uuid).toBe(receipts[1]!.uuid)
    expect(lookups.toolResultByToolUseID.get('Read:1')?.uuid).toBe(receipts[0]!.uuid)
    expect(new Set(display.map(row => row.uuid)).size).toBe(5)
    const exported = toSDKMessages(restored)
    for (const frame of exported.slice(1, 3)) {
      if (frame.type !== 'assistant') throw Error('Missing tool call')
      expect(frame).toHaveProperty('sourceToolAssistantUUID', parallel.uuid)
      expect(JSON.stringify(frame.message)).not.toContain('sourceToolAssistantUUID')
    }
  }
  expect(wire[0]).not.toHaveProperty('sourceToolAssistantUUID')
  expect([...normalizeMessage(first)][0]).not.toHaveProperty('sourceToolAssistantUUID')
})

test('late split receipts cannot finish a reused tool id after SDK serialization', () => {
  const previous = createAssistantMessage({ content: [{ type: 'text', text: 'first', citations: null }, call] })
  const late = createUserMessage({ sourceToolAssistantUUID: previous.uuid, content: [{ ...result, is_error: true }] })
  const frames = [previous, createUserMessage({ content: 'next' }), second, late]
    .flatMap(message => [...normalizeMessage(message)])
  const rows = normalizeMessages(toInternalMessages(JSON.parse(JSON.stringify(frames))))
  const visible = reorderMessagesInUI(rows.filter(row => row.type !== 'progress'), [])
  const lookups = buildMessageLookups(rows, visible)
  expect(lookups.toolResultByToolUseID.has(call.id)).toBe(false)
  expect([...lookups.toolResultByToolUseID.values()].map(row => row.uuid)).toEqual([late.uuid])
})

test('remote display keeps an explicit issuer even when the issuing page is absent', () => {
  const [frame] = [...normalizeMessage(receipt)]
  if (frame?.type !== 'user') throw Error('Missing CLI receipt')
  const remote = { ...frame, parent_tool_use_id: 'parent' }
  expect(convertSDKMessage(remote)).toEqual({ type: 'ignored' })
  expect(convertSDKMessage(remote, { convertToolResults: true })).toMatchObject({
    type: 'message',
    message: {
      uuid: receipt.uuid, sourceToolAssistantUUID: first.uuid,
      toolUseResult: receipt.toolUseResult, message: receipt.message,
    },
  })
})

test('legacy receipts without UUIDs stay unassigned across replay and a second export', () => {
  const legacy = { type: 'user', parent_tool_use_id: 'parent', message: receipt.message }
  const frame = JSON.parse(JSON.stringify(SDKMessageSchema().parse(legacy)))
  const restored = toInternalMessages([...toSDKMessages([first, second]), frame])
  const row = restored[2]
  if (row?.type !== 'user') throw Error('Missing legacy receipt')
  expect(row.uuid).toBeTruthy()
  expect(row.sourceToolAssistantUUID).toBeUndefined()
  expect(toSDKMessages(restored)[2]).not.toHaveProperty('sourceToolAssistantUUID')
  const remote = convertSDKMessage(frame, { convertToolResults: true })
  if (remote.type !== 'message' || remote.message.type !== 'user') throw Error('Missing remote receipt')
  expect(remote.message.sourceToolAssistantUUID).toBeUndefined()
})

test('opaque issuer IDs from older SDK histories survive without a local assistant', () => {
  const frame = SDKMessageSchema().parse({
    type: 'user', message: receipt.message, parent_tool_use_id: null,
    sourceToolAssistantUUID: 'issue-A',
  })
  const restored = toInternalMessages([JSON.parse(JSON.stringify(frame))])
  expect(toSDKMessages(restored)[0]).toHaveProperty('sourceToolAssistantUUID', 'issue-A')
})

test('discard malformed issuers at raw history boundaries and reject them on the wire', () => {
  for (const sourceToolAssistantUUID of [null, 42, '  ']) {
    const frame = JSON.parse(JSON.stringify({
      type: 'user', uuid: receipt.uuid, parent_tool_use_id: 'parent', parentUuid: first.uuid,
      message: receipt.message, sourceToolAssistantUUID,
    }))
    expect(SDKMessageSchema().safeParse(frame).success).toBe(false)
    const [row] = toInternalMessages([frame])
    if (row?.type !== 'user') throw Error('Missing legacy receipt')
    expect(row.sourceToolAssistantUUID).toBeUndefined()
    const raw = JSON.parse(JSON.stringify({ ...receipt, sourceToolAssistantUUID }))
    expect(toSDKMessages([raw])[0]).not.toHaveProperty('sourceToolAssistantUUID')
    const remote = convertSDKMessage(frame, { convertToolResults: true })
    if (remote.type !== 'message' || remote.message.type !== 'user') throw Error('Missing remote receipt')
    expect(remote.message.sourceToolAssistantUUID).toBeUndefined()
  }
})

test('ordinary prompts cannot carry tool ownership through either mapper', () => {
  const prompt = createUserMessage({ content: 'continue', sourceToolAssistantUUID: first.uuid })
  const [wire] = toSDKMessages([prompt])
  expect(wire).not.toHaveProperty('sourceToolAssistantUUID')
  if (wire?.type !== 'user') throw Error('Missing prompt')
  const incoming = { ...wire, sourceToolAssistantUUID: first.uuid }
  expect(toInternalMessages([incoming])[0]).not.toHaveProperty('sourceToolAssistantUUID')
  const remote = convertSDKMessage(incoming, { convertUserTextMessages: true })
  if (remote.type !== 'message' || remote.message.type !== 'user') throw Error('Missing remote prompt')
  expect(remote.message.sourceToolAssistantUUID).toBeUndefined()
})
