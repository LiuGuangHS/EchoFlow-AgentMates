import { expect, onTestFinished, test } from 'bun:test'
import { writeOnce } from './mobileRuntime'
import { hasResumedReply, withMobileServer } from './mobileRuntimeSmoke'

const prompt = '请把待办清单写入 tasks.md'
const tools = [{ name: 'Write' }]
const text = (value: string) => ({ type: 'text', text: value })
const neutral = { stopReason: 'end_turn', content: [text('本机写入测试')] }

test('resumed chat needs a matching assistant answer and a newer usage snapshot', () => {
  const items = [{ id: 'answer', type: 'assistant' as const, text: '周六出发' }]
  expect(hasResumedReply({ items }, undefined, '周六')).toBe(false)
  expect(hasResumedReply({ items, usageRevision: 1 }, undefined, '周六')).toBe(true)
  for (const usageRevision of [undefined, 0, 2, 3]) {
    expect(hasResumedReply({ items, usageRevision }, 3, '周六')).toBe(false)
  }
  expect(hasResumedReply({ items, usageRevision: 4 }, 3, '周日')).toBe(false)
  expect(hasResumedReply({ items: [{ ...items[0]!, type: 'user' }], usageRevision: 4 }, 3, '周六')).toBe(false)
  expect(hasResumedReply({ items, usageRevision: 4 }, 3, '周六')).toBe(true)
})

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

function fixtureServer(script: string) {
  const child = Bun.spawn([
    process.execPath, '--no-env-file', '--no-install', '-e', script,
  ], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
  })
  return child
}

function serverOnEof(code: number) {
  return fixtureServer(`await Bun.stdin.text()\nprocess.exit(${code})`)
}

test('a successful mobile scenario waits for clean server EOF', async () => {
  const child = serverOnEof(0)
  await withMobileServer(child, 'fixture-token', async () => {})
  expect(child.exitCode).toBe(0)
})

test('a clean exit before shutdown cannot turn a late mobile success into a pass', async () => {
  const child = fixtureServer('process.exit(0)')
  let disposed = false
  await expect(withMobileServer(child, 'fixture-token', async () => {
    await child.exited
  }, () => { disposed = true })).rejects.toThrow('server exited before stdin EOF')
  expect(disposed).toBeTrue()
  expect(child.exitCode).toBe(0)
})

test('an early return after cold restart still rejects nonzero server exit', async () => {
  const child = serverOnEof(23)
  await expect(withMobileServer(child, 'fixture-token', async () => {
    return
  })).rejects.toThrow('server failed to exit on stdin EOF')
  expect(child.exitCode).toBe(23)
})

test('startup failure survives a rejected shutdown and nonzero server exit', async () => {
  const child = serverOnEof(23)
  const startup = new Error('fixture startup failed')
  let shutdownAttempted = false
  await expect(withMobileServer(child, 'fixture-token', () => {
    throw startup
  }, async () => {
    shutdownAttempted = true
    throw new Error('fixture shutdown failed')
  })).rejects.toBe(startup)
  expect(shutdownAttempted).toBeTrue()
  expect(child.exitCode).toBe(23)
})

test('a failed dispose still stops the fixture and takes precedence over a bad exit', async () => {
  const child = serverOnEof(23)
  const dispose = new Error('dispose failed')
  let stopped = false
  await expect(withMobileServer(child, 'fixture-token', async () => {}, () => {
    throw dispose
  }, async () => {
    stopped = true
  })).rejects.toBe(dispose)
  expect(stopped).toBeTrue()
  expect(child.exitCode).toBe(23)
})
