import { expect, test } from 'bun:test'
import { writeOnce } from './mobileRuntime'

const prompt = '请把待办清单写入 tasks.md'
const tools = [{ name: 'Write' }]
const text = (value: string) => ({ type: 'text', text: value })
const neutral = { stopReason: 'end_turn', content: [text('本机写入测试')] }

test('only the current user prompt can request the phone write, once', () => {
  const reply = writeOnce('/project')
  const user = { role: 'user', content: prompt }
  expect(reply({ tools, messages: [{ role: 'assistant', content: prompt }] })).toMatchObject(neutral)
  expect(reply({ tools, messages: [user, { role: 'user', content: '这次只读' }] })).toMatchObject(neutral)
  expect(reply({ tools, messages: [{ role: 'user', content: [text(prompt), text('取消')] }] })).toMatchObject(neutral)
  const result = { type: 'tool_result', tool_use_id: 'other' }
  expect(reply({ tools, messages: [{ role: 'user', content: [text(prompt), result] }] })).toMatchObject(neutral)
  expect(reply({ messages: [user] })).toMatchObject(neutral)
  const content = [text('<system-reminder>上下文</system-reminder>'), text(prompt)]
  expect(reply({ tools, messages: [{ role: 'user', content }] })).toMatchObject({ stopReason: 'tool_use' })
  expect(reply({ tools, messages: [user] })).toMatchObject(neutral)
})

test('a phone write result must belong to the issued tool call', () => {
  const reply = writeOnce('/project')
  const result = { type: 'tool_result', tool_use_id: 'toolu_mobile_test' }
  const other = { ...result, tool_use_id: 'toolu_other', is_error: true }
  expect(reply({ messages: [{ role: 'user', content: [result] }] })).toMatchObject(neutral)
  expect(reply({ tools, messages: [{ role: 'user', content: prompt }] })).toMatchObject({ stopReason: 'tool_use' })
  expect(reply({ messages: [{ role: 'user', content: [other] }] })).toMatchObject(neutral)
  expect(reply({ messages: [{ role: 'assistant', content: [result] }] })).toMatchObject(neutral)
  expect(reply({ messages: [{ role: 'user', content: [other, result] }] })).toMatchObject({ content: [text('已写入 tasks.md。')] })
})
