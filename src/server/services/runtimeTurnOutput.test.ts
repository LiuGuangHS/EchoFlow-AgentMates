import { expect, test } from 'bun:test'
import type { RuntimeEventBody, RuntimeSession } from '../runtime/contract.js'
import type { RuntimeTranscriptBlock, SessionService } from './sessionService.js'
import { RUNTIME_TEXT_CHECKPOINT_CHARS, runtimeTurnOutput } from './runtimeTurnOutput.js'

function fixture() {
  const calls: Array<{ blocks: RuntimeTranscriptBlock[]; compactBoundary?: unknown }> = []
  let writeIndex = 0
  const failOnWrite = new Set<number>()
  const failAfterWrite = new Set<number>()
  const sessions = {
    appendRuntimeMessage: async (_id: string, _owner: unknown, message: { blocks: RuntimeTranscriptBlock[] }) => {
      const index = writeIndex++
      if (failOnWrite.has(index)) throw new Error('injected disk failure')
      calls.push(structuredClone(message))
      if (failAfterWrite.has(index)) throw new Error('lost write acknowledgement')
    },
  } as unknown as SessionService
  const owner = { snapshot: {}, nativeSessionId: 'native' } as unknown as RuntimeSession
  const frames: unknown[] = []
  const event = (text: string) => ({ kind: 'assistant.delta', text } as never)
  return { calls, failOnWrite, failAfterWrite, frames, sessions, owner, event }
}

function toolTurn() {
  const { sessions, owner, frames, calls } = fixture()
  const output = runtimeTurnOutput(sessions, 's1', owner, frame => frames.push(frame), () => true)
  let seq = 0
  function consume(event: RuntimeEventBody) {
    seq++
    output.consume({ sessionId: 's1', runId: 'run', eventId: String(seq), seq, at: seq, source: 'engine', ...event })
  }
  return { consume, output, frames, calls }
}

test('binds interleaved receipts to their own transcript calls when a tool use id is reused', async () => {
  const { consume, output, frames, calls } = toolTurn()
  const toolUseId = 'Read:0'
  for (const toolCallId of ['a', 'b']) {
    consume({
      kind: 'tool.started', toolCallId, toolUseId, parentToolUseId: 'parent', name: 'Read',
      preview: { name: 'Read', input: { file_path: toolCallId } }, input: null, native: null,
    })
  }
  for (const toolCallId of [toolUseId, 'b', 'a', 'b']) {
    consume({ kind: 'tool.completed', toolCallId, resultSummary: toolCallId, isError: false, output: null, native: null })
  }
  consume({ kind: 'turn.completed', reason: 'end_turn', native: null })
  await output.finish(false)

  const blocks = calls.flatMap(call => call.blocks)
  expect(blocks).toMatchObject([
    { type: 'tool_use', id: toolUseId, input: { file_path: 'a' } },
    { type: 'tool_use', id: toolUseId, input: { file_path: 'b' } },
    { type: 'tool_result', tool_use_id: toolUseId, content: 'b' },
    { type: 'tool_result', tool_use_id: toolUseId, content: 'a' },
  ])
  expect(new Set(blocks.map(block => block.uuid)).size).toBe(4)
  expect(blocks.slice(2)).toMatchObject([
    { sourceToolAssistantUUID: blocks[1]!.uuid },
    { sourceToolAssistantUUID: blocks[0]!.uuid },
  ])
  expect(frames).toMatchObject([
    { type: 'tool_use_complete', toolUseId, messageUuid: blocks[0]!.uuid, input: { file_path: 'a' } },
    { type: 'tool_use_complete', toolUseId, messageUuid: blocks[1]!.uuid, input: { file_path: 'b' } },
    { type: 'tool_result', toolUseId, sourceToolAssistantUUID: blocks[1]!.uuid, content: 'b', parentToolUseId: 'parent' },
    { type: 'tool_result', toolUseId, sourceToolAssistantUUID: blocks[0]!.uuid, content: 'a', parentToolUseId: 'parent' },
  ])
})

test('does not assign a completion to the last of two open calls sharing the runtime call id', async () => {
  const { consume, output, frames, calls } = toolTurn()
  for (const toolUseId of ['a', 'b']) {
    consume({ kind: 'tool.started', toolCallId: 'shared', toolUseId, name: 'Read', input: null, native: null })
  }
  consume({ kind: 'tool.completed', toolCallId: 'shared', resultSummary: 'ambiguous', isError: false, output: null, native: null })
  expect(frames).toHaveLength(2)
  consume({ kind: 'turn.completed', reason: 'cancelled', native: null })
  await output.finish(true)
  expect(frames.slice(2)).toMatchObject(['a', 'b'].map((toolUseId, index) => ({
    type: 'tool_result', toolUseId, sourceToolAssistantUUID: calls[index]!.blocks[0]!.uuid,
    content: 'Tool outcome unknown.', isError: true,
  })))
  expect(calls.at(-1)!.blocks).toMatchObject(['a', 'b'].map((toolUseId, index) => ({
    type: 'tool_result', tool_use_id: toolUseId, sourceToolAssistantUUID: calls[index]!.blocks[0]!.uuid,
    content: 'Tool outcome unknown.', is_error: true,
  })))
})

test('retains the issuer for interrupted tools without tagging permission-only questions', async () => {
  const { consume, output, frames, calls } = toolTurn()
  consume({ kind: 'tool.started', toolCallId: 'a', name: 'Read', input: null, native: null })
  consume({ kind: 'approval.requested', request: {
    kind: 'user-input', requestId: 'request', toolUseId: 'question', title: 'Question', options: [],
    form: { questions: [], readAnswers: () => undefined }, details: null, native: null,
  } })
  consume({ kind: 'turn.completed', reason: 'cancelled', native: null })
  await output.finish(true)
  const issuer = calls[0]!.blocks[0]!.uuid
  expect(frames).toMatchObject([
    { type: 'tool_use_complete', messageUuid: issuer },
    { type: 'tool_result', toolUseId: 'question', content: 'Question cancelled.', isError: true },
    { type: 'tool_result', sourceToolAssistantUUID: issuer, content: 'Tool outcome unknown.', isError: true },
  ])
  expect(frames[1]).not.toHaveProperty('sourceToolAssistantUUID')
  const [question, interrupted] = calls.at(-1)!.blocks
  expect(question).not.toHaveProperty('sourceToolAssistantUUID')
  expect(interrupted).toMatchObject({ type: 'tool_result', sourceToolAssistantUUID: issuer, is_error: true })
})

test('checkpoints oversized text segments without duplicating earlier output', async () => {
  const f = fixture()
  const output = runtimeTurnOutput(f.sessions, 's1', f.owner, frame => f.frames.push(frame), () => true)
  output.consume(f.event('a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)))
  await output.drain()
  expect(f.calls).toHaveLength(1)
  expect(JSON.stringify(f.calls[0]).length).toBeGreaterThan(RUNTIME_TEXT_CHECKPOINT_CHARS)
  const tail = output.consume(f.event('tail'))
  expect(tail).toBeUndefined()
  await output.finish(false)
  expect(f.calls).toHaveLength(2)
  const allText = f.calls.flatMap(call => call.blocks as Array<{ text?: string }>).map(block => block.text ?? '').join('')
  expect(allText).toBe('a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS) + 'tail')
})

for (const [scenario, savedCount] of [['first failure', 0], ['middle failure', 1], ['ack lost', 2], ['success', 4]] as const) {
  test(`native DSH persists a contiguous reply prefix (${scenario})`, async () => {
    const f = fixture()
    if (scenario === 'first failure') f.failOnWrite.add(0)
    if (scenario === 'middle failure') f.failOnWrite.add(1)
    if (scenario === 'ack lost') f.failAfterWrite.add(1)
    const output = runtimeTurnOutput(f.sessions, 's1', f.owner, frame => f.frames.push(frame), () => true, 'input', true)
    const a = 'a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)
    const b = 'b'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)
    const c = 'c'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)
    // Queue the next checkpoint before the writer reports the failure.
    for (const text of [a, b, c]) output.consume(f.event(text))
    await output.drain()
    output.consume(f.event('tail'))
    output.consume({ kind: 'turn.completed', reason: 'end_turn', native: { consumed: true, flushed: true } } as never)
    const result = await output.finish(false)
    const saved = f.calls.flatMap(call => call.blocks as Array<{ text: string }>).map(block => block.text)
    expect(saved).toEqual([a, b, c, 'tail'].slice(0, savedCount))
    const success = scenario === 'success'
    expect(result).toMatchObject({ saved: success, completed: success, reply: a + b + c + 'tail' })
    expect(f.frames).toContainEqual({ type: 'content_delta', text: 'tail' })
  })
}

test('other text runtimes still persist the tail after a failed checkpoint', async () => {
  const f = fixture()
  f.failOnWrite.add(0)
  const output = runtimeTurnOutput(f.sessions, 's1', f.owner, () => {}, () => true, 'input')
  output.consume(f.event('a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)))
  output.consume(f.event('tail'))
  output.consume({ kind: 'turn.completed', reason: 'end_turn', native: {} } as never)
  expect(await output.finish(false)).toMatchObject({ saved: false, completed: false })
  expect(f.calls).toMatchObject([{ blocks: [{ type: 'text', text: 'tail' }] }])
})

test('never replays a partially failed batch, but persists later blocks after a transient failure', async () => {
  const f = fixture()
  f.failOnWrite.add(0)
  const output = runtimeTurnOutput(f.sessions, 's1', f.owner, () => {}, () => true)
  output.consume(f.event('lost segment '))
  output.consume({ kind: 'tool.started', toolCallId: 't1', name: 'Bash', input: {}, native: {} } as never)
  await output.drain()
  output.consume(f.event('surviving tail'))
  const result = await output.finish(false, { schemaVersion: 2, messageId: 'm1' } as never)
  expect(f.calls).toHaveLength(1)
  const written = JSON.stringify(f.calls[0])
  expect(written).toContain('surviving tail')
  expect(written).not.toContain('lost segment')
  expect(result.saved).toBe(false)
  expect(result.completed).toBe(false)
  expect(result.reply).toBe('lost segment surviving tail')
})

test('stops writing once the turn is no longer current', async () => {
  const f = fixture()
  let active = true
  const output = runtimeTurnOutput(f.sessions, 's1', f.owner, () => {}, () => active)
  output.consume(f.event('before stop'))
  output.consume({ kind: 'tool.started', toolCallId: 't1', name: 'Bash', input: {}, native: {} } as never)
  await output.drain()
  active = false
  output.consume(f.event(' after stop'))
  await output.finish(false)
  expect(f.calls).toHaveLength(1)
  expect(JSON.stringify(f.calls[0])).not.toContain('after stop')
})

test('persists only a compact boundary and suppresses summary text blocks', async () => {
  const f = fixture()
  const output = runtimeTurnOutput(f.sessions, 's1', f.owner, frame => f.frames.push(frame), () => true)
  output.consume({ kind: 'compact.status', status: 'compacting' } as never)
  output.consume(f.event('summary text that must not be persisted'))
  output.consume({ kind: 'compact.boundary', preTokens: 50_000, contextUsed: 4200, contextSize: 200_000, native: {} } as never)
  output.consume({ kind: 'turn.completed', reason: 'end_turn', native: {} } as never)
  const result = await output.finish(false)
  expect(result).toMatchObject({ completed: true, saved: true, compacted: true, reply: '' })
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]).toMatchObject({ blocks: [], compactBoundary: { preTokens: 50_000, contextUsed: 4200, contextSize: 200_000 } })
  expect(f.frames).toContainEqual({ type: 'status', state: 'compacting', verb: 'Compacting conversation' })
  expect(f.frames).toContainEqual(expect.objectContaining({ type: 'system_notification', subtype: 'compact_boundary' }))
})

test('clears compacting status and writes nothing on failed or cancelled compaction', async () => {
  for (const cancelled of [false, true]) {
    const f = fixture()
    const output = runtimeTurnOutput(f.sessions, 's1', f.owner, frame => f.frames.push(frame), () => true)
    output.consume({ kind: 'compact.status', status: 'compacting' } as never)
    output.consume({ kind: 'turn.completed', reason: cancelled ? 'cancelled' : 'error', native: {} } as never)
    const result = await output.finish(cancelled)
    expect(result).toMatchObject({ completed: false, compacted: false })
    expect(f.calls).toHaveLength(0)
    expect(f.frames.filter(frame => (frame as { state?: string }).state === 'idle').length).toBeGreaterThan(0)
  }
})
