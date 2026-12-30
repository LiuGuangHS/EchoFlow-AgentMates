import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, appendFile, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionService } from './sessionService.js'
import { HISTORY_SCAN_BYTES } from './boundedSessionHistory.js'

let directory: string
let configBefore: string | undefined
let file: string
let service: SessionService
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const entry = (type: string, uuid: string, content: unknown, extra: object = {}) => ({ type, uuid, message: { role: type, content }, timestamp: '2026-01-01T00:00:00.000Z', ...extra })
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'recovery-history-test-'))
  configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const project = join(directory, 'projects', '-tmp-history')
  await mkdir(project, { recursive: true })
  file = join(project, `${id}.jsonl`)
  service = new SessionService({ getMode: () => 'off' } as any)
})
afterEach(async () => {
  if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = configBefore
  await rm(directory, { recursive: true, force: true })
})

test('recovery retains goal and todo evidence outside the visible tail, including dismissal boundary and exact usage deduplication', async () => {
  const entries = [
    { type: 'system', subtype: 'local_command', uuid: 'goal', content: '<local-command-stdout>Goal set: finish project</local-command-stdout>', timestamp: '2026-01-01T00:00:00.000Z' },
    entry('assistant', 'todo', [{ type: 'tool_use', id: 'todo-use', name: 'TodoWrite', input: { todos: [{ content: 'finish project', status: 'completed' }] } }]),
    entry('user', 'after-todo', 'next task'),
    ...Array.from({ length: 24 }, (_, index) => entry('assistant', `body-${index}`, [{ type: 'text', text: 'x'.repeat(256 * 1024) }], {
      version: '1.0.0', sessionId: id, requestId: 'one-request',
      message: { role: 'assistant', id: 'one-reply', content: [{ type: 'text', text: 'x'.repeat(256 * 1024) }], usage: { input_tokens: 10, output_tokens: 20 } },
    })),
  ]
  await writeFile(file, entries.map(value => JSON.stringify(value)).join('\n') + '\n')
  const page = await service.getSessionHistoryPage(id)
  expect(page.page.hasMore).toBe(true)
  expect(page.page.scannedBytes).toBeLessThanOrEqual(HISTORY_SCAN_BYTES)
  const referenced = await service.getSessionHistoryPage(id, { projectContext: false })
  expect(referenced.page.contextScanBytes).toBe(0)
  expect(referenced.messages.map(message => message.id)).toEqual(page.messages.map(message => message.id))
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2 * 1024 * 1024)
  expect(page.messages.every(message => message.id.startsWith('body-'))).toBe(true)
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.status).toBe('ready')
  expect(recovery.messages.map(message => message.id)).toEqual(['goal', 'todo', 'after-todo'])
  expect(recovery.tokenUsage).toMatchObject({ input_tokens: 10, output_tokens: 20 })
  expect(Buffer.byteLength(JSON.stringify(recovery))).toBeLessThan(16 * 1024)
})

test('recovery counts the final usage of a reply whose first content-block line carried zero output', async () => {
  const line = (uuid: string, requestId: string, messageId: string, usage: object) => entry('assistant', uuid, [{ type: 'text', text: uuid }], {
    version: '1.0.0', sessionId: id, requestId,
    message: { role: 'assistant', id: messageId, content: [{ type: 'text', text: uuid }], usage },
  })
  await writeFile(file, [
    line('a1', 'req-1', 'msg-1', { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 500 }),
    line('a2', 'req-1', 'msg-1', { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 500 }),
    line('a3', 'req-1', 'msg-1', { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 500 }),
    line('b1', 'req-2', 'msg-2', { input_tokens: 4, output_tokens: 6 }),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.tokenUsage).toEqual({ input_tokens: 14, output_tokens: 26, cache_read_tokens: 500, cache_creation_tokens: 0 })
})

test('history, inspection and cold recovery agree when a provider reports only cache durations', async () => {
  const model = 'claude-sonnet-4-6'
  const line = (uuid: string, output: number) => entry('assistant', uuid, [], {
    sessionId: id, requestId: 'req-1',
    message: {
      role: 'assistant', id: 'one-reply', model, content: [{ type: 'text', text: uuid }],
      usage: {
        input_tokens: 100, output_tokens: output,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
      },
    },
  })
  await writeFile(file, [line('a', 0), line('b', 20)].map(row => JSON.stringify(row)).join('\n') + '\n')
  const page = await service.getSessionHistoryPage(id)
  const recovery = await service.getSessionHistoryRecovery(id)
  const inspection = await service.getInspectionTranscriptSnapshot(id)
  expect({
    page: page.messages.map(message => message.usage?.cache_creation_input_tokens),
    recovery: recovery.tokenUsage?.cache_creation_tokens,
    context: inspection?.contextEstimate?.apiUsage.cache_creation_input_tokens,
    session: inspection?.usage?.totalCacheCreationInputTokens,
    model: inspection?.usage?.models[0]?.cacheCreationInputTokens,
  }).toEqual({ page: [300, 300], recovery: 300, context: 300, session: 300, model: 300 })
  expect(inspection?.usage?.totalCostUSD).toBeCloseTo(0.001725, 10)
})

test('session costs include advisor calls once without expanding the main model context', async () => {
  const model = 'claude-sonnet-4-6'
  const advisor = 'claude-haiku-4-5'
  const assistant = (uuid: string, output: number, advisorOutput: number) => entry('assistant', uuid, [], {
    sessionId: id, requestId: 'one-request',
    message: {
      role: 'assistant', id: 'one-reply', model, content: [{ type: 'text', text: uuid }],
      usage: {
        input_tokens: 100, output_tokens: output, cache_creation_input_tokens: 300,
        iterations: [
          { type: 'message', input_tokens: 100, output_tokens: output },
          {
            type: 'advisor_message', model: advisor, input_tokens: 5, output_tokens: advisorOutput,
            cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 2 },
          },
        ],
      },
    },
  })
  const inherited = {
    ...assistant('inherited', 100, 120), requestId: 'parent-request',
    forkedFrom: { sessionId: 'parent', messageUuid: 'original' },
  }
  await writeFile(file, [inherited, assistant('a', 0, 1), assistant('b', 20, 4)]
    .map(row => JSON.stringify(row)).join('\n') + '\n')
  const snapshot = await service.getInspectionTranscriptSnapshot(id)
  expect(snapshot?.usage).toMatchObject({
    totalInputTokens: 105, totalOutputTokens: 24, totalCacheCreationInputTokens: 305,
    models: [
      { model, inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 300 },
      { model: advisor, inputTokens: 5, outputTokens: 4, cacheCreationInputTokens: 5 },
    ],
  })
  expect(snapshot?.usage?.totalCostUSD).toBeCloseTo(0.00175625, 10)
  expect(snapshot?.contextEstimate?.apiUsage).toMatchObject({
    input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 300,
  })
})

test('recovery retains tool lifecycle ownership and does not revive child tools as root work', async () => {
  await writeFile(file, [
    entry('assistant', 'root-call', [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: 'inspect' } }]),
    entry('assistant', 'child-call', [{ type: 'tool_use', id: 'child-bash', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } }], { parent_tool_use_id: 'agent-1' }),
    entry('user', 'child-result', [{ type: 'tool_result', tool_use_id: 'child-bash', content: 'background task' }], { parentUuid: 'child-call', isSidechain: true }),
    entry('user', 'root-result', [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'done' }]),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.status).toBe('ready')
  expect(recovery.messages.map(message => message.id)).toEqual(['root-call'])
})

test('oversized evidence is explicitly incomplete and cancellation never returns an authoritative snapshot', async () => {
  await writeFile(file, JSON.stringify(entry('assistant', 'huge', [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }])) + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.status).toBe('incomplete')
  expect(recovery.omittedRecords).toBe(1)
  const controller = new AbortController()
  controller.abort()
  await expect(service.getSessionHistoryRecovery(id, { signal: controller.signal })).rejects.toThrow()
})


test('large foreground shell output and old Todo writes do not poison scalar recovery; workspace limits are independent', async () => {
  await writeFile(file, [
    ...Array.from({ length: 80 }, (_, index) => entry('assistant', `todo-${index}`, [{ type: 'tool_use', id: `todo-${index}`, name: 'TodoWrite', input: { todos: [{ content: `todo ${index}`, status: 'pending' }] } }])),
    entry('assistant', 'shell', [{ type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'cat file' } }]),
    entry('user', 'shell-result', [{ type: 'tool_result', tool_use_id: 'shell', content: 'x'.repeat(256 * 1024) }]),
    entry('assistant', 'write', [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/file', content: 'x'.repeat(128 * 1024) } }]),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.completeness).toEqual({ goal: true, todos: true, usage: true, activity: true, workspace: false })
  expect(recovery.messages.filter(message => message.id.startsWith('todo-')).map(message => message.id)).toEqual(['todo-79'])
  expect(Buffer.byteLength(JSON.stringify(recovery))).toBeLessThan(16 * 1024)
})

test('launch metadata, title, work directory and metadata appends never materialize transcript history', async () => {
  await writeFile(file, [
    { type: 'session-meta', workDir: '/tmp/history' },
    { type: 'custom-title', customTitle: 'large history' },
    ...Array.from({ length: 24 }, (_, index) => entry('assistant', `body-${index}`, 'x'.repeat(256 * 1024))),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  ;(service as any).readJsonlFile = () => { throw new Error('unbounded transcript read') }
  const [launch, workDir, title] = await Promise.all([service.getSessionLaunchInfo(id), service.getSessionWorkDir(id), service.getCustomTitle(id)])
  expect(launch?.transcriptMessageCount).toBe(24)
  expect(workDir).toBe('/tmp/history')
  expect(title).toBe('large history')
  await service.appendSessionMetadata(id, { workDir: '/tmp/history', customTitle: 'updated title' })
  expect(await service.getCustomTitle(id)).toBe('updated title')
})


test('history pages project the notification turn as a status and keep its reply, preserve sidechain ownership, and index only appended bytes', async () => {
  const notification = '<task-notification><task-id>task</task-id><tool-use-id>agent</tool-use-id><status>completed</status></task-notification>'
  await writeFile(file, [
    entry('assistant', 'owner', [{ type: 'tool_use', id: 'agent', name: 'Agent', input: {} }]),
    entry('assistant', 'child', 'child response', { isSidechain: true, parentUuid: 'owner' }),
    entry('user', 'notice', notification),
    entry('assistant', 'reply', 'the agent finished, here is the result'),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const latest = await service.getSessionHistoryPage(id, { limit: 1 })
  expect(latest.messages).toMatchObject([{ id: 'reply' }])
  expect(latest.page.contextScanBytes).toBeGreaterThan(0)
  const noticePage = await service.getSessionHistoryPage(id, { limit: 1, cursor: latest.page.nextCursor! })
  expect(noticePage.messages).toEqual([{
    id: 'notice',
    type: 'system',
    content: { subtype: 'background_continue', notifications: [{ taskId: 'task', status: 'completed' }] },
    timestamp: '2026-01-01T00:00:00.000Z',
  }])
  const childPage = await service.getSessionHistoryPage(id, { limit: 1, cursor: noticePage.page.nextCursor! })
  expect(childPage.messages).toMatchObject([{ id: 'child', parentToolUseId: 'agent' }])
  expect(childPage.page.contextScanBytes).toBe(0)
  const suffix = JSON.stringify(entry('user', 'real-user', 'continue', { parentUuid: 'child' })) + '\n'
  await appendFile(file, suffix)
  const appended = await service.getSessionHistoryPage(id, { limit: 1 })
  expect(appended.messages).toMatchObject([{ id: 'real-user' }])
  expect(appended.messages[0]!.parentToolUseId).toBeUndefined()
  expect(appended.page.contextScanBytes).toBe(Buffer.byteLength(suffix))
})

test('recovery resolves sidechain ancestry through Agent calls without attaching ordinary root descendants', async () => {
  await writeFile(file, [
    entry('assistant', 'owner', [{ type: 'tool_use', id: 'agent', name: 'Agent', input: {} }]),
    entry('assistant', 'child', [{ type: 'tool_use', id: 'child-todo', name: 'TodoWrite', input: { todos: [{ content: 'child work', status: 'pending' }] } }], { isSidechain: true, parentUuid: 'owner' }),
    entry('assistant', 'root', [{ type: 'tool_use', id: 'root-todo', name: 'TodoWrite', input: { todos: [{ content: 'root work', status: 'pending' }] } }], { parentUuid: 'child' }),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovered = await service.getSessionHistoryRecovery(id)
  expect(recovered.messages.map(message => message.id)).toEqual(['owner', 'root'])
})


test('a multi-megabyte foreground tool output preserves complete paged messages and does not degrade recovery', async () => {
  await writeFile(file, [
    entry('assistant', 'call', [{ type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'cat large-log' } }]),
    entry('user', 'result', [{ type: 'tool_result', tool_use_id: 'bash', content: 'x'.repeat(4 * 1024 * 1024) }]),
    ...Array.from({ length: 158 }, (_, index) => entry('assistant', `reply-${index}`, 'ok')),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const latest = await service.getSessionHistoryPage(id)
  expect(latest.messages).toHaveLength(158)
  const large = await service.getSessionHistoryPage(id, { cursor: latest.page.nextCursor! })
  expect(large.messages).toHaveLength(1)
  expect(large.messages[0]).toMatchObject({ id: 'result', content: [{ type: 'tool_result', tool_use_id: 'bash', content: 'x'.repeat(4 * 1024 * 1024) }] })
  expect(large.messages[0]?.bodyTruncated).toBeUndefined()
  expect(large.page.omittedOversizedEntries).toBe(0)
  const oldest = await service.getSessionHistoryPage(id, { cursor: large.page.nextCursor! })
  expect(oldest.messages.map(message => message.id)).toEqual(['call'])
  expect(oldest.page.nextCursor).toBeNull()
  expect([...oldest.messages, ...large.messages, ...latest.messages]).toHaveLength(160)
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.status).toBe('ready')
  expect(recovery.omittedRecords).toBe(0)
  expect((await service.getSessionLaunchInfo(id))?.transcriptMessageCount).toBe(160)
})

test('activity overflow does not invalidate complete workspace evidence', async () => {
  const activity = Array.from({ length: 2050 }, (_, index) => entry('assistant', `agent-${index}`, [
    { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: { description: 'activity only', prompt: 'inspect' } },
  ]))
  await writeFile(file, [...activity,
    entry('assistant', 'write', [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/file', content: 'complete workspace evidence' } }]),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.status).toBe('incomplete')
  expect(recovery.completeness?.activity).toBe(false)
  expect(recovery.completeness?.workspace).toBe(true)
  expect(recovery.messages).toHaveLength(2048)
  expect(recovery.messages.some(message => message.id === 'write')).toBe(true)
})

test('workspace evidence discarded by the shared record budget remains incomplete', async () => {
  const activity = Array.from({ length: 2050 }, (_, index) => entry('assistant', `agent-${index}`, [
    { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: {} },
  ]))
  await writeFile(file, [
    entry('assistant', 'write', [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/file', content: 'must not be silently lost' } }]),
    ...activity,
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.completeness?.activity).toBe(false)
  expect(recovery.completeness?.workspace).toBe(false)
  expect(recovery.messages).toHaveLength(2048)
  expect(recovery.messages.some(message => message.id === 'write')).toBe(false)
})

test('the byte budget marks only discarded activity incomplete', async () => {
  await writeFile(file, Array.from({ length: 800 }, (_, index) => JSON.stringify(entry('assistant', `agent-${index}`, [
    { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: { description: 'x'.repeat(4096) } },
  ]))).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.completeness?.activity).toBe(false)
  expect(recovery.completeness?.workspace).toBe(true)
  expect(recovery.messages.length).toBeLessThan(800)
  expect(recovery.messages.reduce((bytes, message) => bytes + Buffer.byteLength(JSON.stringify(message)), 0)).toBeLessThanOrEqual(3 * 1024 * 1024)
})

test('workspace-only overflow does not mark activity incomplete', async () => {
  await writeFile(file, Array.from({ length: 2050 }, (_, index) => JSON.stringify(entry('assistant', `write-${index}`, [
    { type: 'tool_use', id: `write-${index}`, name: 'Write', input: { file_path: '/tmp/file', content: 'bounded' } },
  ]))).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.completeness?.workspace).toBe(false)
  expect(recovery.completeness?.activity).toBe(true)
  expect(recovery.messages).toHaveLength(2048)
})

for (const order of ['write-agent', 'agent-write'] as const) {
  for (const overflow of [false, true]) {
    test(`mixed ${order} replacement stays incomplete (overflow=${overflow})`, async () => {
      const write = { type: 'tool_use', id: 'mixed-write', name: 'Write', input: { file_path: '/tmp/file', content: 'must not disappear' } }
      const agent = { type: 'tool_use', id: 'mixed-agent', name: 'Agent', input: { description: 'inspect' } }
      const tail = overflow ? Array.from({ length: 2050 }, (_, index) => entry('assistant', `agent-${index}`, [
        { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: {} },
      ])) : []
      await writeFile(file, [
        entry('assistant', 'mixed', order === 'write-agent' ? [write, agent] : [agent, write]),
        ...tail,
      ].map(value => JSON.stringify(value)).join('\n') + '\n')
      const recovery = await service.getSessionHistoryRecovery(id)
      expect(recovery.status).toBe('incomplete')
      expect(recovery.completeness?.workspace).toBe(false)
      expect(recovery.omittedRecords).toBeGreaterThan(0)
    })
  }
}

test('activity-only discarded rows do not reset an earlier oversized workspace failure', async () => {
  await writeFile(file, [
    entry('assistant', 'large-write', [{ type: 'tool_use', id: 'large-write', name: 'Write', input: { file_path: '/tmp/file', content: 'x'.repeat(128 * 1024) } }]),
    ...Array.from({ length: 2050 }, (_, index) => entry('assistant', `agent-${index}`, [
      { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: {} },
    ])),
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const recovery = await service.getSessionHistoryRecovery(id)
  expect(recovery.completeness?.workspace).toBe(false)
  expect(recovery.completeness?.activity).toBe(false)
})

for (const tailCount of [2045, 2046]) {
  test(`equal-ordinal workspace and background evidence is conservative at the cap (${tailCount})`, async () => {
    await writeFile(file, [
      entry('assistant', 'mixed', [
        { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/file', content: 'retained' } },
        { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } },
      ]),
      entry('user', 'result', [{ type: 'tool_result', tool_use_id: 'shell', content: 'background' }], { toolUseResult: { backgroundTaskId: 'task' } }),
      ...Array.from({ length: tailCount }, (_, index) => entry('assistant', `agent-${index}`, [
        { type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: {} },
      ])),
    ].map(value => JSON.stringify(value)).join('\n') + '\n')
    const recovery = await service.getSessionHistoryRecovery(id)
    expect(recovery.completeness?.workspace).toBe(tailCount === 2045)
    expect(recovery.messages).toHaveLength(2048)
    if (tailCount === 2045) {
      expect(recovery.messages.some(message => message.id === 'mixed')).toBe(true)
      expect(recovery.messages.some(message => message.id === 'mixed:background:shell')).toBe(true)
    }
  })
}

for (const order of ['shell-write', 'write-shell'] as const) {
  test(`mixed tool results preserve lost activity across workspace overflow (${order})`, async () => {
    const shellResult = { type: 'tool_result', tool_use_id: 'shell', content: 'background' }
    const writeResult = { type: 'tool_result', tool_use_id: 'write', content: 'written' }
    await writeFile(file, [
      ...Array.from({ length: 2050 }, (_, index) => entry('assistant', `old-write-${index}`, [
        { type: 'tool_use', id: `old-write-${index}`, name: 'Write', input: { file_path: '/tmp/file', content: 'old' } },
      ])),
      entry('assistant', 'calls', [
        { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } },
        { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/file', content: 'latest' } },
      ]),
      entry('user', 'results', order === 'shell-write' ? [shellResult, writeResult] : [writeResult, shellResult], { toolUseResult: { backgroundTaskId: 'task' } }),
    ].map(value => JSON.stringify(value)).join('\n') + '\n')
    const recovery = await service.getSessionHistoryRecovery(id)
    expect(recovery.completeness?.workspace).toBe(false)
    expect(recovery.completeness?.activity).toBe(false)
    expect(recovery.messages.some(message => message.id === 'results')).toBe(true)
    expect(recovery.messages).toHaveLength(2048)
  })
}

test('clearing history isolates a late memory receipt from the old CLI file descriptor', async () => {
  await writeFile(file, JSON.stringify(entry('user', 'ask', 'old turn', { sessionId: id, cwd: directory })) + '\n')
  const original = await open(file, 'a')
  try {
    await service.clearSessionTranscript(id, directory)
    await original.appendFile(JSON.stringify({
      type: 'memory-saved', subtype: 'memory_saved', sessionId: id, uuid: crypto.randomUUID(),
      writtenPaths: ['stale-topic.md'], timestamp: new Date().toISOString(),
    }) + '\n')
    const cleared = await readFile(file, 'utf8')
    expect(cleared).toContain('session-meta')
    expect(cleared).not.toContain('old turn')
    expect(cleared).not.toContain('stale-topic.md')
  } finally {
    await original.close()
  }
})

test('background memory receipts survive paged and cold history without becoming restored prompts', async () => {
  const saved = {
    type: 'memory-saved', subtype: 'memory_saved', uuid: crypto.randomUUID(), sessionId: id,
    timestamp: '2026-01-01T00:00:01.000Z', writtenPaths: ['/fixture/memory/topics.md'], verb: 'Improved',
  }
  const earlier = { ...saved, type: 'system', uuid: crypto.randomUUID(), teamCount: 0 }
  const rows = [
    entry('user', 'ask', 'remember this'), earlier,
    { ...saved, uuid: 'wrong', sessionId: 'another-session' },
    { ...saved, uuid: 'invalid', writtenPaths: [false, '', 10] },
    { ...saved, uuid: 'side', isSidechain: true },
    { ...saved, uuid: 'fork', forkedFrom: { sessionId: 'source', messageUuid: 'original' } },
    saved, saved, entry('assistant', 'answer', 'ok'),
  ]
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  for (const history of [
    await service.getSessionHistoryPage(id),
    await service.getSessionHistory(id),
    await service.getSessionMessagesWithEvidence(id, { includeSubagents: false }),
  ]) {
    expect(history.messages.map(message => message.id)).toEqual(['ask', earlier.uuid, saved.uuid, 'answer'])
    expect(history.messages[1]?.content).toMatchObject({ subtype: 'memory_saved', teamCount: 0 })
    expect(history.messages[2]).toMatchObject({
      type: 'system', timestamp: saved.timestamp,
      content: { subtype: 'memory_saved', writtenPaths: saved.writtenPaths, verb: 'Improved' },
    })
  }
  const context = await service.getSessionHistoryPage(id, { projectContext: false })
  expect(JSON.stringify(context)).not.toContain('topics.md')
})
