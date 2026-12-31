import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { SDKControlResponse } from '../entrypoints/sdk/controlTypes.js'
import type { PermissionResult } from '../entrypoints/sdk/coreTypes.js'
import type { Tool } from '../Tool.js'
import { asSessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import { isToolResultBlock } from '../utils/messagePredicates.js'
import { streamJsonOptions, unexpectedToolCall } from './__tests__/headlessFixtures.js'

const home = mkdtempSync(join(tmpdir(), 'orphaned-permission-'))
const previousEnv = { ...process.env }
const macros = globalThis as { MACRO?: unknown }
const previousMacro = macros.MACRO
macros.MACRO = { VERSION: 'fixture', BUILD_TIME: 'fixture' }
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(home, {
  PATH: previousEnv.PATH ?? '',
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
}, previousEnv))

const { handleOrphanedPermissionResponse, __runHeadlessStreamingForTests } = await import('./print.js')
const { StructuredIO } = await import('./structuredIO.js')
const { Stream } = await import('../utils/stream.js')
const {
  getIsInteractive, getSessionId, getSessionProjectDir, setIsInteractive, switchSession,
} = await import('../bootstrap/state.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { getCommandQueue, resetCommandQueue, subscribeToCommandQueue } = await import('../utils/messageQueueManager.js')
const {
  createAssistantMessage, createCompactBoundaryMessage, createUserMessage, normalizeMessages,
} = await import('../utils/messages.js')
const { findUnresolvedToolUse, getTranscriptPath } = await import('../utils/sessionStorage.js')
const { SKIP_PRECOMPACT_THRESHOLD } = await import('../utils/sessionStoragePortable.js')
const { permissionTool } = await import('../../tests/fixtures/toolUseContext.js')
const query = await import('../query.js')
const originalSession = getSessionId()
const originalDir = getSessionProjectDir()
const wasInteractive = getIsInteractive()
setIsInteractive(false)

beforeEach(() => {
  switchSession(asSessionId(crypto.randomUUID()), home)
  resetCommandQueue()
})

afterEach(() => {
  resetCommandQueue()
  switchSession(originalSession, originalDir)
})

afterAll(() => {
  setIsInteractive(wasInteractive)
  if (previousMacro === undefined) delete macros.MACRO
  else macros.MACRO = previousMacro
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, previousEnv)
  rmSync(home, { recursive: true, force: true })
})

const toolUseID = 'permission-read'
const toolName = 'FixtureLookup'
const decision = { behavior: 'allow', toolUseID, updatedInput: { value: 'approved' } } satisfies PermissionResult

function response(requestId: string, permission: PermissionResult = decision): SDKControlResponse {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: permission },
  }
}

function call(...values: string[]) {
  return createAssistantMessage({
    content: values.map(value => ({
      type: 'tool_use' as const, id: toolUseID, name: toolName, input: { value },
    })),
  })
}

function result() {
  return createUserMessage({ content: [{ type: 'tool_result', tool_use_id: toolUseID, content: 'done' }] })
}

type HistoryRow = { uuid: string; parentUuid?: string | null }

function transcript(...rows: HistoryRow[]) {
  const file = getTranscriptPath()
  const bytes = rows.map((row, index) => JSON.stringify({
    parentUuid: rows[index - 1]?.uuid ?? null, isSidechain: false, sessionId: getSessionId(),
    ...row, timestamp: new Date(1_700_000_000_000 + index).toISOString(),
  })).join('\n') + '\n'
  writeFileSync(file, bytes)
  return { file, bytes }
}

function receiver() {
  const handledToolUseIds = new Set<string>()
  const onEnqueued = mock(() => {})
  const receive = (id: string) => handleOrphanedPermissionResponse({
    message: response(id), setAppState: () => {}, handledToolUseIds, onEnqueued,
  })
  return { receive, onEnqueued, handledToolUseIds }
}

test.each<[string, () => HistoryRow[]]>([
  ['two pending messages', () => [call('first'), call('second')]],
  ['two blocks in one message', () => [call('first', 'second')]],
  ['an overwritten message UUID', () => {
    const earlier = call('earlier')
    return [earlier, { ...call('later'), uuid: earlier.uuid, parentUuid: null }]
  }],
  ['already resolved', () => [call('first'), result()]],
  ['reuse after resolution', () => [call('first'), result(), call('second')]],
  ['foreign session', () => [{ ...call('foreign'), sessionId: crypto.randomUUID() }]],
  ['missing session stamp', () => [{ ...call('unknown'), sessionId: undefined }]],
  ['missing issuer UUID', () => [{ ...call('unknown'), uuid: '' }]],
  ['sidechain', () => [{ ...call('worker'), isSidechain: true }]],
  ['agent-owned record', () => [{ ...call('worker'), agentId: 'worker' }]],
  ['nested SDK call', () => [{ ...call('worker'), parent_tool_use_id: 'spawn' }]],
  ['nested internal call', () => [{ ...call('worker'), parentToolUseID: 'spawn' }]],
  ['inherited fork', () => [{
    ...call('parent'), forkedFrom: { sessionId: crypto.randomUUID(), messageUuid: crypto.randomUUID() },
  }]],
])('orphaned approval rejects %s', async (_label, rows) => {
  const { file, bytes } = transcript(...rows())
  const { receive, onEnqueued, handledToolUseIds } = receiver()
  expect(await receive('late')).toBe(false)
  expect(onEnqueued).not.toHaveBeenCalled()
  expect(handledToolUseIds.size).toBe(0)
  expect(getCommandQueue()).toEqual([])
  expect(readFileSync(file, 'utf8')).toBe(bytes)
})

test('a compacted result still prevents approval of a later call with the same ID', async () => {
  const latest = call('again')
  const boundary = createCompactBoundaryMessage('auto', 1000)
  boundary.compactMetadata.preservedSegment = {
    headUuid: latest.uuid, tailUuid: latest.uuid, anchorUuid: boundary.uuid,
  }
  transcript(call('first'), result(), latest, { ...boundary, parentUuid: null })
  expect(await findUnresolvedToolUse(toolUseID)).toBeNull()
})

test('the large-history filter cannot hide an earlier use and result with the same ID', async () => {
  const prompt = createUserMessage({ content: 'start' })
  const earlier = call('first')
  const latest = { ...call('again'), parentUuid: prompt.uuid }
  transcript(prompt, earlier, result(), createUserMessage({ content: 'x'.repeat(SKIP_PRECOMPACT_THRESHOLD) }), latest)
  expect(await findUnresolvedToolUse(toolUseID)).toBeNull()
})

test('an incomplete result record leaves consumption unknown', async () => {
  const { file, bytes } = transcript(call('original'))
  writeFileSync(file, bytes + JSON.stringify(result()).slice(0, -1))
  expect(await findUnresolvedToolUse(toolUseID)).toBeNull()
})

test('a successful control response without a permission decision cannot consume the tool ID', async () => {
  transcript(call('original'))
  const handledToolUseIds = new Set<string>()
  const message: SDKControlResponse = {
    type: 'control_response',
    response: { subtype: 'success', request_id: 'other-control', response: { toolUseID } },
  }
  expect(await handleOrphanedPermissionResponse({
    message, setAppState: () => {}, handledToolUseIds,
  })).toBe(false)
  expect(handledToolUseIds.size).toBe(0)
  expect(getCommandQueue()).toEqual([])
})

test('two concurrent late approvals schedule the same tool only once', async () => {
  const owner = call('original')
  transcript(owner)
  const { receive, onEnqueued, handledToolUseIds } = receiver()
  const accepted = await Promise.all([receive('first'), receive('second')])
  expect(accepted.filter(Boolean)).toHaveLength(1)
  expect(await receive('retry')).toBe(false)
  expect(onEnqueued).toHaveBeenCalledTimes(1)
  expect(handledToolUseIds).toEqual(new Set([toolUseID]))
  expect(getCommandQueue()).toHaveLength(1)
  expect(getCommandQueue()).toMatchObject([{
    mode: 'orphaned-permission',
    orphanedPermission: { permissionResult: decision, assistantMessage: { uuid: owner.uuid } },
  }])
})

test.each([false, true])('switching sessions during lookup invalidates the response (switch back=%p)', async back => {
  const session = getSessionId()
  transcript(call('old'))
  const { receive, onEnqueued } = receiver()
  const pending = receive('old-response')
  switchSession(asSessionId(crypto.randomUUID()), home)
  transcript(call('new'))
  if (back) switchSession(session, home)
  expect(await pending).toBe(false)
  expect(onEnqueued).not.toHaveBeenCalled()
  expect(getCommandQueue()).toEqual([])
})

async function runApproval(history: Message[] = [], permission: PermissionResult = decision) {
  const execute = mock<Tool['call']>(async () => ({ data: 'completed' }))
  const tool: Tool = {
    ...permissionTool({ name: toolName, permissionDecision: { behavior: 'passthrough', message: 'ask' } }),
    call: execute,
    mapToolResultToToolResultBlockParam: (data, id) => ({ type: 'tool_result', tool_use_id: id, content: String(data) }),
  }
  using model = spyOn(query, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'fixture reply' })
    return { reason: 'completed' } as const
  })
  let state = getDefaultAppState()
  const input = new Stream<string>()
  const output = __runHeadlessStreamingForTests(
    new StructuredIO(input), [], [], [tool], history, unexpectedToolCall, {},
    () => state, update => { state = update(state) }, [],
    { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
  )
  input.enqueue(JSON.stringify(response('first', permission)) + '\n')
  input.enqueue(JSON.stringify(response('duplicate', permission)) + '\n')
  input.done()
  const results: unknown[] = []
  for await (const frame of output) {
    if (frame.type !== 'user') continue
    const { message } = frame
    if (!message || typeof message !== 'object' || !('content' in message)) {
      throw new Error('Expected a user message with content')
    }
    if (Array.isArray(message.content) && message.content.some(isToolResultBlock)) {
      results.push(...message.content)
    }
  }
  return {
    executed: execute.mock.calls.map(([input]) => input),
    results,
    modelCalls: model.mock.calls.length,
  }
}

test('an unambiguous SDK permission executes the approved input once through the CLI', async () => {
  transcript(call('original'))
  const outcome = await runApproval()
  expect(outcome.executed).toEqual([decision.updatedInput])
  expect(outcome.results).toMatchObject([{ tool_use_id: toolUseID, content: 'completed' }])
  expect(outcome.modelCalls).toBe(1)
})

test('an allow without edits uses the unique matching block in a parallel response', async () => {
  const owner = call('original')
  owner.message.content.unshift({ type: 'tool_use', id: 'another', name: toolName, input: { value: 'other' } })
  transcript(owner)
  const outcome = await runApproval(normalizeMessages([owner]), { behavior: 'allow', toolUseID })
  expect(outcome.executed).toEqual([{ value: 'original' }])
  expect(outcome.results).toMatchObject([{ tool_use_id: toolUseID, content: 'completed' }])
})

test('an SDK denial returns one error result without calling the tool', async () => {
  transcript(call('original'))
  const outcome = await runApproval([], { behavior: 'deny', message: 'declined', toolUseID })
  expect(outcome.executed).toEqual([])
  expect(outcome.results).toMatchObject([{ tool_use_id: toolUseID, is_error: true }])
})

test.each(['allow', 'deny'] as const)('a replayed %s delivers image feedback once alongside the tool result', async behavior => {
  transcript(call('original'))
  const contentBlocks = [
    { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/webp' as const, data: 'aGVsbG8=' } },
    { type: 'text' as const, text: '[Image source: feedback.webp]' },
  ]
  const outcome = await runApproval([], behavior === 'allow'
    ? { ...decision, contentBlocks }
    : { behavior, toolUseID, message: 'declined', contentBlocks })
  expect(outcome.executed).toEqual(behavior === 'allow' ? [decision.updatedInput] : [])
  expect(outcome.results).toMatchObject([
    {
      type: 'tool_result', tool_use_id: toolUseID,
      ...(behavior === 'allow' ? { content: 'completed' } : { is_error: true, content: 'declined' }),
    },
    ...contentBlocks,
  ])
  expect(outcome.modelCalls).toBe(1)
})

test('a result in the live conversation closes the call before the transcript flush', async () => {
  const owner = call('original')
  transcript(owner)
  const outcome = await runApproval([owner, result()])
  expect(outcome).toEqual({ executed: [], results: [], modelCalls: 0 })
})

test('a different pending owner in memory cannot consume a late approval for the disk ID', async () => {
  transcript(call('original'))
  const outcome = await runApproval([call('new')])
  expect(outcome).toEqual({ executed: [], results: [], modelCalls: 0 })
})

test('an inherited live copy cannot authorize an otherwise identical call', async () => {
  const owner = call('original')
  transcript(owner)
  const inherited = { ...owner, sessionId: crypto.randomUUID() }
  const outcome = await runApproval([inherited])
  expect(outcome).toEqual({ executed: [], results: [], modelCalls: 0 })
})

test.each(['switch', 'switch back', 'resolve'] as const)('late approval is invalidated before execution on %s', async change => {
  const owner = call('original')
  const session = getSessionId()
  transcript(owner)
  const changed = mock(() => {
    if (change === 'resolve') {
      transcript(owner, result())
    } else {
      switchSession(asSessionId(crypto.randomUUID()), home)
      transcript(call('new session'))
      if (change === 'switch back') switchSession(session, home)
    }
  })
  const unsubscribe = subscribeToCommandQueue(() => {
    if (getCommandQueue().some(command => command.mode === 'orphaned-permission')) changed()
  })
  try {
    const outcome = await runApproval()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ executed: [], results: [], modelCalls: 0 })
  } finally {
    unsubscribe()
  }
})
