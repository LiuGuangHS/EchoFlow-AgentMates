import { afterAll, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { PLAN_EXECUTION_CONTINUE_MESSAGE } from '../constants/messages.js'
import { asSessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import { streamJsonOptions, unexpectedToolCall } from './__tests__/headlessFixtures.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import type { ToolUseContext } from '../Tool.js'

const home = mkdtempSync(join(tmpdir(), 'peer-control-'))
const originalEnv = { ...process.env }
const macros = globalThis as { MACRO?: unknown }
const previousMacro = macros.MACRO
macros.MACRO = { VERSION: 'fixture', BUILD_TIME: 'fixture' }
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(home, {
  CLAUDE_CODE_SIMPLE: '1', ECHOFLOW_SESSION_ID: 'fixture-session', CLAUDE_CODE_EAGER_FLUSH: '1',
}, originalEnv))
const { __runHeadlessStreamingForTests } = await import('./print.js')
const { StructuredIO } = await import('./structuredIO.js')
const { Stream } = await import('../utils/stream.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const queue = await import('../utils/messageQueueManager.js')
const { clearCommandQueue, getCommandQueue } = queue
const { SDKSessionMessageReceiptSchema } = await import('../entrypoints/sdk/controlSchemas.js')
const { isPendingSessionMessage, sessionMessageInputSchema, sessionMessageUuid } = await import('../utils/sessionMessageInbox.js')
const refresh = await import('./computerUseMcpRefresh.js')
const queryModule = await import('../query.js')
const queryContext = await import('../utils/queryContext.js')
const inputProcessing = await import('../utils/processUserInput/processUserInput.js')
const storage = await import('../utils/sessionStorage.js')
const { parseJSONL } = await import('../utils/json.js')
const { createAssistantMessage, createUserMessage } = await import('../utils/messages.js')
const { deserializeMessagesWithInterruptDetection } = await import('../utils/conversationRecovery.js')
const {
  setIsInteractive, getIsInteractive, getSessionId, getSessionProjectDir, switchSession,
} = await import('../bootstrap/state.js')
const wasInteractive = getIsInteractive()
setIsInteractive(false)
afterAll(() => {
  clearCommandQueue()
  setIsInteractive(wasInteractive)
  if (previousMacro === undefined) delete macros.MACRO
  else macros.MACRO = previousMacro
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  rmSync(home, { recursive: true, force: true })
})

const peer = { subtype: 'enqueue_session_message', message_id: 'stop-queued', sender_session_id: 'peer', text: 'pending work' }

function streamWithHistory(input: AsyncIterable<string>, history: Message[], inboxHistoryPath?: string) {
  let state = getDefaultAppState()
  const restored = deserializeMessagesWithInterruptDetection(history)
  return __runHeadlessStreamingForTests(
    new StructuredIO(input), [], [], [], restored.messages, unexpectedToolCall,
    {}, () => state, update => { state = update(state) }, [],
    { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
    restored.turnInterruptionState,
    inboxHistoryPath,
  )
}

async function resumedQueue(history: Message[], flag: string) {
  const saved = process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
  const input = new Stream<string>()
  clearCommandQueue()
  try {
    process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = flag
    const output = streamWithHistory(input, history)
    // Inspect the actual queue before initialize would start the model.
    const queued = [...getCommandQueue()]
    clearCommandQueue()
    input.done()
    for await (const frame of output) expect(frame.type).not.toBe('result')
    return queued
  } finally {
    input.done()
    clearCommandQueue()
    if (saved === undefined) delete process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
    else process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = saved
  }
}

test.each([true, false])('SDK plan execution source survives the first transcript write (%j)', async planExecution => {
  clearCommandQueue()
  const input = new Stream<string>()
  const uuid = crypto.randomUUID()
  let firstWrite: Message[] | undefined
  const record = spyOn(storage, 'recordTranscript').mockImplementation(async messages => {
    firstWrite ??= JSON.parse(JSON.stringify(messages))
    return null
  })
  const query = spyOn(queryModule, 'query').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'fixture reply' })
    return { reason: 'completed' } as const
  })
  try {
    const output = streamWithHistory(input, [])
    input.enqueue(JSON.stringify({
      type: 'user', uuid, planExecution, session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: PLAN_EXECUTION_CONTINUE_MESSAGE }] },
    }) + '\n')
    input.done()
    for await (const frame of output) {
      if (frame.type === 'result') expect(frame.is_error).toBe(false)
    }
    expect(query).toHaveBeenCalledTimes(1)
    const user = firstWrite?.find(m => m.type === 'user' && m.uuid === uuid)
    expect(user).toMatchObject({
      origin: planExecution ? { kind: 'channel', server: 'plan-execution' } : { kind: 'human' },
    })
    expect(user?.isMeta).not.toBe(true)
    const restored = deserializeMessagesWithInterruptDetection(firstWrite!)
    expect(restored.turnInterruptionState.kind).toBe(planExecution ? 'none' : 'interrupted_prompt')
    const queued = await resumedQueue(firstWrite!, '1')
    expect(queued.map(command => command.origin)).toEqual(planExecution ? [] : [{ kind: 'human' }])
  } finally {
    input.done()
    clearCommandQueue()
    query.mockRestore()
    record.mockRestore()
  }
})

test.each(['0', '1'])('interrupted turn launch flag %s controls ordinary prompt requeue', async flag => {
  const queued = await resumedQueue([createUserMessage({ content: 'ordinary input' })], flag)
  expect(queued.map(command => command.value)).toEqual(flag === '1' ? ['ordinary input'] : [])
})

test('headless interrupt removes pending peer work and allows an explicit fresh redelivery', async () => {
  clearCommandQueue()
  const input = new Stream<string>()
  let state = getDefaultAppState()
  const output = __runHeadlessStreamingForTests(
    new StructuredIO(input), [], [], [], [],
    async () => { throw new Error('A session control must not invoke tools') },
    {}, () => state, update => { state = update(state) }, [],
    streamJsonOptions,
  )
  const iterator = output[Symbol.asyncIterator]()
  async function request(id: string, request: unknown) {
    input.enqueue(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n')
    while (true) {
      const item = await iterator.next()
      if (item.done === true) throw new Error('Missing control response')
      if (item.value.type === 'control_response') return item.value.response
    }
  }
  try {
    expect(await request('enqueue', peer)).toMatchObject({
      subtype: 'success', response: { status: 'queued', duplicate: false },
    })
    expect(await request('future', { subtype: 'future_command', extra: true })).toMatchObject({
      request_id: 'future', subtype: 'error', error: 'Unsupported control request subtype: future_command',
    })
    expect(await request('malformed', { subtype: 'end_session', reason: 42 })).toMatchObject({
      request_id: 'malformed', subtype: 'error', error: 'Invalid control request',
    })
    expect(await request('proactive', { subtype: 'set_proactive', enabled: true })).toMatchObject({
      request_id: 'proactive', subtype: 'error', error: 'Unsupported control request subtype: set_proactive',
    })
    expect(getCommandQueue()).toHaveLength(1)
    expect((await request('interrupt', { subtype: 'interrupt' })).subtype).toBe('success')
    expect(getCommandQueue()).toHaveLength(0)
    expect(await request('redeliver', peer)).toMatchObject({
      subtype: 'success', response: { status: 'queued', duplicate: false },
    })
    expect((await request('end', { subtype: 'end_session' })).subtype).toBe('success')
    expect(getCommandQueue()).toHaveLength(0)
  } finally {
    input.done()
    await iterator.return?.()
    clearCommandQueue()
  }
})

function consumedReceipts(transcript: string) {
  // The history reader rejects an incomplete final line, even if its JSON parses.
  expect(transcript.endsWith('\n')).toBe(true)
  return parseJSONL<Record<string, unknown>>(transcript)
    .filter(row => row.type === 'queue-operation' && row.operation === 'consumed')
}

async function* fixtureReply() {
  yield createAssistantMessage({ content: 'fixture reply' })
  return { reason: 'completed' } as const
}

const coldRetryTest = 'cold CLI deduplicates an interrupted delivery from its receipt alone'
const coldSession = originalEnv.TEST_COLD_INBOX_SESSION
if (coldSession) {
  test(coldRetryTest, async () => {
    switchSession(asSessionId(coldSession), process.cwd())
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    using enqueue = spyOn(queue, 'enqueue')
    using query = spyOn(queryModule, 'query').mockImplementation(fixtureReply)
    const input = new Stream<string>()
    const output = streamWithHistory(input, [], storage.getTranscriptPath())
    const request: { message_id: string } = JSON.parse(originalEnv.TEST_COLD_INBOX_REQUEST!)
    input.enqueue(JSON.stringify({ type: 'control_request', request_id: 'cold', request }) + '\n')
    input.done()
    const frames = await Array.fromAsync(output)
    expect({ enqueues: enqueue.mock.calls.length, queries: query.mock.calls.length })
      .toEqual({ enqueues: 0, queries: 0 })
    expect(frames).toEqual([{
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'cold',
        response: { message_id: request.message_id, status: 'consumed', duplicate: true },
      },
    }])
  })
}

function checkColdRetry(receipt: Record<string, unknown>, request: { message_id: string }) {
  // Exclude the original user row and UUID cache, either of which could mask a lost receipt.
  const dir = mkdtempSync(join(home, 'cold-'))
  const path = join(dir, `${getSessionId()}.jsonl`)
  const transcript = JSON.stringify(receipt) + '\n'
  writeFileSync(path, transcript)
  const child = Bun.spawnSync([
    process.execPath, '--no-env-file', '--no-install', 'test', '--max-concurrency=1', '--timeout=20000',
    '--preload', join(import.meta.dir, '../../preload.ts'), '-t', coldRetryTest, import.meta.path,
  ], {
    cwd: dir,
    env: createSandboxedTestEnvironment(dir, {
      TEST_COLD_INBOX_SESSION: getSessionId(),
      TEST_COLD_INBOX_REQUEST: JSON.stringify(request),
    }),
    timeout: 10_000,
  })
  expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
  expect(child.stderr.toString()).toContain(coldRetryTest)
  expect(readFileSync(path, 'utf8')).toBe(transcript)
}

test.each([
  ['interrupt', 'mcp'],
  ['team_plan_pause', 'mcp'],
  ['end_session', 'mcp'],
  ['interrupt', 'context'],
  ['team_plan_pause', 'input'],
  ['interrupt', 'flush'],
] as const)(
  '%s after dequeue during %s stops the model and preserves the delivery boundary',
  async (subtype, stage) => {
    clearCommandQueue()
    const input = new Stream<string>()
    let state = getDefaultAppState()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = () => {
      entered.resolve()
      return release.promise
    }
    const processInput = inputProcessing.processUserInput
    const flush = storage.flushSessionStorage
    function pausePreparation() {
      switch (stage) {
        case 'context':
          return spyOn(queryContext, 'fetchSystemPromptParts').mockImplementationOnce(async () => {
            await pause()
            return { defaultSystemPrompt: [], userContext: {}, systemContext: {} }
          })
        case 'input':
          return spyOn(inputProcessing, 'processUserInput').mockImplementationOnce(async args => {
            const result = await processInput(args)
            await pause()
            return result
          })
        case 'flush':
          return spyOn(storage, 'flushSessionStorage').mockImplementationOnce(async deliveryUuid => {
            await pause()
            await flush(deliveryUuid)
          })
        default:
          return spyOn(refresh, 'readComputerUseRefreshConfiguration').mockImplementationOnce(async () => {
            await pause()
            return { unavailable: 'session_disabled' as const }
          })
      }
    }
    const pending = pausePreparation()
    const query = spyOn(queryModule, 'query').mockImplementation(fixtureReply)
    const messageId = crypto.randomUUID()
    const uuid = sessionMessageUuid(messageId)
    const request = subtype === 'interrupt'
      ? { subtype: 'enqueue_scheduled_task', text: 'scheduled check', scheduled_task: {
          taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check',
        } }
      : peer
    const send = (frame: unknown) => input.enqueue(JSON.stringify(frame) + '\n')
    const delivery = { ...request, message_id: messageId, start_if_idle: true }
    const deliver = (id: string) => send({ type: 'control_request', request_id: id, request: delivery })
    const results: boolean[] = []
    // Once input hooks can have run, cancellation must not allow the same
    // delivery to run its effects a second time.
    const committed = stage === 'input' || stage === 'flush'
    let receipts = 0
    let pendingAtStop: boolean | undefined
    let redelivered = false
    const previousSession = getSessionId()
    const previousDir = getSessionProjectDir()
    const previousPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
    let transcriptAtAck = ''
    try {
      if (stage === 'flush') {
        process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
        switchSession(asSessionId(crypto.randomUUID()), home)
        storage.resetProjectForTesting()
      }
      const output = __runHeadlessStreamingForTests(
        new StructuredIO(input), [], [], [], [], unexpectedToolCall,
        {}, () => state, update => { state = update(state) }, [],
        { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
      )
      if (subtype === 'end_session') {
        send({ type: 'user', uuid, message: { role: 'user', content: 'human prompt' } })
      } else {
        deliver('deliver')
      }
      for await (const frame of output) {
        if (frame.type === 'system' && frame.subtype === 'input_turn_start') {
          expect(frame.message_uuids).toEqual([uuid])
          expect(getCommandQueue()).toHaveLength(0)
          if (!results.length) {
            await entered.promise
            send({ type: 'control_request', request_id: 'stop', request: { subtype } })
          }
        }
        if (frame.type === 'control_response' && frame.response.request_id === 'stop') {
          expect(frame.response.subtype).toBe('success')
          pendingAtStop = isPendingSessionMessage(uuid)
          release.resolve()
          if (subtype === 'end_session') input.done()
        }
        if (frame.type === 'control_response' && frame.response.request_id === 'retry') {
          expect(frame.response).toMatchObject({
            subtype: 'success', response: { duplicate: committed, status: committed ? 'consumed' : 'queued' },
          })
          redelivered = true
        }
        if (frame.type === 'system' && frame.subtype === 'session_message_receipt') {
          expect(frame).toMatchObject({ source_uuid: uuid, message_id: messageId, status: 'consumed' })
          if (stage === 'flush') {
            // Snapshot synchronously before retry or shutdown can flush another write.
            transcriptAtAck = readFileSync(storage.getTranscriptPath(), 'utf8')
            expect(frame).toMatchObject({ session_id: getSessionId(), duplicate: false })
          }
          receipts++
        }
        if (frame.type === 'result') {
          results.push(frame.is_error)
          if (results.length === 1) {
            expect({ calls: query.mock.calls.length, receipts, pendingAtStop, results })
              .toEqual({ calls: 0, receipts: committed ? 1 : 0, pendingAtStop: committed, results: [true] })
            if (subtype !== 'end_session') {
              deliver('retry')
              input.done()
            }
          }
        }
      }
      const retry = subtype !== 'end_session'
      expect(redelivered).toBe(retry)
      expect(results).toEqual(retry && !committed ? [true, false] : [true])
      expect(pending).toHaveBeenCalled()
      expect(query).toHaveBeenCalledTimes(retry && !committed ? 1 : 0)
      expect(receipts).toBe(retry ? 1 : 0)
      if (stage === 'flush') {
        expect(pending).toHaveBeenCalledWith(uuid)
        const receiptsAtAck = consumedReceipts(transcriptAtAck)
        expect(receiptsAtAck).toHaveLength(1)
        expect(receiptsAtAck[0]).toMatchObject({ sessionId: getSessionId(), source_uuid: uuid })
        expect(consumedReceipts(readFileSync(storage.getTranscriptPath(), 'utf8'))).toEqual(receiptsAtAck)
        checkColdRetry(receiptsAtAck[0]!, delivery)
      }
    } finally {
      release.resolve()
      input.done()
      clearCommandQueue()
      pending.mockRestore()
      query.mockRestore()
      if (stage === 'flush') {
        storage.resetProjectForTesting()
        storage.clearSessionMessagesCache()
        switchSession(previousSession, previousDir)
        if (previousPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
        else process.env.TEST_ENABLE_SESSION_PERSISTENCE = previousPersistence
      }
    }
  },
  15_000,
)

test.each(['idle', 'interrupted', 'switched', 'closed'] as const)(
  'background memory receipt reaches only its original SDK session while %s',
  async stage => {
    clearCommandQueue()
    const bootstrap = await import('../bootstrap/state.js')
    const { asSessionId } = await import('../types/ids.js')
    const { createMemorySavedMessage } = await import('../utils/messages.js')
    const owner = bootstrap.getSessionId()
    const directory = bootstrap.getSessionProjectDir()
    const saved = createMemorySavedMessage([join(home, 'memory', 'theme.md')])
    const input = new Stream<string>()
    let state = getDefaultAppState()
    let append: ToolUseContext['appendSystemMessage']
    const query = spyOn(queryModule, 'query').mockImplementation(async function* (params) {
      append = params.toolUseContext.appendSystemMessage
      yield createAssistantMessage({ content: 'fixture reply' })
      return { reason: 'completed' } as const
    })
    const output = __runHeadlessStreamingForTests(
      new StructuredIO(input), [], [], [], [], unexpectedToolCall,
      {}, () => state, update => { state = update(state) }, [],
      { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
    )
    const send = (frame: unknown) => input.enqueue(JSON.stringify(frame) + '\n')
    const received: StdoutMessage[] = []
    const finish = () => {
      append?.(saved)
      append?.(saved)
      input.done()
    }
    try {
      send({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'test' } })
      for await (const frame of output) {
        if (frame.type === 'system' && frame.subtype === 'memory_saved') received.push(frame)
        if (frame.type === 'result') {
          if (stage === 'closed') input.done()
          else if (stage === 'interrupted') {
            send({ type: 'control_request', request_id: 'interrupt', request: { subtype: 'interrupt' } })
          } else {
            if (stage === 'switched') {
              bootstrap.switchSession(asSessionId(crypto.randomUUID()))
              bootstrap.switchSession(owner, directory)
            }
            finish()
          }
        }
        if (frame.type === 'control_response' && frame.response.request_id === 'interrupt') finish()
      }
      expect(append).toBeFunction()
      append?.(createMemorySavedMessage(saved.writtenPaths))
      expect(query).toHaveBeenCalledTimes(1)
      if (stage === 'idle') {
        expect(received).toMatchObject([{
          uuid: saved.uuid, session_id: owner, timestamp: saved.timestamp,
          writtenPaths: saved.writtenPaths, subtype: 'memory_saved',
        }])
      } else expect(received).toEqual([])
    } finally {
      input.done()
      clearCommandQueue()
      query.mockRestore()
      if (bootstrap.getSessionId() !== owner) bootstrap.switchSession(owner, directory)
    }
  },
  15_000,
)

test('end_session retires older memory callbacks before the active turn drains', async () => {
  clearCommandQueue()
  const { createMemorySavedMessage } = await import('../utils/messages.js')
  const saved = createMemorySavedMessage([join(home, 'memory', 'older-turn.md')])
  const input = new Stream<string>()
  const send = (frame: unknown) => input.enqueue(JSON.stringify(frame) + '\n')
  const prompt = (content: string) => send({
    type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content },
  })
  let state = getDefaultAppState()
  let firstTurn: ToolUseContext['appendSystemMessage']
  const drain = Promise.withResolvers<void>()
  const query = spyOn(queryModule, 'query').mockImplementation(async function* (params) {
    if (firstTurn) {
      send({ type: 'control_request', request_id: 'end', request: { subtype: 'end_session' } })
      await drain.promise
      return { reason: 'completed' } as const
    }
    firstTurn = params.toolUseContext.appendSystemMessage
    yield createAssistantMessage({ content: 'first reply' })
    return { reason: 'completed' } as const
  })
  const output = __runHeadlessStreamingForTests(
    new StructuredIO(input), [], [], [], [], unexpectedToolCall,
    {}, () => state, update => { state = update(state) }, [],
    { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
  )
  const receipts: StdoutMessage[] = []
  let ended = false
  try {
    prompt('first prompt')
    for await (const frame of output) {
      if (frame.type === 'system' && frame.subtype === 'memory_saved') receipts.push(frame)
      if (frame.type === 'result' && !ended) {
        expect(firstTurn).toBeFunction()
        prompt('next prompt')
      }
      if (frame.type === 'control_response' && frame.response.request_id === 'end') {
        expect(frame.response.subtype).toBe('success')
        ended = true
        firstTurn?.(saved)
        drain.resolve()
      }
    }
    expect(ended).toBe(true)
    expect(query).toHaveBeenCalledTimes(2)
    expect(receipts).toEqual([])
  } finally {
    drain.resolve()
    input.done()
    clearCommandQueue()
    query.mockRestore()
  }
}, 15_000)

test('SDK control and receipt schemas preserve stable IDs and reject invalid wire messages', () => {
  expect(sessionMessageInputSchema.parse({ ...peer, start_if_idle: true }).start_if_idle).toBe(true)
  expect(sessionMessageInputSchema.safeParse({ ...peer, start_if_idle: 'true' }).success).toBe(false)
  const receipt = {
    type: 'system', subtype: 'session_message_receipt', message_id: peer.message_id,
    source_uuid: sessionMessageUuid(peer.message_id), status: 'consumed', duplicate: false,
    session_id: 'target', uuid: crypto.randomUUID(),
  } satisfies StdoutMessage
  expect(SDKSessionMessageReceiptSchema().parse(receipt)).toEqual(receipt)
  expect(SDKSessionMessageReceiptSchema().safeParse({ ...receipt, status: 'finished' }).success).toBe(false)
})
