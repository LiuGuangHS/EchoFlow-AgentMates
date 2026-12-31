import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { createSandboxedTestEnvironment, createServerTestSandbox, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { MessageUpdate } from '../services/tools/toolOrchestration.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import type { AssistantMessage, UserMessage } from '../types/message.js'
import type { PermissionDenyDecision } from '../types/permissions.js'

// Load the real query graph after isolating the session and its VCR recordings.
const root = await createServerTestSandbox()
const originalCwd = process.cwd()
const originalEnv = { ...process.env }
const env = createSandboxedTestEnvironment(root, {
  PATH: originalEnv.PATH ?? '',
  NODE_ENV: 'test',
  CLAUDE_CODE_TEST_FIXTURES_ROOT: root,
  VCR_RECORD: '1',
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  ANTHROPIC_API_KEY: 'offline-fixture-key',
  DISABLE_TELEMETRY: '1',
})
afterAll(() => {
  process.chdir(originalCwd)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  removeTestSandbox(root, 'query-tool-ownership')
})
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, env)
process.chdir(root)

const { createToolUseContext, permissionTool } = await import('../../tests/fixtures/toolUseContext.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createAssistantMessage, createUserMessage } = await import('../utils/messages.js')
const { asSystemPrompt } = await import('../utils/systemPromptType.js')
const { withVCR } = await import('../services/vcr.js')
const summaries = await import('../services/toolUseSummary/toolUseSummaryGenerator.js')
const { StreamingToolExecutor } = await import('../services/tools/StreamingToolExecutor.js')
const { FallbackTriggeredError } = await import('../services/api/withRetry.js')
const { runTools } = await import('../services/tools/toolOrchestration.js')
const { query } = await import('../query.js')
const { productionDeps } = await import('./deps.js')
const config = await import('./config.js')

const base: Tool = {
  ...permissionTool({ permissionDecision: { behavior: 'passthrough', message: 'ask' } }),
  mapToolResultToToolResultBlockParam: (data, id) => ({
    type: 'tool_result', tool_use_id: id, content: String(data),
  }),
}
const blocked: PermissionDenyDecision = {
  behavior: 'deny', message: 'blocked', decisionReason: { type: 'mode', mode: 'default' },
}
function block(slot: string): ToolUseBlock {
  return { type: 'tool_use', name: base.name, id: 'reused', input: { slot }, caller: { type: 'direct' } }
}

const allow: CanUseToolFn = async (_tool, input) => ({ behavior: 'allow', updatedInput: input })
function executionMode(streaming: boolean) {
  const settings = config.buildQueryConfig()
  settings.gates.streamingToolExecution = streaming
  return spyOn(config, 'buildQueryConfig').mockReturnValue(settings)
}

test.each([
  { mode: 'serial', parallel: false, split: true, streaming: false },
  { mode: 'parallel', parallel: true, split: true, streaming: false },
  { mode: 'single reply', parallel: true, split: false, streaming: false },
  { mode: 'streaming replay', parallel: true, split: true, streaming: true },
  { mode: 'streaming single reply', parallel: true, split: false, streaming: true },
  { mode: 'serial streaming reply', parallel: false, split: false, streaming: true },
])('$mode calls retain approval and result ownership when tool IDs repeat', async ({ mode, parallel, split, streaming }) => {
  using fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request'))
  using summarize = spyOn(summaries, 'generateToolUseSummary').mockResolvedValue('fixture')
  using gate = executionMode(streaming)
  const prompt = [createUserMessage({ content: 'Replay ' + mode })]
  const blocks = [block('A'), block('B')]
  // Older recordings can contain separate assistant rows with the same tool ID.
  const rows = (split ? blocks.map(item => [item]) : [blocks]).map(content => {
    const row = createAssistantMessage({ content })
    delete row.message.id
    return row
  })
  await withVCR(prompt, async () => rows)
  const releaseFirst = Promise.withResolvers<void>()
  const modifications: unknown[] = []
  const call = mock<Tool['call']>(async input => {
    if (parallel && input.slot === 'A') await releaseFirst.promise
    return {
      data: 'output-' + input.slot,
      contextModifier(context: ToolUseContext) {
        modifications.push(input.slot)
        return context
      },
    }
  })
  const tool: Tool = {
    ...base, call, isConcurrencySafe: () => parallel, isReadOnly: () => parallel,
  }
  const canUseTool = mock<CanUseToolFn>(allow)
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  let inProgress = new Set<string>()
  context.setInProgressToolUseIDs = update => { inProgress = update(inProgress) }
  const issuers: AssistantMessage[] = []
  const receipts: Array<[string, unknown, string | undefined]> = []
  try {
    for await (const event of query({
      messages: prompt, systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
      canUseTool, toolUseContext: context, querySource: 'sdk', maxTurns: 1,
    })) {
      if (event.type === 'assistant') issuers.push(event)
      if (event.type !== 'user' || !Array.isArray(event.message.content)) continue
      for (const item of event.message.content) {
        if (item.type !== 'tool_result') continue
        expect(event).not.toHaveProperty('toolUse')
        // The first call is still awaiting our release when B completes.
        if (parallel && item.content === 'output-B') {
          expect(inProgress.has(item.tool_use_id)).toBe(true)
        }
        receipts.push([item.tool_use_id, item.content, event.sourceToolAssistantUUID])
        releaseFirst.resolve()
      }
    }
  } finally {
    releaseFirst.resolve()
    context.abortController.abort()
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(gate).toHaveBeenCalledTimes(1)
  expect(inProgress.size).toBe(0)
  if (!streaming) expect(modifications).toEqual(['A', 'B'])
  expect(issuers).toHaveLength(rows.length)
  const owners = [issuers[0]!, issuers.at(-1)!] as const
  if (split) expect(owners[0].uuid).not.toBe(owners[1].uuid)
  expect(canUseTool).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenCalledTimes(2)
  for (const [index, owner] of owners.entries()) {
    expect(owner.message.id).toBeUndefined()
    expect(canUseTool.mock.calls[index]?.[3]).toBe(owner)
    expect(canUseTool.mock.calls[index]?.[4]).toBe('reused')
    expect(call.mock.calls[index]?.[3]).toBe(owner)
  }
  const expected: typeof receipts = [
    ['reused', 'output-A', owners[0].uuid],
    ['reused', 'output-B', owners[1].uuid],
  ]
  expect(receipts).toEqual(parallel ? expected.reverse() : expected)
  expect(summarize).toHaveBeenCalledTimes(1)
  expect(summarize.mock.calls[0]?.[0].tools).toEqual([
    { name: tool.name, input: { slot: 'A' }, output: 'output-A' },
    { name: tool.name, input: { slot: 'B' }, output: 'output-B' },
  ])
})

test('an approval for the first issuer cannot authorize the second', async () => {
  const first = block('A')
  const second = block('B')
  const allowed = createAssistantMessage({ content: [first] })
  const denied = createAssistantMessage({ content: [second] })
  const call = mock<Tool['call']>(async () => ({ data: 'accepted' }))
  const tool: Tool = { ...base, call }
  const canUseTool: CanUseToolFn = async (_tool, input, _context, issuer) =>
    issuer === allowed ? { behavior: 'allow', updatedInput: input } : blocked
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const updates = runTools([first, second], [allowed, denied], canUseTool, context)
  const results = await Array.fromAsync(updates)
  expect(call).toHaveBeenCalledTimes(1)
  expect(call.mock.calls[0]?.[3]).toBe(allowed)
  expect(results.at(-1)?.message).toMatchObject({
    sourceToolAssistantUUID: denied.uuid,
    message: { content: [{ type: 'tool_result', tool_use_id: 'reused', is_error: true, content: 'blocked' }] },
  })
})

test.each(['alone', 'mixed'])('resumed approval can edit the only matching tool block (%s)', async mode => {
  const original = block('original')
  const content = mode === 'alone' ? [original] : [
    { ...original, name: 'Other' }, { ...original, id: 'other' }, original,
  ]
  const owner = createAssistantMessage({ content })
  const edited = { ...original, input: { slot: 'edited' } }
  const deny = mock<CanUseToolFn>(async () => blocked)
  const context = createToolUseContext(getDefaultAppState(), { tools: [base] })
  const results = await Array.fromAsync(runTools([edited], [owner], deny, context))
  expect(deny).toHaveBeenCalledTimes(1)
  expect(deny.mock.calls[0]?.[1]).toEqual(edited.input)
  expect(deny.mock.calls[0]?.[3]).toBe(owner)
  expect(results[0]?.message).toMatchObject({ sourceToolAssistantUUID: owner.uuid })
})

test.each(['split', 'same reply'])('ambiguous copies cannot start a partial batch (%s)', async mode => {
  const first = block('A')
  const content = [first, block('B')]
  const owners = mode === 'split'
    ? content.map(item => createAssistantMessage({ content: [item] }))
    : [createAssistantMessage({ content })]
  const canUseTool = mock<CanUseToolFn>(async () => { throw new Error('Unexpected permission request') })
  const context = createToolUseContext(getDefaultAppState(), { tools: [base] })
  const updates = runTools([first, block('edited')], owners, canUseTool, context)
  await expect(Array.fromAsync(updates)).rejects.toThrow('Cannot identify the assistant')
  expect(canUseTool).not.toHaveBeenCalled()
})

test.each(['same block', 'original and edit', 'two edits'])('one issued call cannot start twice in a batch (%s)', async mode => {
  const original = block('original')
  const owner = createAssistantMessage({ content: [original] })
  const first = mode === 'two edits' ? block('changed') : original
  const next = mode === 'same block' ? original : block('edited')
  const canUseTool = mock<CanUseToolFn>(async () => blocked)
  const context = createToolUseContext(getDefaultAppState(), { tools: [base] })
  const updates = runTools([first, next], [owner], canUseTool, context)
  await expect(Array.fromAsync(updates)).rejects.toThrow('Cannot identify the assistant')
  expect(canUseTool).not.toHaveBeenCalled()
})

test('a replay of the same streaming block keeps the first approval and receipt', async () => {
  const original = block('first')
  const owner = createAssistantMessage({ content: [original] })
  const call = mock<Tool['call']>(async () => ({ data: 'accepted' }))
  const tool: Tool = { ...base, call }
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const canUseTool = mock<CanUseToolFn>(allow)
  const executor = new StreamingToolExecutor([tool], canUseTool, context)
  executor.addTool(original, owner)
  executor.addTool(original, owner)
  const results = await Array.fromAsync(executor.getRemainingResults())
  executor.addTool(original, owner)
  expect(await Array.fromAsync(executor.getRemainingResults())).toEqual([])
  expect(results).toHaveLength(1)
  expect(results[0]?.message).toMatchObject({ sourceToolAssistantUUID: owner.uuid })
  expect(canUseTool).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(1)
})

function streamingQuery(
  toolUseContext: ToolUseContext,
  callModel: ReturnType<typeof productionDeps>['callModel'],
  maxTurns = 1,
) {
  return query({
    messages: [createUserMessage({ content: 'streaming fixture' })],
    systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
    canUseTool: allow, toolUseContext, querySource: 'sdk', maxTurns, fallbackModel: 'alternate',
    deps: { ...productionDeps(), callModel },
  })
}

test('early and final receipts keep their own output and original summary IDs', async () => {
  using gate = executionMode(true)
  using summarize = spyOn(summaries, 'generateToolUseSummary').mockResolvedValue('fixture')
  using drain = spyOn(StreamingToolExecutor.prototype, 'getRemainingResults')
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const tool: Tool = {
    ...base,
    async call({ slot }) {
      if (slot === 'B') await release.promise
      return {
        data: 'output-' + slot,
        contextModifier(context: ToolUseContext) {
          ready.resolve()
          return context
        },
      }
    },
  }
  const owner = createAssistantMessage({ content: [block('A'), block('B')] })
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const receipts: unknown[] = []
  const summariesSeen: string[][] = []
  let turn = 0
  const events = streamingQuery(context, async function* () {
    if (++turn === 1) {
      yield owner
      await ready.promise
    }
    yield createAssistantMessage({ content: 'done' })
  }, 2)
  try {
    for await (const event of events) {
      if (event.type === 'tool_use_summary') summariesSeen.push(event.precedingToolUseIds)
      if (event.type !== 'user' || event.sourceToolAssistantUUID !== owner.uuid) continue
      receipts.push(event.toolUseResult)
      if (receipts.length === 1) {
        expect(drain).not.toHaveBeenCalled()
        release.resolve()
      }
    }
  } finally {
    release.resolve()
    context.abortController.abort()
  }
  expect(gate).toHaveBeenCalledTimes(1)
  expect(receipts).toEqual(['output-A', 'output-B'])
  expect(summarize.mock.calls[0]?.[0].tools.map(tool => tool.output)).toEqual(['output-A', 'output-B'])
  expect(summariesSeen).toEqual([['reused', 'reused']])
})

test.each(['model', 'stream'])('%s fallback closes only its own outstanding blocks', async mode => {
  using gate = executionMode(true)
  using summarize = spyOn(summaries, 'generateToolUseSummary').mockResolvedValue('fixture')
  const unknown = { ...block('missing'), name: 'UnavailableTool' }
  const old = createAssistantMessage({ content: [unknown, block('waiting')] })
  const replacement = createAssistantMessage({ content: [block('new')] })
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const call = mock<Tool['call']>(async input => {
    if (input.slot === 'waiting') {
      ready.resolve()
      await release.promise
    }
    return { data: 'output-' + input.slot }
  })
  const context = createToolUseContext(getDefaultAppState(), { tools: [{ ...base, call }] })
  let attempt = 0
  const events = streamingQuery(context, async function* ({ options }) {
    if (++attempt === 1) {
      yield old
      await ready.promise
      if (mode === 'model') throw new FallbackTriggeredError('fixture-model', 'alternate')
      options.onStreamingFallback?.()
    }
    yield replacement
  })
  const receipts: Array<[string | undefined, unknown]> = []
  const tombstones: string[] = []
  try {
    for await (const event of events) {
      if (event.type === 'user') receipts.push([event.sourceToolAssistantUUID, event.toolUseResult])
      if (event.type === 'tombstone') tombstones.push(event.message.uuid)
    }
  } finally {
    release.resolve()
  }
  expect(gate).toHaveBeenCalledTimes(1)
  expect(tombstones).toEqual(mode === 'stream' ? [old.uuid] : [])
  const expected: typeof receipts = [[old.uuid, 'Error: No such tool available: UnavailableTool']]
  if (mode === 'model') expected.push([old.uuid, 'Model fallback triggered'])
  expected.push([replacement.uuid, 'output-new'])
  expect(receipts).toEqual(expected)
  expect(summarize.mock.calls[0]?.[0].tools).toEqual([
    { name: base.name, input: { slot: 'new' }, output: 'output-new' },
  ])
  expect(call.mock.calls[0]?.[1].abortController.signal.aborted).toBe(true)
  expect(call.mock.calls[1]?.[1].abortController.signal.aborted).toBe(false)
  expect(context.abortController.signal.aborted).toBe(false)
})

test('StreamingToolExecutor keeps live progress through early errors and releases only its own work', async () => {
  const running = block('A')
  const unknown = { ...block('B'), name: 'UnavailableTool' }
  const peer = block('peer')
  const queued = block('queued')
  const owner = createAssistantMessage({ content: [running, unknown, peer, queued] })
  const release = Promise.withResolvers<void>()
  const call = mock<Tool['call']>(async (input, _context, _check, _owner, progress) => {
    if (input.slot === 'peer') return { data: 'peer' }
    progress?.({ toolUseID: 'child', data: { type: 'query_update', query: 'waiting' } })
    await release.promise
    return { data: 'late' }
  })
  const tool: Tool = {
    ...base, call, isConcurrencySafe: input => input.slot !== 'queued', interruptBehavior: () => 'cancel',
  }
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  let ids = new Set(['unrelated'])
  let interruptible = false
  context.setInProgressToolUseIDs = update => { ids = update(ids) }
  context.setHasInterruptibleToolInProgress = value => { interruptible = value }
  const executor = new StreamingToolExecutor([tool], allow, context)
  executor.addTool(running, owner)
  executor.addTool(unknown, owner)
  executor.addTool(peer, owner)
  executor.addTool(queued, owner)
  try {
    const early = [...executor.getCompletedResults()]
    expect(ids.has(running.id)).toBe(true)
    expect(early).toHaveLength(1)
    expect(early[0]?.toolUse).toBe(unknown)
    expect([...executor.getCompletedResults()]).toHaveLength(0)
    const drain = executor.getRemainingResults()
    const updates: MessageUpdate[] = []
    for (const result of [await drain.next(), await drain.next()]) {
      if (result.done === true) throw new Error('Missing progress or peer receipt')
      updates.push(result.value)
    }
    const progress = updates.find(update => update.message?.type === 'progress')
    expect(progress?.toolUse).toBe(running)
    expect(progress?.message).toMatchObject({ type: 'progress', parentToolUseID: running.id })
    expect(updates.find(update => update.message?.type === 'user')?.toolUse).toBe(peer)
    const waiting = drain.next()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(ids.has(running.id)).toBe(true)
    expect(interruptible).toBe(true)
    executor.discard()
    expect((await waiting).done).toBe(true)
    expect(ids).toEqual(new Set(['unrelated']))
    expect(interruptible).toBe(false)
    expect(context.abortController.signal.aborted).toBe(false)
    expect(call.mock.calls[0]?.[1].abortController.signal.aborted).toBe(true)
    expect(call.mock.calls[1]?.[1].abortController.signal.aborted).toBe(false)
    // A replacement attempt can already own the same wire ID.
    ids.add(running.id)
    interruptible = true
    release.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    executor.discard()
    expect([...executor.getCompletedResults()]).toHaveLength(0)
    expect(ids.has(running.id)).toBe(true)
    expect(interruptible).toBe(true)
    expect(call).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    executor.discard()
  }
})

test('closing query during model streaming releases an unfinished tool without aborting the parent', async () => {
  using gate = executionMode(true)
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const call = mock<Tool['call']>(async () => {
    ready.resolve()
    await release.promise
    return { data: 'late' }
  })
  const context = createToolUseContext(getDefaultAppState(), { tools: [{ ...base, call }] })
  let ids = new Set(['other'])
  context.setInProgressToolUseIDs = update => { ids = update(ids) }
  const tail = createAssistantMessage({ content: 'tail' })
  const events = streamingQuery(context, async function* () {
    yield createAssistantMessage({ content: [block('pending')] })
    await ready.promise
    yield tail
  })
  try {
    for await (const event of events) {
      if (event === tail) break
    }
    expect(gate).toHaveBeenCalledTimes(1)
    expect(ids).toEqual(new Set(['other']))
    expect(context.abortController.signal.aborted).toBe(false)
    expect(call.mock.calls[0]?.[1].abortController.signal.aborted).toBe(true)
  } finally {
    release.resolve()
  }
})

test.each(['before dispatch', 'after early error'])('interrupt %s closes each original block once', async mode => {
  using gate = executionMode(true)
  using summarize = spyOn(summaries, 'generateToolUseSummary').mockResolvedValue('unexpected')
  const call = mock<Tool['call']>(async () => ({ data: 'late' }))
  const context = createToolUseContext(getDefaultAppState(), { tools: [{ ...base, call }] })
  const missing = { ...block('missing'), name: 'UnavailableTool' }
  const owner = createAssistantMessage({ content: [missing, block('A')] })
  const events = streamingQuery(context, async function* () { yield owner })
  const receipts: UserMessage[] = []
  for await (const event of events) {
    if (mode === 'before dispatch' && event === owner) context.abortController.abort()
    if (event.type !== 'user' || event.sourceToolAssistantUUID !== owner.uuid) continue
    receipts.push(event)
    if (mode === 'after early error') context.abortController.abort()
  }
  expect(gate).toHaveBeenCalledTimes(1)
  expect(receipts).toHaveLength(2)
  for (const receipt of receipts) {
    expect(receipt.message.content).toMatchObject([{ type: 'tool_result', tool_use_id: 'reused', is_error: true }])
  }
  if (mode === 'before dispatch') expect(call).not.toHaveBeenCalled()
  else expect(receipts[0]?.toolUseResult).toBe('Error: No such tool available: UnavailableTool')
  expect(summarize).not.toHaveBeenCalled()
})

test('a buffered error waits behind a serial tool without starving its completion', async () => {
  const first = block('A')
  const second = { ...block('B'), name: 'UnavailableTool' }
  const owner = createAssistantMessage({ content: [first, second] })
  let polledWhileWaiting = false
  const tool: Tool = {
    ...base,
    async call() {
      await new Promise<void>(resolve => setImmediate(resolve))
      polledWhileWaiting = false
      return { data: 'finished' }
    },
  }
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const executor = new StreamingToolExecutor([tool], allow, context)
  // A busy loop here would also prevent the test timeout from firing.
  const poll = executor.getCompletedResults.bind(executor)
  using reads = spyOn(executor, 'getCompletedResults').mockImplementation(function* () {
    if (polledWhileWaiting) throw new Error('Polling while the serial tool is blocked')
    polledWhileWaiting = true
    yield* poll()
  })
  executor.addTool(first, owner)
  executor.addTool(second, owner)
  const updates = await Array.fromAsync(executor.getRemainingResults())
  expect(reads).toHaveBeenCalled()
  expect(updates.map(update => update.toolUse)).toEqual([first, second])
})

test.each(['external approval', 'approved hook rule check'])('%s returned after discard cannot start the abandoned tool', async phase => {
  const pending = block('waiting')
  const owner = createAssistantMessage({ content: [pending] })
  const ready = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const call = mock<Tool['call']>(async () => ({ data: 'late' }))
  const hook = phase === 'approved hook rule check'
  using pre = spyOn(await import('../utils/hooks.js'), 'executePreToolHooks')
    .mockImplementation(async function* () {
      if (hook) yield { permissionBehavior: 'allow' as const }
    })
  const waitForApproval = async () => {
    ready.resolve()
    await resume.promise
  }
  const tool: Tool = {
    ...base,
    call,
    async checkPermissions() {
      await waitForApproval()
      return { behavior: 'passthrough', message: 'ask' }
    },
  }
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const delayed = mock<CanUseToolFn>(async (_tool, input) => {
    await waitForApproval()
    return { behavior: 'allow', updatedInput: input }
  })
  const executor = new StreamingToolExecutor([tool], delayed, context)
  executor.addTool(pending, owner)
  await ready.promise
  executor.discard()
  resume.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(pre).toHaveBeenCalledTimes(1)
  expect(delayed).toHaveBeenCalledTimes(hook ? 0 : 1)
  expect(context.abortController.signal.aborted).toBe(false)
  expect(call).not.toHaveBeenCalled()
})
