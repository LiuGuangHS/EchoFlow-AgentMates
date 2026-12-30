import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId, getSessionProjectDir, switchSession } from '../bootstrap/state.js'
import {
  PLAN_EXECUTION_CONTINUE_MESSAGE,
  PLAN_REJECTION_MESSAGE,
  PLAN_REJECTION_WITH_REASON_PREFIX,
} from '../constants/messages.js'
import { asSessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import {
  deserializeMessages,
  deserializeMessagesWithInterruptDetection,
  loadConversationForResume,
  loadMessagesFromJsonlPath,
  ResumeMessageNotFoundError,
} from './conversationRecovery.js'
import {
  createAssistantMessage,
  createUserInterruptionMessage,
  createUserMessage,
  NO_RESPONSE_REQUESTED,
  normalizeMessagesForAPI,
} from './messages.js'
import {
  clearSessionMessagesCache,
  getSessionFilesLite,
  loadAllLogsFromSessionFile,
  loadFullLog,
  loadTranscriptFile,
} from './sessionStorage.js'
import { SKIP_PRECOMPACT_THRESHOLD } from './sessionStoragePortable.js'
import { parseSessionIdentifier } from './sessionUrl.js'

describe('plan execution recovery', () => {
  const request = createUserMessage({ content: 'Plan this change.' })
  const exit = createAssistantMessage({
    content: [{ type: 'tool_use', id: 'exit', name: 'ExitPlanMode', input: { plan: 'Fixture' } }],
  })
  const desktopExit = { ...exit, entrypoint: 'claude-desktop' }
  const approved = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'exit', content: 'User has approved your plan.' }],
  })
  const interrupted = [
    request, exit, approved, createUserInterruptionMessage({ toolUse: true }),
    createAssistantMessage({ content: NO_RESPONSE_REQUESTED }),
  ]
  const execution = createUserMessage({
    content: [{ type: 'text', text: PLAN_EXECUTION_CONTINUE_MESSAGE }],
    origin: { kind: 'channel', server: 'plan-execution' },
  })
  const tool = createAssistantMessage({
    content: [{ type: 'tool_use', id: 'edit', name: 'Edit', input: {} }],
  })
  const result = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'edit', content: 'done' }],
  })

  test.each([
    ['desktop exit with unknown outcome', [request, desktopExit]],
    ['desktop approval before the follow-up', [request, desktopExit, approved]],
    ['marked prompt', [execution]],
    ['marked turn after a tool result', [execution, tool, result]],
    ['legacy text after a pending plan exit', [request, exit, createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE })]],
    ['legacy blocks after a restart', [...interrupted, createUserMessage({ content: execution.message.content }), tool, result]],
  ] as const)('keeps %s without reissuing it', (_name, history) => {
    const restored = deserializeMessagesWithInterruptDetection([...history])
    expect(restored.turnInterruptionState).toEqual({ kind: 'none' })
    const users = (messages: readonly Message[]) => messages.filter(m => m.type === 'user').map(m => m.uuid)
    expect(users(restored.messages)).toEqual(users(history))
  })

  test('resumes identical human text independently of an older plan', () => {
    const human = createUserMessage({ content: execution.message.content, origin: { kind: 'human' } })
    const sameText = createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE })
    const done = createAssistantMessage({ content: 'Finished.' })
    for (const history of [[sameText], [...interrupted, human], [request, desktopExit, approved, done, sameText]]) {
      const restored = deserializeMessagesWithInterruptDetection(history)
      expect(restored.turnInterruptionState).toMatchObject({
        kind: 'interrupted_prompt', message: { uuid: history.at(-1)!.uuid },
      })
    }
  })

  test('keeps a keyboard follow-up after reopening a desktop plan in the CLI', () => {
    const keyboard = { ...createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE }), entrypoint: 'cli' }
    const restored = deserializeMessagesWithInterruptDetection([request, desktopExit, approved, keyboard])
    expect(restored.turnInterruptionState).toMatchObject({
      kind: 'interrupted_prompt', message: { uuid: keyboard.uuid },
    })
  })

  test('resumes a later human turn even when a tool returns the plan text', () => {
    const echo = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'edit', content: PLAN_EXECUTION_CONTINUE_MESSAGE }],
    })
    const restored = deserializeMessagesWithInterruptDetection([execution, request, tool, echo])
    expect(restored.turnInterruptionState).toMatchObject({ kind: 'interrupted_prompt', message: { isMeta: true } })
  })

  function denial(content: string, id = 'exit', isError = true) {
    return createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }],
      toolUseResult: `Error: ${content}`,
      sourceToolAssistantUUID: desktopExit.uuid,
    })
  }

  test('a matching plan denial resumes planning after the rejected tool result', () => {
    const rejected = denial(PLAN_REJECTION_MESSAGE)
    const restored = deserializeMessagesWithInterruptDetection([request, desktopExit, rejected])
    expect(restored.turnInterruptionState).toMatchObject({
      kind: 'interrupted_prompt',
      message: {
        isMeta: true,
        message: { content: [{ type: 'text', text: 'Continue from where you left off.' }] },
      },
    })
    expect(restored.messages.filter(m => m.uuid === rejected.uuid)).toHaveLength(1)
  })

  test('a plan denial with feedback allows an unmarked human follow-up with identical text', () => {
    const rejected = denial(`${PLAN_REJECTION_WITH_REASON_PREFIX}Revise the scope.`)
    const human = createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE })
    const restored = deserializeMessagesWithInterruptDetection([request, desktopExit, rejected, human])
    expect(restored.turnInterruptionState).toMatchObject({
      kind: 'interrupted_prompt', message: { uuid: human.uuid },
    })
  })

  test('a Stop after a plan denial never requeues the interruption as human input', () => {
    const stopped = createUserInterruptionMessage({ toolUse: true })
    const restored = deserializeMessagesWithInterruptDetection([
      request, desktopExit, denial(PLAN_REJECTION_MESSAGE), stopped,
    ])
    expect(restored.turnInterruptionState).toEqual({ kind: 'none' })
    expect(restored.messages.some(m => m.uuid === stopped.uuid)).toBe(true)
  })

  test('ambiguous plan denial evidence keeps automatic recovery blocked', () => {
    for (const receipts of [
      [denial('Tool execution failed')],
      [denial(PLAN_REJECTION_MESSAGE, 'other')],
      [denial(PLAN_REJECTION_MESSAGE, 'exit', false)],
      [approved, denial(PLAN_REJECTION_MESSAGE)],
    ]) {
      const restored = deserializeMessagesWithInterruptDetection([request, desktopExit, ...receipts])
      expect(restored.turnInterruptionState).toEqual({ kind: 'none' })
    }
    const nested = deserializeMessagesWithInterruptDetection([execution, desktopExit, denial(PLAN_REJECTION_MESSAGE)])
    expect(nested.turnInterruptionState).toEqual({ kind: 'none' })
  })
})

describe('scheduled turn recovery', () => {
  const prompt = createUserMessage({ content: 'scheduled check' })
  prompt.scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }
  const answer = createAssistantMessage({ content: 'done' })

  test('does not synthesize a continuation after a scheduled tool result', () => {
    const tool = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'toolu_job', name: 'Read', input: { file_path: 'fixture' } }],
    })
    const result = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'toolu_job', content: 'done' }] })
    const restored = deserializeMessagesWithInterruptDetection([prompt, tool, result])
    expect(restored.turnInterruptionState).toEqual({ kind: 'none' })
    expect(restored.messages.filter(message => message.type === 'user').map(message => message.uuid))
      .toEqual([prompt.uuid, result.uuid])
  })

  test('a later human prompt with identical content still resumes', () => {
    const human = createUserMessage({ content: prompt.message.content })
    const restored = deserializeMessagesWithInterruptDetection([prompt, answer, human])
    expect(restored.turnInterruptionState).toMatchObject({ kind: 'interrupted_prompt', message: { uuid: human.uuid } })
  })
})

describe('deserializeMessages malformed attachments', () => {
  test.each([
    ['missing payload', { type: 'attachment' }],
    ['null payload', { type: 'attachment', attachment: null }],
    [
      'invalid hook context',
      {
        type: 'attachment',
        attachment: {
          type: 'hook_additional_context',
          content: null,
        },
      },
    ],
    [
      'new-file attachment with a non-string filename',
      {
        type: 'attachment',
        attachment: { type: 'new_file', filename: null },
      },
    ],
    [
      'new-directory attachment with a non-string path',
      {
        type: 'attachment',
        attachment: { type: 'new_directory', path: null },
      },
    ],
    [
      'current file attachment with a non-string filename',
      {
        type: 'attachment',
        attachment: { type: 'file', filename: 42 },
      },
    ],
    [
      'current directory attachment with a non-string path',
      {
        type: 'attachment',
        attachment: { type: 'directory', path: 42 },
      },
    ],
    [
      'IDE selection with non-string content',
      {
        type: 'attachment',
        attachment: {
          type: 'selected_lines_in_ide',
          content: null,
        },
      },
    ],
    [
      'invoked-skills attachment with a non-array payload',
      {
        type: 'attachment',
        attachment: { type: 'invoked_skills', skills: null },
      },
    ],
    [
      'hook-success attachment with a non-string payload',
      {
        type: 'attachment',
        attachment: { type: 'hook_success', content: null },
      },
    ],
    [
      'skill-listing attachment with a non-string payload',
      {
        type: 'attachment',
        attachment: { type: 'skill_listing', content: null },
      },
    ],
    [
      'deferred-tools delta without rendered lines',
      {
        type: 'attachment',
        attachment: {
          type: 'deferred_tools_delta',
          addedNames: ['Read'],
          removedNames: [],
        },
      },
    ],
    [
      'MCP instructions delta without rendered blocks',
      {
        type: 'attachment',
        attachment: {
          type: 'mcp_instructions_delta',
          addedNames: ['server'],
          removedNames: [],
        },
      },
    ],
    [
      'agent-listing delta without rendered lines',
      {
        type: 'attachment',
        attachment: {
          type: 'agent_listing_delta',
          addedTypes: ['Explore'],
          removedTypes: [],
        },
      },
    ],
  ])('drops a %s instead of crashing resume', (_name, malformed) => {
    const messages = deserializeMessages([
      malformed as unknown as Message,
    ])

    expect(messages).toEqual([])
  })

  test('keeps non-attachment messages and unknown forward-compatible attachments', () => {
    const messages = deserializeMessages([
      {
        type: 'system',
        subtype: 'local_command',
        content: 'status',
        level: 'info',
        uuid: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
      } as Message,
      {
        type: 'attachment',
        attachment: { type: 'future_attachment' },
      } as unknown as Message,
    ])

    expect(
      messages.some(
        message =>
          message.type === 'system' && message.content === 'status',
      ),
    ).toBe(true)
    expect(
      messages.some(
        message =>
          message.type === 'attachment' &&
          (message.attachment as { type: string }).type ===
            'future_attachment',
      ),
    ).toBe(true)
  })

  test('drops a malformed known attachment at API normalization', () => {
    const malformed = {
      type: 'attachment',
      attachment: {
        type: 'todo_reminder',
        content: null,
        itemCount: 0,
      },
    } as unknown as Message

    expect(normalizeMessagesForAPI([malformed])).toEqual([])
  })

  test('drops a missing attachment envelope at API normalization', () => {
    expect(
      normalizeMessagesForAPI([
        { type: 'attachment' } as unknown as Message,
      ]),
    ).toEqual([])
  })
})

describe('loadConversationForResume resumeSessionAt', () => {
  const ids = {
    prompt: crypto.randomUUID(),
    plan: crypto.randomUUID(),
    toolUse: crypto.randomUUID(),
    toolResult: crypto.randomUUID(),
    after: crypto.randomUUID(),
  }
  const saved = {
    config: process.env.CLAUDE_CONFIG_DIR,
    simple: process.env.CLAUDE_CODE_SIMPLE,
  }
  const sessionId = crypto.randomUUID()
  let dir = ''
  let transcript = ''

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'resume-at-'))
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'config')
    // --bare equivalent: resume hooks are not under test here.
    process.env.CLAUDE_CODE_SIMPLE = '1'
    const base = {
      sessionId,
      cwd: dir,
      version: '9.9.9',
      timestamp: new Date().toISOString(),
      isSidechain: false,
      userType: 'external',
    }
    const assistant = (id: string, content: unknown[]) => ({
      id,
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content,
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    const rows = [
      { ...base, uuid: ids.prompt, parentUuid: null, type: 'user', message: { role: 'user', content: 'start' } },
      { ...base, uuid: ids.plan, parentUuid: ids.prompt, type: 'assistant', message: assistant('msg_plan', [{ type: 'text', text: 'PLAN' }]) },
      { ...base, uuid: ids.toolUse, parentUuid: ids.plan, type: 'assistant', message: assistant('msg_tool', [{ type: 'tool_use', id: 'toolu_job', name: 'Bash', input: { command: 'sleep 600' } }]) },
      { ...base, uuid: ids.toolResult, parentUuid: ids.toolUse, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_job', content: 'done' }] } },
      { ...base, uuid: ids.after, parentUuid: ids.toolResult, type: 'assistant', message: assistant('msg_after', [{ type: 'text', text: 'AFTER' }]) },
    ]
    transcript = join(dir, `${sessionId}.jsonl`)
    await writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  })

  afterAll(async () => {
    for (const [key, value] of [
      ['CLAUDE_CONFIG_DIR', saved.config],
      ['CLAUDE_CODE_SIMPLE', saved.simple],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  })

  const load = (resumeSessionAt?: string) =>
    loadConversationForResume(sessionId, transcript, { resumeSessionAt })

  test.each([
    { modes: ['coordinator', 'normal'], expected: 'normal' },
    { modes: ['normal', 'coordinator'], expected: 'coordinator' },
    { modes: ['coordinator', 'future-mode'], expected: undefined },
    { modes: [], expected: undefined },
  ] as const)('restores the last mode of the main fork by path, ID and picker %j', async ({ modes, expected }) => {
    const forkId = crypto.randomUUID()
    const workerId = crypto.randomUUID()
    const path = join(dir, `${forkId}.jsonl`)
    const root = createUserMessage({ content: 'inherited prompt' })
    const leaf = createAssistantMessage({ content: 'fork reply' })
    const worker = createUserMessage({ content: 'worker prompt' })
    const otherMode = expected === 'coordinator' ? 'normal' : 'coordinator'
    const timestamp = '2026-01-01T00:00:00.000Z'
    const rows = [
      { ...root, sessionId, parentUuid: null, timestamp },
      { ...leaf, sessionId: forkId, parentUuid: root.uuid, timestamp },
      { ...worker, sessionId: workerId, parentUuid: leaf.uuid, isSidechain: true, timestamp: '2026-01-01T00:00:01.000Z' },
      ...modes.map(mode => ({ type: 'mode', sessionId: forkId, mode })),
      { type: 'mode', sessionId, mode: otherMode },
      { type: 'mode', sessionId: workerId, mode: otherMode },
      { type: 'mode', sessionId: forkId, isSidechain: true, mode: otherMode },
    ]
    const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(path, bytes)
    const previous = getSessionId()
    const previousDir = getSessionProjectDir()
    try {
      switchSession(asSessionId(forkId), dir)
      const parsed = parseSessionIdentifier(path)!
      const raw = await loadMessagesFromJsonlPath(path)
      const byPath = await loadConversationForResume(parsed.sessionId, parsed.jsonlFile!)
      const byId = await loadConversationForResume(forkId, undefined)
      const lite = (await getSessionFilesLite(dir)).find(log => log.sessionId === forkId)!
      const picker = await loadFullLog(lite)
      const branch = (await loadAllLogsFromSessionFile(path)).find(log => log.leafUuid === leaf.uuid)
      for (const [entry, log] of Object.entries({ raw, byPath, byId, picker, branch })) {
        expect(log?.sessionId, entry).toBe(forkId)
        expect(log?.messages.map(message => message.uuid), entry).toEqual([root.uuid, leaf.uuid])
        expect(log?.mode, entry).toBe(expected)
      }
      expect((await loadTranscriptFile(path)).modes.get(forkId)).toBe(modes.at(-1))
      expect(await readFile(path, 'utf8')).toBe(bytes)
    } finally {
      clearSessionMessagesCache()
      switchSession(previous, previousDir)
    }
  })

  test('ignores sidechain mode changes before the last compact boundary', async () => {
    const path = join(dir, 'compact-mode.jsonl')
    const boundary = crypto.randomUUID()
    const rows = [
      { type: 'mode', sessionId, mode: 'normal' },
      { type: 'mode', sessionId, isSidechain: true, mode: 'coordinator' },
      { ...createUserMessage({ content: 'x'.repeat(SKIP_PRECOMPACT_THRESHOLD) }), sessionId, parentUuid: null },
      { type: 'system', subtype: 'compact_boundary', uuid: boundary, sessionId, parentUuid: null },
      { ...createAssistantMessage({ content: 'main chain' }), sessionId, parentUuid: boundary },
    ]
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const restored = await loadMessagesFromJsonlPath(path)
    expect(restored.messages[0]?.uuid).toBe(boundary)
    expect(restored.mode).toBe('normal')
  })

  test('legacy progress and a leaf without an ID do not inherit the parent mode', async () => {
    const path = join(dir, 'legacy-mode.jsonl')
    const root = createUserMessage({ content: 'legacy prompt', permissionMode: 'plan' })
    const progress = { type: 'progress', uuid: crypto.randomUUID(), parentUuid: root.uuid }
    const leaf = createAssistantMessage({ content: 'legacy reply' })
    const rows = [
      { ...root, sessionId, parentUuid: null },
      progress,
      { ...leaf, parentUuid: progress.uuid },
      { type: 'mode', sessionId, mode: 'coordinator' },
    ]
    const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(path, bytes)
    const restored = await loadConversationForResume(sessionId, path)
    expect(restored?.messages.map(message => message.uuid)).toEqual([root.uuid, leaf.uuid])
    expect(restored?.sessionId).toBeUndefined()
    expect(restored?.mode).toBeUndefined()
    expect(await readFile(path, 'utf8')).toBe(bytes)
  })

  test.each([false, true])('rejects a main reply rooted in a sidechain on JSONL resume (prune=%p)', async prune => {
    const flags = await import('../services/analytics/growthbook.js')
    const path = join(dir, 'sidechain-parent.jsonl')
    const prompt = createUserMessage({ content: 'worker input' })
    const reply = createAssistantMessage({ content: 'mislabelled reply' })
    const worker = createUserMessage({ content: 'worker continuation' })
    const bytes = [
      { ...prompt, parentUuid: null, isSidechain: true },
      { ...reply, parentUuid: prompt.uuid, isSidechain: false },
      { ...worker, parentUuid: reply.uuid, isSidechain: true },
    ].map(row => JSON.stringify({ ...row, sessionId })).join('\n') + '\n'
    await writeFile(path, bytes)

    using feature = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValueOnce(prune)
    expect(await loadMessagesFromJsonlPath(path)).toEqual({ messages: [], sessionId: undefined })
    expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
    feature.mockClear().mockReturnValueOnce(prune)
    await expect(loadConversationForResume(sessionId, path, { resumeSessionAt: reply.uuid }))
      .rejects.toBeInstanceOf(ResumeMessageNotFoundError)
    expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
    expect(await readFile(path, 'utf8')).toBe(bytes)
  })

  test('plan whitespace response keeps the last human input separate on cold resume', async () => {
    const execution = createUserMessage({
      content: [{ type: 'text', text: PLAN_EXECUTION_CONTINUE_MESSAGE }],
      origin: { kind: 'channel', server: 'plan-execution' },
    })
    const blank = createAssistantMessage({ content: '\n\n' })
    const human = createUserMessage({ content: [{ type: 'text', text: 'Review only.' }] })
    const chain = [execution, blank, human]
    const rows = chain.map((message, index) => JSON.stringify({
      ...message, sessionId, cwd: dir, entrypoint: 'claude-desktop', isSidechain: false,
      parentUuid: chain[index - 1]?.uuid ?? null,
    }))
    const path = join(dir, 'plan-whitespace.jsonl')
    await writeFile(path, rows.join('\n') + '\n')

    const restored = await loadConversationForResume(sessionId, path)
    expect(restored?.turnInterruptionState).toMatchObject({
      kind: 'interrupted_prompt', message: { uuid: human.uuid, message: human.message },
    })
    expect(restored?.messages.filter(m => m.type === 'user').map(m => m.uuid))
      .toEqual([execution.uuid, human.uuid])
    expect(restored?.messages[0]).toMatchObject({ origin: execution.origin, message: execution.message })
    expect(restored?.messages.some(m => m.uuid === blank.uuid)).toBe(false)
  })

  test('without a boundary the whole chain is resumed', async () => {
    const result = await load()
    expect(result?.messages.map(message => message.uuid)).toContain(ids.after)
  })

  test('a tool call with no result is a valid boundary and is dropped from the kept context', async () => {
    // The cut is applied to the persisted chain before the unresolved-tool
    // filter; only then are unresolved calls removed from what was kept.
    const result = await load(ids.toolUse)
    expect(result!.messages.map(message => message.uuid)).toEqual([ids.prompt, ids.plan])
    expect(result!.turnInterruptionState).toEqual({ kind: 'none' })
  })

  test('nothing after the boundary is kept or synthesized', async () => {
    const atResult = await load(ids.toolResult)
    expect(atResult!.messages.map(message => message.uuid)).toEqual([
      ids.prompt,
      ids.plan,
      ids.toolUse,
      ids.toolResult,
    ])
    expect(atResult!.turnInterruptionState).toEqual({ kind: 'none' })

    const atPrompt = await load(ids.prompt)
    expect(atPrompt!.messages.map(message => message.uuid)).toEqual([ids.prompt])
  })

  test('an unknown boundary is reported as ResumeMessageNotFoundError', async () => {
    const missing = crypto.randomUUID()
    const error = await load(missing).catch(caught => caught)
    expect(error).toBeInstanceOf(ResumeMessageNotFoundError)
    expect(error.message).toBe(`No message found with message.uuid of: ${missing}`)
  })
})
