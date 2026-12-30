import { expect, expectTypeOf, test } from 'bun:test'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import { StdinMessageSchema, StdoutMessageSchema } from './controlSchemas.js'
import { SDKMessageSchema } from './coreSchemas.js'
import type { SDKUserMessage, SDKUserMessageReplay } from './coreTypes.js'

const prompt = {
  type: 'user', parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: 'fixture',
  message: { role: 'user', content: 'Compare the findings.' },
} as const

test('SDK input and replay preserve ordered expertise and an explicit return to general', () => {
  expectTypeOf<SDKUserMessage['expertise']>().toEqualTypeOf<ExpertiseSelection | undefined>()
  expectTypeOf<SDKUserMessageReplay['expertise']>().toEqualTypeOf<ExpertiseSelection | undefined>()
  expect(StdinMessageSchema().parse(prompt)).toEqual(prompt)
  const selections: ExpertiseSelection[] = [
    { version: 1, ids: ['writing', 'coding', 'research', 'data-analysis'] },
    { version: 1, ids: [] },
  ]
  for (const expertise of selections) {
    const input = { ...prompt, expertise: { ...expertise, instructions: 'untrusted' } }
    const replay = { ...input, isReplay: true }
    expect(StdinMessageSchema().parse(input)).toEqual({ ...prompt, expertise })
    expect(StdoutMessageSchema().parse(replay)).toEqual({ ...prompt, isReplay: true, expertise })
  }
})

test('SDK user frames reject malformed, duplicate and unsupported selections', () => {
  for (const expertise of [
    null, {}, { version: 2, ids: ['coding'] }, { version: 1, ids: ['unknown'] },
    { version: 1, ids: ['writing', 'writing'] }, { version: 1, ids: 'research' },
  ]) {
    expect(StdinMessageSchema().safeParse({ ...prompt, expertise }).success).toBe(false)
    expect(SDKMessageSchema().safeParse({ ...prompt, expertise, isReplay: true }).success).toBe(false)
  }
})
