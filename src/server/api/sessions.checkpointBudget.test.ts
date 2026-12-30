import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { LEGACY_TASK_NOTIFICATION_ENTRY_TYPES } from '../../shared/brandCompatibility.js'
import { HISTORY_SCAN_BYTES, readBoundedHistoryPage, streamBoundedHistory } from '../services/boundedSessionHistory.js'

// Checkpoints drop tool output while parsing; everything else stays resident.
const retainedBudget = 24 * 1024 * 1024
const sourceBudget = 256 * 1024 * 1024
const originalEnvironment = { ...process.env }
let sandbox: string
let workDir: string
let configDir: string
let handleSessionsApi: typeof import('./sessions.js').handleSessionsApi
let sessionService: typeof import('../services/sessionService.js').sessionService
let listSessionTurnCheckpoints: typeof import('../services/sessionRewindService.js').listSessionTurnCheckpoints

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'qa-005-checkpoint-budget-'))
  const environment = createSandboxedTestEnvironment(sandbox, {
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  configDir = environment.CLAUDE_CONFIG_DIR!
  workDir = join(sandbox, 'workspace')
  await mkdir(workDir)
  await mkdir(join(configDir, 'projects', 'fixture'), { recursive: true })
  handleSessionsApi = (await import('./sessions.js')).handleSessionsApi
  sessionService = (await import('../services/sessionService.js')).sessionService
  listSessionTurnCheckpoints = (await import('../services/sessionRewindService.js')).listSessionTurnCheckpoints
})

afterAll(async () => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  await rm(sandbox, { recursive: true, force: true })
})

function row(type: string, content: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    uuid: crypto.randomUUID(), type, cwd: workDir,
    timestamp: '2026-10-01T08:00:00.000Z',
    message: { role: type, content }, ...extra,
  }) + '\n'
}

async function createTranscript(
  content: string,
  activityCount = 0,
  totalBytes?: number,
  padding: 'records' | 'toolOutput' = 'records',
) {
  const sessionId = crypto.randomUUID()
  const filePath = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
  const changedPath = join(workDir, `${sessionId}.txt`)
  const entries = [row('user', 'Synthetic history replay; inspect the file')]
  // Like the QA fixture, these are completed Agent records below the per-record
  // budget. Their cumulative activity is allowed to overflow recovery while the
  // small Write remains complete. This never invokes an agent or provider.
  for (let index = 0; index < activityCount; index++) {
    entries.push(row('assistant', [{ type: 'tool_use', id: `agent-${index}`, name: 'Agent', input: {
      description: 'a'.repeat(10 * 1024), subagent_type: 'general-purpose',
    } }]))
    entries.push(row('user', [{ type: 'tool_result', tool_use_id: `agent-${index}`, content: 'Synthetic completed result' }]))
  }
  entries.push(row('assistant', [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: changedPath, content } }]))
  entries.push(row('user', [{ type: 'tool_result', tool_use_id: 'write', content: 'Created successfully' }]))
  entries.push(row('assistant', [{ type: 'text', text: 'Synthetic replay complete' }]))
  if (totalBytes !== undefined && padding === 'toolOutput') {
    // Large Read results, the usual bulk of a long session.
    entries.push(row('assistant', [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: changedPath } }]))
    let remaining = totalBytes - Buffer.byteLength(entries.join(''))
    while (remaining > 0) {
      const line = row('user', [{ type: 'tool_result', tool_use_id: 'read', content: 'x'.repeat(60 * 1024) }])
      entries.push(line)
      remaining -= Buffer.byteLength(line)
    }
  } else if (totalBytes !== undefined) {
    let remaining = totalBytes - Buffer.byteLength(entries.join(''))
    const overhead = Buffer.byteLength(JSON.stringify({ type: 'progress', padding: '' }) + '\n')
    while (remaining > 0) {
      const bytes = Math.min(60 * 1024, remaining)
      if (bytes < overhead) throw new Error('Invalid fixture padding')
      entries.push(JSON.stringify({ type: 'progress', padding: 'x'.repeat(bytes - overhead) }) + '\n')
      remaining -= bytes
    }
  }
  const transcript = entries.join('')
  await writeFile(filePath, transcript)
  await writeFile(changedPath, content)
  return { sessionId, fileName: `${sessionId}.txt`, bytes: Buffer.byteLength(transcript) }
}

async function get(sessionId: string, resource: string) {
  const request = new Request(`http://localhost/api/sessions/${sessionId}/${resource}`)
  const url = new URL(request.url)
  return handleSessionsApi(request, url, url.pathname.split('/').filter(Boolean))
}

async function rewindFixture(mode: 'conversation' | 'both') {
  const sessionId = crypto.randomUUID()
  const keep = crypto.randomUUID()
  const target = crypto.randomUUID()
  const directory = join(configDir, 'projects', 'fixture')
  const file = join(directory, sessionId + '.jsonl')
  const history = join(configDir, 'file-history', sessionId)
  const name = sessionId + '.txt'
  const edited = join(workDir, name)
  const timestamp = '2026-10-01T08:00:00.000Z'
  const snapshot = (messageId: string, update = false) => JSON.stringify({
    type: 'file-history-snapshot', messageId: update ? crypto.randomUUID() : messageId,
    isSnapshotUpdate: update, snapshot: {
      messageId, timestamp, trackedFileBackups: messageId === keep ? {} : {
        [name]: { version: 1, backupTime: timestamp, backupFileName: 'edited@v1' },
      },
    },
  }) + '\n'
  const retained = snapshot(keep) + row('user', 'read only', { uuid: keep, sessionId })
  const source = retained + snapshot(target) + row('user', 'edit', { uuid: target, sessionId }) +
    row('assistant', 'done', { parentUuid: target, sessionId }) + snapshot(target, true)
  await mkdir(history, { recursive: true })
  await writeFile(join(history, 'edited@v1'), 'before')
  await writeFile(edited, 'after')
  await writeFile(file, source)
  const submit = (body: object) => {
    const url = new URL(`http://localhost/api/sessions/${sessionId}/rewind`)
    const request = new Request(url, {
      method: 'POST', body: JSON.stringify({ mode, targetUserMessageId: target, ...body }),
    })
    return handleSessionsApi(request, url, url.pathname.split('/').filter(Boolean))
  }
  const preview = await submit({ dryRun: true })
  expect(preview.status).toBe(200)
  const { previewToken } = await preview.json() as { previewToken: string }
  return { sessionId, directory, file, edited, source, retained, confirm: () => submit({ previewToken }) }
}

test.each(['conversation', 'both'] as const)('preserves a late primary message during the final %s signature read', async mode => {
  const { sessionId, directory, file, edited, source, confirm } = await rewindFixture(mode)
  const addition = row('user', 'arrived while reading child transcripts', { sessionId })
  const staged = async () => (await readdir(directory)).filter(name => name.startsWith(sessionId + '.jsonl.rewind-'))
  const signature = sessionService.getSessionMessagesSignature.bind(sessionService)
  let appended = false
  const read = spyOn(sessionService, 'getSessionMessagesSignature').mockImplementation(async id => {
    const result = await signature(id)
    if (id === sessionId && !appended && (await staged()).length) {
      appended = true
      await appendFile(file, addition)
    }
    return result
  })
  try {
    const response = await confirm()
    expect(appended).toBe(true)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'REWIND_PREVIEW_CHANGED' })
    expect(await readFile(file, 'utf8')).toBe(source + addition)
    expect(await readFile(edited, 'utf8')).toBe('after')
    expect(await staged()).toEqual([])
  } finally {
    read.mockRestore()
  }
})

test('conversation rewind drops the removed prompt’s checkpoints and updates, retaining earlier evidence', async () => {
  const { file, edited, retained, confirm } = await rewindFixture('conversation')
  expect((await confirm()).status).toBe(200)
  expect(await readFile(edited, 'utf8')).toBe('after')
  expect(await readFile(file, 'utf8')).toBe(retained)
})

test('conversation rewind preserves original bytes and line endings even across physical read boundaries', async () => {
  const sessionId = crypto.randomUUID()
  const target = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const first = row('user', '保留原文', { sessionId }).trimEnd()
  const kept = Buffer.concat([
    Buffer.from(first + ' '.repeat(64 * 1024 - 1 - Buffer.byteLength(first)) + '\r\n'),
    Buffer.from('\r\n' + ' '.repeat(64 * 1024 - 4) + '损坏的记录'),
    Buffer.from([0xff, 0xc0, 0x0a]),
    Buffer.from(row('assistant', 'keep', { sessionId }).replace('\n', '\r')),
  ])
  const removed = Buffer.from(row('user', 'remove', { uuid: target, sessionId }).trimEnd())
  const tail = Buffer.from('{"type":"custom-title","customTitle":"未添加换行"}')
  const padding = Buffer.alloc(64 * 1024 - (kept.length + removed.length + 1) % (64 * 1024), 32)
  await writeFile(file, Buffer.concat([kept, removed, padding, Buffer.from('\r\n'), tail]))
  const response = await rewindConversation(sessionId, { targetUserMessageId: target })
  expect(response.status).toBe(200)
  const retained = Buffer.concat([kept, tail])
  const result = await readFile(file)
  expect(result.subarray(0, retained.length).equals(retained)).toBe(true)
  // A retained final row without a terminator needs one before its next append.
  await sessionService.renameSession(sessionId, 'new title')
  const appended = (await readFile(file)).subarray(retained.length).toString('utf8')
  expect(appended[0]).toBe('\n')
  expect(JSON.parse(appended)).toMatchObject({ type: 'custom-title', customTitle: 'new title' })
})

function rewindConversation(sessionId: string, selector: object) {
  const url = new URL(`http://localhost/api/sessions/${sessionId}/rewind`)
  return handleSessionsApi(new Request(url, {
    method: 'POST', body: JSON.stringify({ mode: 'conversation', ...selector }),
  }), url, url.pathname.split('/').filter(Boolean))
}

async function previewAndRewind(sessionId: string, targetUserMessageId: string) {
  const preview = await rewindConversation(sessionId, { targetUserMessageId, dryRun: true })
  expect(preview.status).toBe(200)
  const { previewToken } = await preview.json() as { previewToken: string }
  expect(previewToken).toBeString()
  const result = await rewindConversation(sessionId, { targetUserMessageId, previewToken })
  expect(result.status).toBe(200)
}

test.each(['snip', 'compact'] as const)('rewind removes a later %s boundary before CLI resume', async kind => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const first = crypto.randomUUID()
  const reply = crypto.randomUUID()
  const target = crypto.randomUUID()
  const boundary = crypto.randomUUID()
  const prior = JSON.stringify({
    type: 'system', sessionId, uuid: crypto.randomUUID(), parentUuid: null,
    snipMetadata: { removedUuids: [crypto.randomUUID()] }, timestamp: '2026-10-01T07:59:00Z',
  }) + '\n'
  const kept = prior + row('user', 'first', { sessionId, uuid: first, parentUuid: null }) +
    row('assistant', 'reply', { sessionId, uuid: reply, parentUuid: first })
  const control = kind === 'snip'
    ? { parentUuid: target, snipMetadata: { removedUuids: [first] } }
    : { subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: target,
        compactMetadata: { preservedSegment: { headUuid: reply, tailUuid: reply, anchorUuid: boundary } } }
  const extension = '  ' + JSON.stringify({ type: 'future-extension', sessionId, data: 'keep' }) + '\r\n'
  await writeFile(file, kept + row('user', 'remove', { sessionId, uuid: target, parentUuid: reply }) +
    JSON.stringify({ type: 'system', sessionId, uuid: boundary, ...control, timestamp: '2026-10-01T08:01:00Z' }) +
    '\n' + extension)
  await previewAndRewind(sessionId, target)
  expect((await sessionService.getSessionMessages(sessionId)).map(message => message.id)).toEqual([first, reply])
  const { loadMessagesFromJsonlPath } = await import('../../utils/conversationRecovery.js')
  const reopened = await loadMessagesFromJsonlPath(file)
  expect(reopened.messages.map(message => message.uuid)).toEqual([first, reply])
  expect(await readFile(file, 'utf8')).toBe(kept + extension)
})

test('rewind keeps earlier context state and session settings without advertising the removed prompt', async () => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const first = crypto.randomUUID()
  const target = crypto.randomUUID()
  const record = (type: string, extra: object) => JSON.stringify({ type, sessionId, ...extra }) + '\n'
  const state = (uuid: string, text: string) => record('last-prompt', { lastPrompt: text }) +
    record('task-summary', { summary: text }) + record('marble-origami-snapshot', { staged: [], armed: false }) +
    record('marble-origami-commit', { summaryUuid: uuid, summary: text })
  const evidence = (uuid: string) => record('attribution-snapshot', { messageId: uuid }) +
    record('summary', { leafUuid: uuid, summary: uuid })
  const kept = row('user', 'first', { sessionId, uuid: first }) + state(first, 'first')
  const tail = record('custom-title', { customTitle: 'renamed' }) + record('session-meta', { workDir }) + evidence(first)
  await writeFile(file, kept + row('user', 'remove', { sessionId, uuid: target }) +
    state(target, 'removed') + evidence(target) + tail)
  await previewAndRewind(sessionId, target)
  expect(await readFile(file, 'utf8')).toBe(kept + tail)
  expect(await sessionService.getCustomTitle(sessionId)).toBe('renamed')
})

test('rewind removes notifications owned by discarded calls but retains late results for earlier work', async () => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const target = crypto.randomUUID()
  const task = (id: string, name = 'Bash') => ({ type: 'tool_use', id, name, input: { run_in_background: true } })
  const record = (type: string, data: object) => JSON.stringify({ type, sessionId, ...data }) + '\n'
  const notice = (toolUseId: string, ownerAgentId?: string, type = 'agentmates-task-notification') =>
    record(type, { isMeta: true, taskNotification: { toolUseId, ownerAgentId, status: 'completed' } })
  const queued = '<task-notification><task-id>task-1</task-id><tool-use-id>queued</tool-use-id><status>completed</status></task-notification>'
  const keep = row('user', 'first', { sessionId }) + row('assistant', [task('early')], { sessionId })
  const discard = row('user', 'second', { sessionId, uuid: target }) +
    row('assistant', [task('late'), task('queued'), task('legacy'), task('spawn', 'Agent')], { sessionId }) +
    row('user', [{ type: 'tool_result', tool_use_id: 'spawn', content: 'agentId: removed-child' }], { sessionId }) +
    notice('late') + notice('legacy', undefined, LEGACY_TASK_NOTIFICATION_ENTRY_TYPES[0]) + notice('early', 'removed-child') +
    record('queue-operation', { operation: 'enqueue', content: queued }) +
    record('attachment', { uuid: crypto.randomUUID(), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: queued } })
  const saved = notice('early') + notice('late', 'unrelated-child')
  await writeFile(file, keep + discard + saved)
  const history = () => get(sessionId, 'history-recovery').then(response => response.json())
  expect(await history()).toMatchObject({ taskNotifications: expect.arrayContaining([expect.objectContaining({ toolUseId: 'queued' })]) })
  await previewAndRewind(sessionId, target)
  expect(await history()).toMatchObject({
    taskNotifications: [{ toolUseId: 'early' }, { toolUseId: 'late', ownerAgentId: 'unrelated-child' }],
  })
  expect(await readFile(file, 'utf8')).toBe(keep + saved)
})

test('rewind preserves legacy nested notifications when later root calls reuse a leaf id', async () => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const target = crypto.randomUUID()
  const call = (id: string, name = 'Agent') => row('assistant', [
    { type: 'tool_use', id, name, input: { run_in_background: true } },
  ], { sessionId })
  const result = (id: string, agent: string) => row('user', [
    { type: 'tool_result', tool_use_id: id, content: 'agentId: ' + agent },
  ], { sessionId })
  const notice = (toolUseId: string, taskId?: string) => JSON.stringify({
    type: 'agentmates-task-notification', sessionId, isMeta: true,
    taskNotification: { toolUseId, taskId, status: 'completed' },
  }) + '\n'
  const before = row('user', 'first', { sessionId }) + call('parent') + result('parent', 'retained-parent') +
    notice('Agent:0', 'early-child')
  const late = notice('Agent:1', 'late-child') + notice('Agent:2') + notice('shell', 'unrelated-task')
  const discarded = row('user', 'second', { sessionId, uuid: target }) +
    call('Agent:0') + call('Agent:1') + result('Agent:1', 'new-child') + call('Agent:2') +
    call('shell', 'Bash') + row('user', [
      { type: 'tool_result', tool_use_id: 'shell', content: 'background' },
    ], { sessionId, toolUseResult: { backgroundTaskId: 'new-task' } }) +
    notice('Agent:1', 'new-child') + notice('shell', 'new-task')
  await writeFile(file, before + discarded + late)
  await previewAndRewind(sessionId, target)
  expect(await readFile(file, 'utf8')).toBe(before + late)
})

test('rewind preview and confirmation enforce the same retained budget before stopping the writer', async () => {
  const { sessionId } = await createTranscript('too large\n', 0, retainedBudget + 1024 * 1024)
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const original = Bun.file(file).size
  const { conversationService } = await import('../services/conversationService.js')
  const stop = spyOn(conversationService, 'stopSessionAndWait')
  try {
    for (const dryRun of [true, false]) {
      const response = await rewindConversation(sessionId, { userMessageIndex: 0, dryRun })
      expect(response.status).toBe(413)
      expect(await response.json()).toMatchObject({ error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' })
      expect(Bun.file(file).size).toBe(original)
    }
    expect(stop).not.toHaveBeenCalled()
  } finally {
    stop.mockRestore()
  }
}, 20_000)

for (const size of [380_000, 8_509_008]) {
  test(`small edits of a ${size}-byte file fit the workspace, phone and export budgets`, async () => {
    const sessionId = crypto.randomUUID()
    const file = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
    const fileName = `${sessionId}.txt`
    const filePath = join(workDir, fileName)
    const originalFile = 'old\n' + 'x'.repeat(size - 4)
    const patch = [{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, lines: ['-old', '+new'] }]
    const result = {
      filePath, oldString: 'old', newString: 'new', structuredPatch: patch,
      userModified: false, replaceAll: false, extra: 'after the original',
    }
    const prompt = row('user', 'Fix the first line')
    const turn = [
      row('assistant', [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: {
        file_path: filePath, old_string: 'old', new_string: 'new',
      } }]),
      row('user', [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'Updated' }], {
        toolUseResult: { originalFile, ...result },
      }),
      row('assistant', 'Done'),
    ].join('')
    await writeFile(filePath, originalFile.replace('old', 'new'))
    await writeFile(file, prompt)
    const initial = await sessionService.getSessionHistoryPage(sessionId)
    await writeFile(file, turn, { flag: 'a' })
    const follow = await sessionService.getSessionHistoryPage(sessionId, { cursor: initial.page.tailCursor, mediaRefs: true })
    expect(follow.messages.map(message => message.type)).toEqual(['tool_use', 'tool_result', 'assistant'])
    expect(follow.page.tailComplete).toBe(true)
    expect(follow.page.omittedOversizedEntries).toBe(0)
    const workspace = await get(sessionId, 'workspace/status')
    expect(workspace.status).toBe(200)
    expect(await workspace.json()).toMatchObject({
      isGitRepo: false, changedFiles: [{ path: fileName, status: 'modified', additions: 1, deletions: 1 }],
    })
    for (const mode of ['mode=full', 'media=ref', 'mode=page']) {
      const response = await get(sessionId, 'messages?' + mode)
      expect(response.status).toBe(200)
      const json = await response.text()
      expect(Buffer.byteLength(json)).toBeLessThan(12_000)
      const page = JSON.parse(json)
      expect(page.page.historyComplete).toBe(true)
      expect(page.messages).toHaveLength(4)
      expect(page.messages[2].content).toEqual([{ type: 'tool_result', tool_use_id: 'edit-1', content: 'Updated' }])
      expect(page.messages[2].toolUseResult).toEqual(result)
    }
    expect(await readFile(file, 'utf8')).toBe(prompt + turn)
  }, 15_000)
}

test('keeps unrelated tool output and does not turn oversized answers into edits', async () => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
  const other = { originalFile: 'answer', filePath: 'user-choice', answers: { first: 'blue' } }
  const block = [{ type: 'tool_result', tool_use_id: 'ask', content: 'blue' }]
  await writeFile(file,
    row('user', block, { toolUseResult: other }) +
    row('user', block, { toolUseResult: { ...other, originalFile: 'z'.repeat(9 * 1024 * 1024) } }),
  )
  const { messages, page } = await sessionService.getSessionHistoryPage(sessionId, { full: true })
  expect(messages).toHaveLength(1)
  expect(messages[0]?.toolUseResult).toEqual(other)
  expect(page.omittedOversizedEntries).toBe(1)
  expect(page.historyComplete).toBe(false)
})

test('a large Write keeps UTF-8, the new content and all extensions across interrupted follow reads', async () => {
  const sessionId = crypto.randomUUID()
  const file = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
  const prompt = row('user', 'Replace a draft')
  await writeFile(file, prompt)
  const initial = await sessionService.getSessionHistoryPage(sessionId)
  const result = {
    type: 'update', filePath: join(workDir, '写作.md'), content: '确认 ✓', structuredPatch: [],
    details: { nested: { originalFile: 'kept' }, ['键'.repeat(300)]: 'extension', '\0unselected': true },
  }
  const content = [{ type: 'tool_result', tool_use_id: 'write', content: '完成 📄' }]
  const body = row('user', content, { toolUseResult: { originalFile: '段落\n📄'.repeat(800_000), ...result } })
  await writeFile(file, body.slice(0, -3), { flag: 'a' })
  const partial = await sessionService.getSessionHistoryPage(sessionId, { cursor: initial.page.tailCursor })
  expect(partial.messages).toEqual([])
  expect(partial.page.omittedOversizedEntries).toBe(0)
  await writeFile(file, body.slice(-3), { flag: 'a' })
  const completed = await sessionService.getSessionHistoryPage(sessionId, { cursor: partial.page.tailCursor })
  expect(completed.messages).toHaveLength(1)
  expect(completed.messages[0]?.content).toEqual(content)
  expect(completed.messages[0]?.toolUseResult).toEqual(result)
  expect(completed.page.omittedOversizedEntries).toBe(0)
  const again = await sessionService.getSessionHistoryPage(sessionId, { cursor: completed.page.tailCursor })
  expect(again.messages).toEqual([])
  const stopped = new AbortController()
  stopped.abort(new Error('Cancel history'))
  await expect(sessionService.getSessionHistoryPage(sessionId, { signal: stopped.signal })).rejects.toThrow('Cancel history')
  const failure = new Error('stop recovery')
  await expect(streamBoundedHistory(file, entry => {
    if (entry.toolUseResult) throw failure
  }, undefined, { projectFileResults: true })).rejects.toBe(failure)
  expect((await readBoundedHistoryPage(file)).page.omittedOversizedEntries).toBe(1)
  expect(await readFile(file, 'utf8')).toBe(prompt + body)
}, 15_000)

test('a file result above the scan ceiling is counted once and paging continues on both sides', async () => {
  const file = join(configDir, 'projects', 'fixture', `${crypto.randomUUID()}.jsonl`)
  const large = row('user', [{ type: 'tool_result', tool_use_id: 'big', content: 'OK' }], {
    toolUseResult: {
      filePath: 'huge', structuredPatch: [], oldString: 'a', newString: 'b',
      originalFile: 'a'.repeat(HISTORY_SCAN_BYTES + 10_000),
    },
  })
  await writeFile(file, row('user', 'before'))
  const initial = await readBoundedHistoryPage(file, { projectFileResults: true })
  await writeFile(file, large + row('assistant', 'after'), { flag: 'a' })
  for (const cursor of [undefined, initial.page.tailCursor]) {
    const first = await readBoundedHistoryPage(file, { cursor, projectFileResults: true })
    expect(first.page.scannedBytes).toBeLessThanOrEqual(HISTORY_SCAN_BYTES)
    expect(first.page.omittedOversizedEntries).toBe(1)
    const next = cursor ? first.page.tailCursor : first.page.nextCursor
    expect(next).toBeTruthy()
    const second = await readBoundedHistoryPage(file, { cursor: next!, projectFileResults: true })
    expect(second.page.omittedOversizedEntries).toBe(0)
    expect(second.entries.map(item => item.entry.message)).toEqual([
      cursor ? { role: 'assistant', content: 'after' } : { role: 'user', content: 'before' },
    ])
  }
})

test('QA-005 keeps the full checkpoint limit while retaining bounded workspace files after activity overflow', async () => {
  // Agent calls are retained: their results link subagent transcripts.
  const fixture = await createTranscript('QA retained workspace evidence\n', 2600)
  expect(fixture.bytes).toBeGreaterThan(retainedBudget)
  const checkpoints = await get(fixture.sessionId, 'turn-checkpoints')
  expect(checkpoints.status).toBe(413)
  expect(await checkpoints.json()).toMatchObject({ error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' })
  const workspace = await get(fixture.sessionId, 'workspace/status')
  expect(workspace.status).toBe(200)
  expect(await workspace.json()).toMatchObject({
    state: 'ok', isGitRepo: false,
    changedFiles: [{ path: fixture.fileName, status: 'added', additions: 1, deletions: 0 }],
  })
  const file = await get(fixture.sessionId, `workspace/file?path=${fixture.fileName}`)
  expect(file.status).toBe(200)
  expect(await file.json()).toMatchObject({ state: 'ok', content: 'QA retained workspace evidence\n' })
  // A current-content preview is safe; a claimed turn baseline still requires
  // the full checkpoint evidence and must not sneak past its original budget.
  expect((await get(fixture.sessionId, `turn-checkpoints/diff?userMessageIndex=0&path=${fixture.fileName}`)).status).toBe(413)
}, 20_000)

test('QA-005 oversized Write remains conservative even though the current file is readable', async () => {
  const fixture = await createTranscript('x'.repeat(128 * 1024), 2600)
  const workspace = await get(fixture.sessionId, 'workspace/status')
  expect(workspace.status).toBe(413)
  expect(await workspace.json()).toMatchObject({ error: 'HISTORY_WORKSPACE_LIMIT' })
  const file = await get(fixture.sessionId, `workspace/file?path=${fixture.fileName}`)
  expect(file.status).toBe(200)
  expect(await file.json()).toMatchObject({ state: 'ok', size: 128 * 1024 })
  const checkpoints = await get(fixture.sessionId, 'turn-checkpoints')
  expect(checkpoints.status).toBe(413)
  expect(await checkpoints.json()).toMatchObject({ error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' })
}, 20_000)

async function expectPreviewOf(sessionId: string, fileName: string) {
  const checkpoints = await get(sessionId, 'turn-checkpoints')
  expect(checkpoints.status).toBe(200)
  const body = await checkpoints.json() as { checkpoints: Array<{ code: { filesChanged: string[] } }> }
  expect(body.checkpoints[0]?.code.filesChanged).toContain(join(workDir, fileName))
  const diff = await get(sessionId, `turn-checkpoints/diff?userMessageIndex=0&path=${fileName}`)
  expect(diff.status).toBe(200)
}

async function expectPreviewRejected(sessionId: string) {
  const response = await get(sessionId, 'turn-checkpoints')
  expect(response.status).toBe(413)
  expect(await response.json()).toMatchObject({ error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' })
}

test('previews a session whose bulk is tool output far past the retained budget', async () => {
  const fixture = await createTranscript('output heavy\n', 0, 2 * retainedBudget, 'toolOutput')
  expect(fixture.bytes).toBeGreaterThan(2 * retainedBudget)
  await expectPreviewOf(fixture.sessionId, fixture.fileName)
}, 20_000)

test('previews retained records under the budget and rejects them over it', async () => {
  const admitted = await createTranscript('boundary\n', 0, retainedBudget - 1024 * 1024)
  await expectPreviewOf(admitted.sessionId, admitted.fileName)
  const rejected = await createTranscript('boundary\n', 0, retainedBudget + 1024 * 1024)
  await expectPreviewRejected(rejected.sessionId)
}, 20_000)

test('rejects a source above its budget without reading it', async () => {
  const fixture = await createTranscript('oversized source\n', 0, undefined)
  // Sparse and newline-free: parsing it would build one 256 MiB line.
  await truncate(join(configDir, 'projects', 'fixture', `${fixture.sessionId}.jsonl`), sourceBudget + 1)
  await expectPreviewRejected(fixture.sessionId)
}, 20_000)

type SnapshotRecord = { messageId: string; backups: Record<string, string>; update?: boolean }

/** Snapshot-only session: each record maps tracked paths to backup contents. */
async function createSnapshotSession(records: SnapshotRecord[], current: Record<string, string>) {
  const sessionId = crypto.randomUUID()
  const historyDir = join(configDir, 'file-history', sessionId)
  await mkdir(historyDir, { recursive: true })
  const backupNames = new Map<string, string>()
  const lines: string[] = []
  for (const record of records) {
    const trackedFileBackups: Record<string, unknown> = {}
    for (const [trackingPath, content] of Object.entries(record.backups)) {
      let name = backupNames.get(content)
      if (!name) {
        name = `backup-${backupNames.size}@v1`
        backupNames.set(content, name)
        await writeFile(join(historyDir, name), content)
      }
      trackedFileBackups[trackingPath] = { backupFileName: name, version: 1, backupTime: '2026-10-01T08:00:00.000Z' }
    }
    lines.push(JSON.stringify({
      type: 'file-history-snapshot', messageId: record.messageId, isSnapshotUpdate: record.update === true,
      snapshot: { messageId: record.messageId, trackedFileBackups, timestamp: '2026-10-01T08:00:00.000Z' },
    }) + '\n')
    if (!record.update) {
      lines.push(row('user', `turn ${record.messageId}`, { uuid: record.messageId }))
      lines.push(row('assistant', [{ type: 'text', text: 'done' }]))
    }
  }
  for (const [relativePath, content] of Object.entries(current)) await writeFile(join(workDir, relativePath), content)
  await writeFile(join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`), lines.join(''))
  return sessionId
}

async function workspaceChanges(sessionId: string) {
  const response = await get(sessionId, 'workspace/status')
  expect(response.status).toBe(200)
  const body = await response.json() as { changedFiles: Array<{ path: string; additions: number; deletions: number }> }
  return body.changedFiles
}

test('workspace status lists changes of a session with more snapshots than the old record budget', async () => {
  // Each snapshot repeats every tracked file, so 1200 turns x 30 files is far
  // past the former 1000-record / 2 MB snapshot budget.
  const prefix = `many-${crypto.randomUUID().slice(0, 8)}`
  const tracked = Object.fromEntries(Array.from({ length: 30 }, (_, file) => [`${prefix}-${file}.txt`, `base ${file}\n`]))
  const records = Array.from({ length: 1200 }, () => ({ messageId: crypto.randomUUID(), backups: tracked }))
  const sessionId = await createSnapshotSession(records, {
    ...tracked,
    [`${prefix}-0.txt`]: 'base 0\nchanged\n',
    [`${prefix}-1.txt`]: 'base 1\nchanged\n',
  })
  const changes = (await workspaceChanges(sessionId)).filter((change) => change.path.startsWith(prefix))
  expect(changes).toEqual([
    expect.objectContaining({ path: `${prefix}-0.txt`, additions: 1, deletions: 0 }),
    expect.objectContaining({ path: `${prefix}-1.txt`, additions: 1, deletions: 0 }),
  ])
}, 20_000)

test('workspace baseline follows the earliest message even when its snapshot is updated later', async () => {
  const path = `update-${crypto.randomUUID().slice(0, 8)}.txt`
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  const sessionId = await createSnapshotSession([
    { messageId: first, backups: {} },
    { messageId: second, backups: { [path]: 'two\n' } },
    // An update replaces the first message's snapshot without moving it.
    { messageId: first, backups: { [path]: 'one\n' }, update: true },
  ], { [path]: 'two\nthree\n' })
  const change = (await workspaceChanges(sessionId)).find((candidate) => candidate.path === path)
  expect(change).toMatchObject({ additions: 2, deletions: 1 })
}, 20_000)

test('workspace baseline is reread when a rewind replaces the transcript between passes', async () => {
  const path = `rewound-${crypto.randomUUID().slice(0, 8)}.txt`
  const first = crypto.randomUUID()
  const sessionId = await createSnapshotSession([
    { messageId: first, backups: { [path]: 'one\n' } },
    { messageId: crypto.randomUUID(), backups: { [path]: 'two\n' } },
  ], { [path]: 'two\nthree\n' })
  const transcriptPath = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
  const service = sessionService as unknown as { forEachSnapshotLine: (...args: unknown[]) => Promise<void> }
  const readLines = service.forEachSnapshotLine.bind(sessionService)
  let passes = 0
  const spy = spyOn(service, 'forEachSnapshotLine').mockImplementation(async (...args: unknown[]) => {
    await readLines(...args)
    if (++passes !== 1) return
    // Like a rewind: write a replacement and rename it over the transcript,
    // here with a leading record that shifts every line number.
    const replacement = `${transcriptPath}.rewind.tmp`
    await writeFile(replacement, `${JSON.stringify({ type: 'progress' })}\n${await readFile(transcriptPath, 'utf8')}`)
    await rename(replacement, transcriptPath)
  })
  try {
    const change = (await workspaceChanges(sessionId)).find((candidate) => candidate.path === path)
    expect(change).toMatchObject({ additions: 2, deletions: 1 })
    // Two passes over the replaced read, two over the reread.
    expect(passes).toBe(4)
  } finally { spy.mockRestore() }
}, 20_000)

test('a snapshot-heavy session is charged against the retained budget', async () => {
  // No tool output at all: every byte is snapshots repeating 400 tracked files.
  const prefix = `heavy-${crypto.randomUUID().slice(0, 8)}`
  const tracked = Object.fromEntries(Array.from({ length: 400 }, (_, file) => [`${prefix}-${file}.txt`, 'same\n']))
  const records = Array.from({ length: 700 }, () => ({ messageId: crypto.randomUUID(), backups: tracked }))
  const sessionId = await createSnapshotSession(records, {})
  await expectPreviewRejected(sessionId)
}, 20_000)

test('a cancelled checkpoint listing stops while reading the transcript', async () => {
  const fixture = await createTranscript('cancelled\n')
  const hydrate = spyOn(sessionService as unknown as { entriesToMessages: () => unknown }, 'entriesToMessages')
  try {
    await expect(listSessionTurnCheckpoints(fixture.sessionId, AbortSignal.abort())).rejects.toThrow()
    expect(hydrate).not.toHaveBeenCalled()
  } finally { hydrate.mockRestore() }
})
