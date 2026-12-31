import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert/strict'
import { appendFileSync, constants, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'

const originalEnvironment = { ...process.env }
let sandbox: string
let workDir: string
let configDir: string
let handleSessionsApi: typeof import('./sessions.js').handleSessionsApi
let openFile: ReturnType<typeof spyOn<typeof fs, 'open'>>
let mobileSidecar: ReturnType<typeof spyOn<typeof import('../../utils/desktopBundledCli.js'), 'isMobileSidecar'>>

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'session-rewind-'))
  const environment = createSandboxedTestEnvironment(sandbox, {
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  configDir = environment.CLAUDE_CONFIG_DIR!
  workDir = join(sandbox, 'workspace')
  await mkdir(workDir)
  await mkdir(join(configDir, 'projects', 'fixture'), { recursive: true })
  mobileSidecar = spyOn(await import('../../utils/desktopBundledCli.js'), 'isMobileSidecar')
  // Install the spy before the rewind service binds its file operations.
  openFile = spyOn(fs, 'open')
  handleSessionsApi = (await import('./sessions.js')).handleSessionsApi
})

afterAll(async () => {
  openFile.mockRestore()
  mobileSidecar.mockRestore()
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  await rm(sandbox, { recursive: true, force: true })
})

function row(type: string, content: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    uuid: crypto.randomUUID(),
    type,
    cwd: workDir,
    timestamp: '2026-10-01T08:00:00.000Z',
    message: { role: type, content },
    ...extra,
  }) + '\n'
}

/** A two-prompt session: prompt 0 then prompt 1, with one user message per prompt. */
async function createTwoPromptSession() {
  const sessionId = crypto.randomUUID()
  const firstId = crypto.randomUUID()
  const secondId = crypto.randomUUID()
  const transcript =
    row('user', 'first prompt', { uuid: firstId }) +
    row('assistant', 'first answer') +
    row('user', 'second prompt', { uuid: secondId }) +
    row('assistant', 'second answer')
  await writeFile(
    join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`),
    transcript,
  )
  return { sessionId, firstId, secondId }
}

function post(sessionId: string, body: unknown, signal?: AbortSignal, deviceSignal?: AbortSignal, isDeviceCurrent?: () => boolean) {
  const request = new Request(`http://localhost/api/sessions/${sessionId}/rewind`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const url = new URL(request.url)
  return handleSessionsApi(request, url, url.pathname.split('/').filter(Boolean), { deviceSignal, isDeviceCurrent })
}

async function errorBody(response: Response) {
  return (await response.json()) as { error?: string; message?: string }
}

/** ApiError carries the human-readable text in `message`; `error` is the code. */
async function errorText(response: Response) {
  const body = await errorBody(response)
  return body.message ?? body.error ?? ''
}

async function createFileRewind(unchanged = false, missingPath?: string) {
  const { sessionService } = await import('../services/sessionService.js')
  const sessionId = crypto.randomUUID()
  const targetUserMessageId = crypto.randomUUID()
  const folder = join(workDir, sessionId)
  const history = join(configDir, 'file-history', sessionId)
  const transcript = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  const firstName = missingPath ?? 'first.bin'
  const first = join(folder, firstName)
  const second = join(folder, 'second.txt')
  const backup = join(history, 'first@v1')
  await mkdir(folder)
  await mkdir(history, { recursive: true })
  await writeFile(backup, Buffer.from([0, 1]))
  await writeFile(join(history, 'second@v1'), 'before\r\n')
  if (!missingPath) await writeFile(first, Buffer.from([0, unchanged ? 1 : 0xfe]))
  await writeFile(second, unchanged ? 'before\r\n' : 'after\r\n')
  const timestamp = '2026-10-01T08:00:00.000Z'
  const snapshot = {
    messageId: targetUserMessageId, timestamp,
    trackedFileBackups: {
      [firstName]: { backupFileName: 'first@v1', version: 1, backupTime: timestamp },
      'second.txt': { backupFileName: 'second@v1', version: 1, backupTime: timestamp },
    },
  }
  await writeFile(transcript,
    JSON.stringify({ type: 'file-history-snapshot', messageId: targetUserMessageId, snapshot, isSnapshotUpdate: false }) + '\n' +
    row('user', 'edit files', { uuid: targetUserMessageId, cwd: folder, sessionId }) +
    row('assistant', 'done', { cwd: folder, sessionId, parentUuid: targetUserMessageId }),
  )
  const selector = {
    targetUserMessageId, userMessageIndex: 0, expectedContent: 'edit files',
    expectedUserMessageCount: 1, expectedLastUserMessageId: targetUserMessageId,
  }
  const preview = async () => {
    const response = await post(sessionId, { ...selector, dryRun: true })
    expect(response.status).toBe(200)
    return await response.json() as {
      previewToken: string
      restoreRevision?: string
      restoreAvailable: boolean
      code: { filesChanged: string[] }
    }
  }
  const execute = (expectedRestoreRevision?: string, mode = 'both', previewToken?: string) =>
    post(sessionId, { ...selector, mode, expectedRestoreRevision, previewToken })
  const state = async () => ({
    first: await readFile(first).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    }),
    second: await readFile(second),
    transcript: await readFile(transcript),
    messages: await sessionService.getSessionMessages(sessionId),
  })
  return { sessionId, selector, transcript, first, second, backup, preview, execute, state }
}

test.each(['external', 'backup changed', 'missing backup', 'deleted', 'new change', 'reverted', 'during drain'])(
  'rewind validates the preview before any write or trim: %s',
  async change => {
    const { conversationService } = await import('../services/conversationService.js')
    const fixture = await createFileRewind(change === 'new change')
    const preview = await fixture.preview()
    expect(preview.restoreAvailable).toBe(true)
    expect(preview.code.filesChanged).toHaveLength(change === 'new change' ? 0 : 2)
    const edit = () => writeFile(fixture.first, Buffer.from([0, 0xff]))
    if (change === 'external' || change === 'new change') await edit()
    if (change === 'backup changed') await writeFile(fixture.backup, Buffer.from([0, 2]))
    if (change === 'missing backup') await unlink(fixture.backup)
    if (change === 'deleted') await unlink(fixture.first)
    if (change === 'reverted') await writeFile(fixture.first, await readFile(fixture.backup))
    const before = await fixture.state()
    const stop = change === 'during drain'
      ? spyOn(conversationService, 'stopSessionAndWait').mockImplementation(edit)
      : undefined
    try {
      const result = await fixture.execute(preview.restoreRevision)
      expect(result.status).toBe(change === 'missing backup' ? 400 : 409)
      expect(await errorText(result)).toContain('conversation only')
      expect(preview.restoreRevision).toBeTruthy()
      if (change === 'during drain') before.first = Buffer.from([0, 0xff])
      expect(await fixture.state()).toEqual(before)
    } finally {
      stop?.mockRestore()
    }
  },
)

test.each(['first', 'backup'] as const)(
  'rewind detects a mode change to the %s file',
  async key => {
    if (process.platform === 'win32') return
    const fixture = await createFileRewind()
    const preview = await fixture.preview()
    const mode = (await stat(fixture[key])).mode & 0o777
    await chmod(fixture[key], mode ^ 0o100)
    const before = await fixture.state()
    expect((await fixture.execute(preview.restoreRevision)).status).toBe(409)
    expect(await fixture.state()).toEqual(before)
    expect((await stat(fixture[key])).mode & 0o777).toBe(mode ^ 0o100)
  },
)

test.each(['backup during preflight', 'last file during preflight', 'file at open', 'file between writes'])(
  'rewind preserves a late external edit to a %s and rolls back earlier files',
  async change => {
    const fixture = await createFileRewind()
    const preview = await fixture.preview()
    const before = await fixture.state()
    const realOpen = openFile.getMockImplementation()!
    let staged = 0
    let edits = 0
    let published: Buffer | undefined
    const external = Buffer.from('external edit\n')
    openFile.mockImplementation(async (...args) => {
      const [path, flags] = args
      // Rewind stages bytes under an exclusive name, then reopens the live
      // file for verification immediately before replacing it.
      if (flags === 'wx' && typeof path === 'string' && dirname(path) === dirname(fixture.first)) staged++
      if (edits) return realOpen(...args)
      let editPath: string | undefined
      if (path === fixture.second && typeof flags === 'number' && (flags & constants.O_WRONLY)) {
        if (change === 'backup during preflight') editPath = fixture.backup
        if (change === 'last file during preflight') editPath = fixture.second
      }
      if (change === 'file at open' && staged === 1 && path === fixture.first) editPath = fixture.first
      if (change === 'file between writes' && staged === 2) {
        published = await readFile(fixture.first)
        editPath = fixture.second
      }
      const handle = await realOpen(...args)
      if (editPath) {
        try {
          await writeFile(editPath, external)
          edits++
        } catch (error) {
          await handle.close()
          throw error
        }
      }
      return handle
    })
    try {
      const response = await fixture.execute(preview.restoreRevision)
      expect(edits).toBe(1)
      expect(response.status).toBe(409)
      if (change === 'file at open') before.first = external
      if (change.endsWith('during preflight')) expect(staged).toBe(0)
      if (change === 'last file during preflight') before.second = external
      if (change === 'file between writes') {
        expect(published).toEqual(Buffer.from([0, 1]))
        before.second = external
      }
      expect(await fixture.state()).toEqual(before)
    } finally {
      openFile.mockImplementation(realOpen)
    }
  },
)

test('a valid preview token or restore revision cannot override a stale counterpart', async () => {
  const fixture = await createFileRewind()
  const first = await fixture.preview()
  await writeFile(fixture.first, 'external')
  const current = await fixture.preview()
  const before = await fixture.state()
  expect((await fixture.execute(first.restoreRevision, 'both', current.previewToken)).status).toBe(409)
  const stale = await fixture.execute(current.restoreRevision, 'code', first.previewToken)
  expect(stale.status).toBe(409)
  expect((await errorBody(stale)).error).toBe('REWIND_PREVIEW_CHANGED')
  expect(await fixture.state()).toEqual(before)
  expect((await fixture.execute(current.restoreRevision, 'both', current.previewToken)).status).toBe(200)
})

test.each(['edited', 'removed', 'mode changed', 'unchanged'])(
  'rewind rollback respects the first restored file when it is %s before the second write fails',
  async change => {
    if (change === 'mode changed' && process.platform === 'win32') return
    const fixture = await createFileRewind()
    const { restoreRevision } = await fixture.preview()
    const before = await fixture.state()
    const originalMode = (await stat(fixture.first)).mode & 0o777
    const external = Buffer.from([0, 0xff])
    const realOpen = openFile.getMockImplementation()!
    let staged = 0
    let restored: Buffer | undefined
    openFile.mockImplementation(async (...args) => {
      const [path, flags] = args
      const handle = await realOpen(...args)
      if (flags === 'wx' && typeof path === 'string' && dirname(path) === dirname(fixture.first) && ++staged === 2) {
        spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          // Interrupt the second staging write after the first file was published.
          await handle.write(Buffer.from('be'))
          restored = await readFile(fixture.first)
          if (change === 'edited') await writeFile(fixture.first, external)
          if (change === 'removed') await unlink(fixture.first)
          if (change === 'mode changed') await chmod(fixture.first, originalMode & ~0o222)
          throw new Error('simulated second write failure')
        })
      }
      return handle
    })
    try {
      const response = await fixture.execute(restoreRevision)
      expect(restored).toEqual(Buffer.from([0, 1]))
      expect(staged).toBe(2)
      expect(readdirSync(dirname(fixture.first)).filter(name => name.startsWith('.rewind-'))).toEqual([])
      const after = await fixture.state()
      expect(after.transcript).toEqual(before.transcript)
      expect(after.messages).toHaveLength(2)
      expect(after.messages).toEqual(before.messages)
      expect(after.second).toEqual(before.second)
      if (change === 'unchanged') {
        expect(after.first).toEqual(before.first)
        expect(response.status).toBe(400)
        return
      }
      if (change === 'edited') expect(after.first).toEqual(external)
      if (change === 'removed') expect(after.first).toBeNull()
      if (change === 'mode changed') {
        deepStrictEqual(after.first, restored)
        expect((await stat(fixture.first)).mode & 0o777).toBe(originalMode & ~0o222)
      }
      expect(response.status).toBe(409)
      expect(await errorText(response)).toContain('Review the files')
    } finally {
      openFile.mockImplementation(realOpen)
      if (change === 'mode changed') await chmod(fixture.first, originalMode)
    }
  },
)

test('rewind rollback continues past a newer edit after transcript trimming fails', async () => {
  const { sessionService } = await import('../services/sessionService.js')
  const fixture = await createFileRewind()
  const { restoreRevision } = await fixture.preview()
  const before = await fixture.state()
  const external = Buffer.from('new work\n')
  const trim = spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementationOnce(async () => {
    await writeFile(fixture.second, external)
    throw new Error('simulated transcript replacement failure')
  })
  try {
    const response = await fixture.execute(restoreRevision)
    expect(trim).toHaveBeenCalledTimes(1)
    expect(await fixture.state()).toEqual({ ...before, second: external })
    expect(response.status).toBe(409)
    expect(await errorText(response)).toContain('Review the files')
  } finally {
    trim.mockRestore()
  }
})

test('a fresh preview, an old client, and explicit conversation-only rewind keep their own behavior', async () => {
  for (const choice of ['fresh', 'legacy', 'conversation']) {
    const fixture = await createFileRewind()
    const first = await fixture.preview()
    expect(first.restoreRevision).toBeTruthy()
    expect((await fixture.preview()).restoreRevision).toBe(first.restoreRevision)
    await writeFile(fixture.first, 'external')
    const fresh = await fixture.preview()
    expect(fresh.restoreRevision).not.toBe(first.restoreRevision)
    if (choice === 'conversation') await unlink(fixture.backup)
    const response = choice === 'conversation'
      ? await fixture.execute(first.restoreRevision, 'conversation')
      : await fixture.execute(choice === 'fresh' ? fresh.restoreRevision : undefined)
    expect(response.status).toBe(200)
    const after = await fixture.state()
    expect(after.messages).toHaveLength(0)
    expect(after.first).toEqual(choice === 'conversation' ? Buffer.from('external') : Buffer.from([0, 1]))
    expect(after.second.toString()).toBe(choice === 'conversation' ? 'after\r\n' : 'before\r\n')
  }
})

test('an empty restore revision belongs to the session and prompt that were previewed', async () => {
  const a = await createTwoPromptSession()
  const b = await createTwoPromptSession()
  const dry = await post(a.sessionId, { targetUserMessageId: a.firstId, dryRun: true })
  const { restoreRevision } = await dry.json() as { restoreRevision: string }
  expect(restoreRevision).toBeTruthy()
  for (const [sessionId, targetUserMessageId] of [[a.sessionId, a.secondId], [b.sessionId, b.firstId]] as const) {
    const path = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
    const before = await readFile(path)
    const response = await post(sessionId, { targetUserMessageId, expectedRestoreRevision: restoreRevision })
    expect(response.status).toBe(409)
    expect(await readFile(path)).toEqual(before)
  }
})

// The selector is a trust boundary: it names which messages get deleted, so a
// stale or wrong id must fail loudly rather than trim the wrong turn.
test('rewind rejects a target id that is not in the session', async () => {
  const { sessionId } = await createTwoPromptSession()
  const response = await post(sessionId, { targetUserMessageId: crypto.randomUUID(), dryRun: true })
  expect(response.status).toBe(400)
  expect(await errorText(response)).toContain('Invalid rewind target')
})

test('rewind never falls back to a same-text prompt when the selected id disappeared', async () => {
  const { sessionId } = await createTwoPromptSession()
  const response = await post(sessionId, {
    targetUserMessageId: crypto.randomUUID(), userMessageIndex: 1, expectedContent: 'second prompt', dryRun: true,
  })
  expect(response.status).toBe(400)
})

test.each(['turn', 'approval', 'appended', 'replaced', 'during drain', 'unchanged'])(
  'rewind rechecks the preview before stopping and trimming when the session is %s',
  async change => {
    const { conversationService } = await import('../services/conversationService.js')
    const { sessionService } = await import('../services/sessionService.js')
    const handler = await import('../ws/handler.js')
    const { sessionId, firstId, secondId } = await createTwoPromptSession()
    const path = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
    const selector = { targetUserMessageId: firstId, userMessageIndex: 0, expectedContent: 'first prompt' }
    const dryRun = await post(sessionId, { ...selector, dryRun: true })
    expect(dryRun.status).toBe(200)
    const preview = await dryRun.json() as { target: { userMessageCount: number }; lastUserMessageId: string }
    expect(preview.lastUserMessageId).toBe(secondId)
    const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementation(async () => {
      if (change === 'during drain') handler.__markActiveTurnForTests(sessionId)
    })
    const trim = spyOn(sessionService, 'trimSessionMessagesFrom')
    const permissions = spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    try {
      if (change === 'turn') handler.__markActiveTurnForTests(sessionId)
      if (change === 'approval') permissions.mockReturnValue([{ requestId: 'approval-B', toolName: 'Read', input: {} }])
      if (change === 'appended') await appendFile(path, row('user', 'new prompt'))
      if (change === 'replaced') await writeFile(path, (await readFile(path, 'utf8')).replace(secondId, crypto.randomUUID()))
      const before = await readFile(path, 'utf8')
      const { dev, ino, birthtimeNs } = await stat(path, { bigint: true })
      const result = await post(sessionId, {
        ...selector, expectedUserMessageCount: preview.target.userMessageCount,
        expectedLastUserMessageId: preview.lastUserMessageId, mode: 'conversation',
      })
      const success = change === 'unchanged'
      expect(stop).toHaveBeenCalledTimes(success || change === 'during drain' ? 1 : 0)
      expect(trim).toHaveBeenCalledTimes(success ? 1 : 0)
      expect(result.status).toBe(success ? 200 : 409)
      if (success) {
        expect(trim).toHaveBeenCalledWith(sessionId, firstId, {
          expected: expect.objectContaining({
            sessionId, filePath: path, scope: configDir,
            version: expect.objectContaining({ dev, ino, birthtimeNs }),
          }),
          beforeCommit: expect.any(Function),
          signal: expect.any(AbortSignal),
        })
        expect(await sessionService.getSessionMessages(sessionId)).toEqual([])
      } else {
        expect(await readFile(path, 'utf8')).toEqual(before)
        if (change === 'approval') expect(handler.getSessionTurnState(sessionId)).toBe('blocked')
      }
    } finally {
      permissions.mockRestore()
      trim.mockRestore()
      stop.mockRestore()
      handler.__resetWebSocketHandlerStateForTests()
    }
  },
)

test('rewind rejects a userMessageIndex outside the transcript', async () => {
  const { sessionId } = await createTwoPromptSession()
  const response = await post(sessionId, { userMessageIndex: 7, dryRun: true })
  expect(response.status).toBe(400)
  expect(await errorText(response)).toContain('Invalid rewind target')
})

test('rewind rejects a body with neither selector field', async () => {
  const { sessionId } = await createTwoPromptSession()
  const response = await post(sessionId, {})
  expect(response.status).toBe(400)
  expect(await errorText(response)).toContain(
    'targetUserMessageId (string) or userMessageIndex (integer) is required',
  )
})

test('rewind rejects a mode that is not both or conversation', async () => {
  const { sessionId } = await createTwoPromptSession()
  const response = await post(sessionId, { userMessageIndex: 0, mode: 'sideways' })
  expect(response.status).toBe(400)
  expect(await errorText(response)).toContain('Invalid rewind mode')
})

// The whole point of expectedContent: the client sends the prompt text it
// rendered, and a mismatch means the transcript moved under it.
test('rewind refuses to delete a turn whose prompt no longer matches', async () => {
  const { sessionId, secondId } = await createTwoPromptSession()
  const mismatch = await post(sessionId, {
    targetUserMessageId: secondId,
    expectedContent: 'a prompt the user never sent',
    dryRun: true,
  })
  expect(mismatch.status).toBe(400)
  expect(await errorText(mismatch)).toContain('does not match the selected prompt')

  const match = await post(sessionId, {
    targetUserMessageId: secondId,
    expectedContent: 'second prompt',
    dryRun: true,
  })
  expect(match.status).toBe(200)
  const preview = (await match.json()) as {
    target: { targetUserMessageId: string; userMessageIndex: number; userMessageCount: number }
    conversation: { messagesRemoved: number }
  }
  expect(preview.target).toEqual({
    targetUserMessageId: secondId,
    userMessageIndex: 1,
    userMessageCount: 2,
  })
  // Trimming at the second prompt removes the prompt and its answer only.
  expect(preview.conversation.messagesRemoved).toBe(2)
})

test.each([
  ['agent', 'debugger 检查代码', 'none'],
  ['agent', 'debugger 检查代码', 'prior'],
  ['audit', '检查代码', 'none'],
  ['audit', '检查代码', 'prior'],
])('rewind checks the original /%s metadata for %s (reference: %s)', async (name, body, reference) => {
  const { resolveSessionReferenceContext } = await import('../services/sessionReferenceContext.js')
  const { sessionService } = await import('../services/sessionService.js')
  const { translateCliMessage } = await import('../ws/handler.js')
  const sessionId = crypto.randomUUID()
  const targetUserMessageId = crypto.randomUUID()
  const references = reference === 'none' ? [] : [{ sessionId: reference }]
  const args = await resolveSessionReferenceContext(body, references, async () => true)
  const metadata = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`
  const content = name === 'agent' ? metadata : [{ type: 'text', text: metadata }]
  const transcript = row('user', content, { uuid: targetUserMessageId, sessionId }) +
    row('assistant', 'done', { parentUuid: targetUserMessageId, sessionId })
  const file = join(configDir, 'projects', 'fixture', sessionId + '.jsonl')
  await writeFile(file, transcript)

  expect(translateCliMessage({
    type: 'user', uuid: targetUserMessageId, isReplay: true, message: { role: 'user', content },
  }, sessionId)).toEqual([{
    type: 'user_message_replay', messageUuid: targetUserMessageId, content: `/${name} ${body}`,
    ...(references.length && { sessionReferences: references }),
  }])
  const history = await sessionService.getSessionHistoryPage(sessionId)
  expect(history.messages[0]?.content).toEqual(content)
  // This field authorizes collaboration reads. Nested command text is only an edit/display source.
  expect(history.messages[0]?.sessionReferences).toBeUndefined()
  const preview = (expectedContent: string) => post(sessionId, { targetUserMessageId, expectedContent, dryRun: true })
  const mismatch = await preview(`/${name} ${args}`)
  expect(mismatch.status).toBe(400)
  expect(await errorText(mismatch)).toContain('does not match the selected prompt')
  expect((await preview(metadata)).status).toBe(200)
  expect(await readFile(file, 'utf8')).toBe(transcript)
})

test('rewind ignores surrounding whitespace when matching the expected prompt', async () => {
  const { sessionId, secondId } = await createTwoPromptSession()
  const response = await post(sessionId, {
    targetUserMessageId: secondId,
    expectedContent: '  second prompt\n',
    dryRun: true,
  })
  expect(response.status).toBe(200)
})

test('rewind selects the same target by index as by id', async () => {
  const { sessionId, firstId } = await createTwoPromptSession()
  const byIndex = await post(sessionId, { userMessageIndex: 0, dryRun: true })
  const byId = await post(sessionId, { targetUserMessageId: firstId, dryRun: true })
  expect(byIndex.status).toBe(200)
  expect(byId.status).toBe(200)
  const a = (await byIndex.json()) as { target: unknown; conversation: unknown }
  const b = (await byId.json()) as { target: unknown; conversation: unknown }
  expect(a.target).toEqual(b.target)
  expect(a.conversation).toEqual(b.conversation)
})

test('a dry run previews without deleting anything', async () => {
  const { sessionId, secondId } = await createTwoPromptSession()
  const before = await readFile(
    join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`),
    'utf8',
  )
  await post(sessionId, { targetUserMessageId: secondId, dryRun: true })
  const after = await readFile(
    join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`),
    'utf8',
  )
  expect(after).toBe(before)
})

async function previewTwoTurns() {
  const sessionId = crypto.randomUUID()
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  const cwd = join(workDir, sessionId)
  const history = join(configDir, 'file-history', sessionId)
  const transcript = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
  const edited = join(cwd, 'edited.bin')
  const created = join(cwd, 'created.txt')
  const deleted = join(cwd, 'deleted.txt')
  const backup = join(history, 'edited@v1')
  await mkdir(cwd)
  await mkdir(history, { recursive: true })
  await writeFile(edited, Buffer.from([0xfe]))
  await writeFile(created, 'generated')
  await writeFile(backup, Buffer.from([0xff]))
  await writeFile(join(history, 'edited@v2'), Buffer.from([0xfe]))
  await writeFile(join(history, 'deleted@v1'), 'original')
  const timestamp = '2026-10-01T08:00:00.000Z'
  const point = (backupFileName: string | null, version = 1) => ({ backupFileName, version, backupTime: timestamp })
  const snapshot = (messageId: string, trackedFileBackups: Record<string, unknown>) =>
    JSON.stringify({
      type: 'file-history-snapshot', messageId: crypto.randomUUID(), isSnapshotUpdate: false,
      snapshot: { messageId, trackedFileBackups, timestamp },
    }) + '\n'
  await writeFile(transcript,
    JSON.stringify({ type: 'session-meta', isMeta: true, workDir: cwd, timestamp }) + '\n' +
    snapshot(first, { 'edited.bin': point('edited@v1') }) +
    row('user', 'edit file', { uuid: first, cwd, sessionId }) +
    row('assistant', 'edited', { parentUuid: first, cwd }) +
    snapshot(second, {
      'edited.bin': point('edited@v2', 2),
      'created.txt': point(null),
      'deleted.txt': point('deleted@v1'),
    }) +
    row('user', 'create and delete', { uuid: second, cwd, sessionId }) +
    row('assistant', 'done', { parentUuid: second, cwd }),
  )
  const selector = { targetUserMessageId: first, expectedContent: 'edit file' }
  const response = await post(sessionId, { ...selector, dryRun: true })
  expect(response.status).toBe(200)
  const preview = await response.json() as { previewToken?: string; code: { filesChanged: string[] }; restoreAvailable: boolean }
  expect(preview.restoreAvailable).toBe(true)
  expect(preview.code.filesChanged.sort()).toEqual([edited, created, deleted].sort())
  const confirm = { ...selector, previewToken: preview.previewToken }
  return { sessionId, second, edited, created, deleted, backup, transcript, confirm }
}

async function fileEvidence(paths: string[]) {
  return Promise.all(paths.map(async path => {
    try {
      const { ino, ctimeNs } = await stat(path, { bigint: true })
      return { ino, ctimeNs, bytes: await readFile(path) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }))
}

test.each(['equal-length binary edit', 'replacement', 'recreation', 'disappearance', 'backup', 'history'] as const)(
  'rewind rejects a stale multi-turn preview without touching files or history after %s',
  async change => {
    const { sessionId, edited, created, deleted, backup, transcript, confirm } = await previewTwoTurns()
    if (change === 'equal-length binary edit') await writeFile(edited, Buffer.from([0xfd]))
    if (change === 'replacement') {
      await rm(created)
      await writeFile(created, 'generated')
    }
    if (change === 'recreation') await writeFile(deleted, 'user copy')
    if (change === 'disappearance') await rm(created)
    if (change === 'backup') await writeFile(backup, Buffer.from([0xfc]))
    if (change === 'history') await writeFile(transcript, (await readFile(transcript, 'utf8')).replace('"done"', '"more"'))
    const paths = [edited, created, deleted, backup, transcript]
    const before = await fileEvidence(paths)
    const response = await post(sessionId, { ...confirm, mode: change === 'backup' ? 'code' : 'both' })
    expect(response.status).toBe(409)
    expect(await fileEvidence(paths)).toEqual(before)
    expect((await errorBody(response)).error).toBe('REWIND_PREVIEW_CHANGED')
  },
)

test('a valid file preview cannot override a stale turn count or tail before stopping the session', async () => {
  const { conversationService } = await import('../services/conversationService.js')
  const { sessionId, second, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
  const paths = [edited, created, deleted, transcript]
  const before = await fileEvidence(paths)
  const stop = spyOn(conversationService, 'stopSessionAndWait')
  try {
    const card = { ...confirm, userMessageIndex: 0, expectedUserMessageCount: 2, expectedLastUserMessageId: second }
    for (const stale of [{ expectedUserMessageCount: 1 }, { expectedLastUserMessageId: crypto.randomUUID() }]) {
      const response = await post(sessionId, { ...card, ...stale })
      expect(response.status).toBe(409)
      expect((await errorBody(response)).error).toBe('REWIND_PREVIEW_CHANGED')
    }
    expect(stop).not.toHaveBeenCalled()
    expect(await fileEvidence(paths)).toEqual(before)
    expect((await post(sessionId, card)).status).toBe(200)
  } finally {
    stop.mockRestore()
  }
})

test('rewind binds the preview to its resolved target and never treats an invalid token as a legacy request', async () => {
  const { sessionId, second, transcript, confirm } = await previewTwoTurns()
  const before = await readFile(transcript)
  const response = await post(sessionId, { targetUserMessageId: second, mode: 'conversation', previewToken: confirm.previewToken })
  expect(response.status).toBe(409)
  for (const previewToken of [null, '', 12, {}]) {
    expect((await post(sessionId, { ...confirm, previewToken })).status).toBe(400)
  }
  expect(await readFile(transcript)).toEqual(before)
})

test('two windows previewing the same prompt keep independent file evidence and a retry needs a fresh preview', async () => {
  const { sessionId, edited, created, transcript, confirm } = await previewTwoTurns()
  const before = await readFile(transcript)
  await writeFile(edited, Buffer.from([0xfa]))
  const current = await post(sessionId, { userMessageIndex: 0, dryRun: true })
  const { previewToken } = await current.json() as { previewToken: string }
  expect(previewToken).not.toBe(confirm.previewToken)
  expect((await post(sessionId, confirm)).status).toBe(409)
  expect(await readFile(edited)).toEqual(Buffer.from([0xfa]))
  expect(await readFile(created, 'utf8')).toBe('generated')
  expect(await readFile(transcript)).toEqual(before)
  expect((await post(sessionId, { ...confirm, previewToken, mode: 'code' })).status).toBe(200)
  expect(await readFile(edited)).toEqual(Buffer.from([0xff]))
  expect((await post(sessionId, { ...confirm, previewToken })).status).toBe(409)
  expect(await readFile(transcript)).toEqual(before)
})

test.each(['conversation', 'code'] as const)('a %s preview cannot authorize a wider restore', async mode => {
  const { sessionId, created, edited, transcript, confirm } = await previewTwoTurns()
  const before = await fileEvidence([created, edited, transcript])
  const response = await post(sessionId, { targetUserMessageId: confirm.targetUserMessageId, dryRun: true, mode })
  const { previewToken } = await response.json() as { previewToken: string }
  expect((await post(sessionId, { ...confirm, previewToken, mode: 'both' })).status).toBe(409)
  expect(await fileEvidence([created, edited, transcript])).toEqual(before)
})

test('a removed preview target cannot fall through to an identical prompt at the same index', async () => {
  const { sessionId, transcript, confirm } = await previewTwoTurns()
  const replacement = (await readFile(transcript, 'utf8')).replaceAll(confirm.targetUserMessageId, crypto.randomUUID())
  await writeFile(transcript, replacement)
  expect((await post(sessionId, { ...confirm, userMessageIndex: 0 })).status).toBe(409)
  expect((await post(sessionId, confirm)).status).toBe(409)
  const staleCard = { targetUserMessageId: confirm.targetUserMessageId, userMessageIndex: 0, expectedContent: 'edit file' }
  expect((await post(sessionId, { ...staleCard, dryRun: true })).status).toBe(409)
  expect(await readFile(transcript, 'utf8')).toBe(replacement)
})

test.each(['conversation', 'both'] as const)('legacy %s retry cannot substitute another prompt for an expired id', async mode => {
  const { conversationService } = await import('../services/conversationService.js')
  const { sessionId, transcript, confirm, created, deleted, edited } = await previewTwoTurns()
  const replacement = (await readFile(transcript, 'utf8')).replaceAll(confirm.targetUserMessageId, crypto.randomUUID())
  await writeFile(transcript, replacement)
  const paths = [transcript, created, deleted, edited]
  const before = await fileEvidence(paths)
  const stop = spyOn(conversationService, 'stopSessionAndWait')
  try {
    const response = await post(sessionId, {
      targetUserMessageId: confirm.targetUserMessageId, userMessageIndex: 0, expectedContent: 'edit file', mode,
    })
    expect(response.status).toBe(409)
    expect(stop).not.toHaveBeenCalled()
    expect(await fileEvidence(paths)).toEqual(before)
  } finally {
    stop.mockRestore()
  }
})

test('legacy rewind prefers a valid id over a shifted index and still accepts index-only requests', async () => {
  const { sessionId, firstId, secondId } = await createTwoPromptSession()
  const second = await post(sessionId, {
    targetUserMessageId: secondId, userMessageIndex: 0, expectedContent: 'second prompt', mode: 'conversation',
  })
  expect(await second.json()).toMatchObject({ target: { targetUserMessageId: secondId, userMessageIndex: 1 } })
  const first = await post(sessionId, { userMessageIndex: 0, mode: 'conversation' })
  expect(await first.json()).toMatchObject({ target: { targetUserMessageId: firstId } })
})

test.each(['orphan', 'earlier turn', 'carried creation', 'missing first version'] as const)(
  'code rewind uses the first active tracking evidence after the target despite a legacy %s',
  async scenario => {
    const sessionId = crypto.randomUUID()
    const cwd = join(workDir, sessionId)
    const history = join(configDir, 'file-history', sessionId)
    const transcript = join(configDir, 'projects', 'fixture', `${sessionId}.jsonl`)
    const file = join(cwd, 'note.txt')
    await mkdir(cwd)
    await mkdir(history, { recursive: true })
    await writeFile(file, 'edited')
    await writeFile(join(history, 'note@v1'), 'kept after conversation rewind')
    const stamp = '2026-10-01T08:00:00.000Z'
    const turn = (id: string, text: string) =>
      row('user', text, { uuid: id, cwd, sessionId }) + row('assistant', 'done', { parentUuid: id, cwd, sessionId })
    const snapshot = (id: string, name?: string | null, version = 1) => JSON.stringify({
      type: 'file-history-snapshot', messageId: id, isSnapshotUpdate: false,
      snapshot: {
        messageId: id, timestamp: stamp,
        trackedFileBackups: name === undefined ? {} : {
          'note.txt': { backupFileName: name, version, backupTime: stamp },
        },
      },
    }) + '\n'
    const old = crypto.randomUUID()
    const target = crypto.randomUUID()
    const next = crypto.randomUUID()
    const last = crypto.randomUUID()
    const carried = scenario === 'carried creation'
    const creation = row('user', 'create', { uuid: old, cwd, sessionId }) +
      row('assistant', [{ type: 'tool_use', name: 'Write', id: 'write', input: {
        file_path: file, content: 'kept after conversation rewind',
      } }], { parentUuid: old, cwd, sessionId }) +
      row('user', [{ type: 'tool_result', tool_use_id: 'write', content: 'success' }], { cwd, sessionId }) +
      row('assistant', 'done', { parentUuid: old, cwd, sessionId })
    // Seed the old JSONL directly. No trim or cleanup runs before this restore.
    const text = JSON.stringify({ type: 'session-meta', isMeta: true, workDir: cwd, timestamp: stamp }) + '\n' +
      snapshot(old, null) + (scenario === 'earlier turn' || carried ? creation : '') +
      snapshot(target, carried ? null : undefined) + turn(target, 'summarize') +
      (scenario === 'missing first version' ? snapshot(next, null, 2) + turn(next, 'incomplete') : '') +
      snapshot(last, 'note@v1') + turn(last, 'edit')
    await writeFile(transcript, text)
    const selector = { targetUserMessageId: target, mode: 'code' }
    const preview = await post(sessionId, { ...selector, dryRun: true })
    const body = await preview.json() as { previewToken: string; restoreAvailable: boolean }
    expect(preview.status).toBe(200)
    const result = await post(sessionId, { ...selector, previewToken: body.previewToken })
    if (scenario === 'missing first version') {
      expect(body.restoreAvailable).toBe(false)
      expect(result.status).toBe(400)
      expect(await readFile(file, 'utf8')).toBe('edited')
    } else {
      expect(body.restoreAvailable).toBe(true)
      expect(result.status).toBe(200)
      expect(await readFile(file, 'utf8')).toBe('kept after conversation rewind')
    }
    expect(await readFile(transcript, 'utf8')).toBe(text)
  },
)

test('a phone sidecar still requires an exact conversation-only selector even with a valid preview', async () => {
  const { sessionId, created, transcript, confirm } = await previewTwoTurns()
  const before = await readFile(transcript)
  const selector = { targetUserMessageId: confirm.targetUserMessageId, expectedContent: confirm.expectedContent, mode: 'conversation' }
  mobileSidecar.mockReturnValue(true)
  try {
    expect((await post(sessionId, { ...confirm, mode: 'both' })).status).toBe(403)
    expect((await post(sessionId, { ...confirm, mode: 'code' })).status).toBe(403)
    expect((await post(sessionId, { ...selector, userMessageIndex: 0 })).status).toBe(400)
    expect((await post(sessionId, { ...selector, expectedContent: '' })).status).toBe(400)
    expect(await readFile(transcript)).toEqual(before)
    const response = await post(sessionId, { ...selector, dryRun: true })
    expect(response.status).toBe(200)
    const { previewToken } = await response.json() as { previewToken: string }
    await writeFile(created, 'manual change')
    expect((await post(sessionId, { ...selector, previewToken })).status).toBe(200)
    expect(await readFile(created, 'utf8')).toBe('manual change')
  } finally {
    mobileSidecar.mockReturnValue(false)
  }
})

test('conversation-only confirmation ignores file drift but still protects later messages', async () => {
  const { sessionId, created, backup, transcript, confirm } = await previewTwoTurns()
  await writeFile(created, 'user edit')
  await rm(backup)
  const before = await readFile(transcript)
  await writeFile(transcript, Buffer.concat([before, Buffer.from(row('user', 'new prompt'))]))
  const stale = await post(sessionId, { ...confirm, mode: 'conversation' })
  expect(stale.status).toBe(409)
  const refreshed = await post(sessionId, { targetUserMessageId: confirm.targetUserMessageId, dryRun: true })
  const preview = await refreshed.json() as { previewToken: string; restoreAvailable: boolean; restoreRevision?: string }
  expect(preview.restoreAvailable).toBe(false)
  expect(preview.restoreRevision).toBeUndefined()
  await writeFile(created, 'another edit')
  const response = await post(sessionId, { ...confirm, previewToken: preview.previewToken, mode: 'conversation' })
  expect(response.status).toBe(200)
  expect(await readFile(created, 'utf8')).toBe('another edit')
  expect(await readFile(transcript, 'utf8')).not.toContain('new prompt')
})

test.each(['both', 'code'] as const)('fresh %s confirmation applies exactly the previewed range', async mode => {
  const { sessionId, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
  expect(confirm.previewToken).toEqual(expect.any(String))
  const before = await readFile(transcript)
  const response = await post(sessionId, { ...confirm, mode })
  expect(response.status).toBe(200)
  expect(await readFile(edited)).toEqual(Buffer.from([0xff]))
  expect(await readFile(deleted, 'utf8')).toBe('original')
  await expect(readFile(created)).rejects.toMatchObject({ code: 'ENOENT' })
  if (mode === 'code') expect(await readFile(transcript)).toEqual(before)
  else expect(await readFile(transcript, 'utf8')).not.toContain('create and delete')
})

test.each(['request', 'device'] as const)('cancelling the %s during runtime drain prevents restore and trim, including for a legacy request', async source => {
  const { conversationService } = await import('../services/conversationService.js')
  const { sessionId, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
  const paths = [edited, created, deleted, transcript]
  const before = await fileEvidence(paths)
  const controller = new AbortController()
  const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementationOnce(async () => controller.abort())
  try {
    const response = await post(sessionId, { targetUserMessageId: confirm.targetUserMessageId },
      source === 'request' ? controller.signal : undefined,
      source === 'device' ? controller.signal : undefined,
    )
    expect(response.status).toBe(499)
    expect(await fileEvidence(paths)).toEqual(before)
  } finally {
    stop.mockRestore()
  }
})

test('a paired device expiring during drain loses rewind authority before any file changes', async () => {
  const { conversationService } = await import('../services/conversationService.js')
  const { sessionId, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
  const paths = [edited, created, deleted, transcript]
  const before = await fileEvidence(paths)
  let current = true
  const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementationOnce(async () => { current = false })
  try {
    const response = await post(sessionId, confirm, undefined, new AbortController().signal, () => current)
    expect(current).toBe(false)
    expect(response.status).toBe(401)
    expect(await fileEvidence(paths)).toEqual(before)
  } finally {
    stop.mockRestore()
  }
  expect((await post(sessionId, confirm, undefined, undefined, () => true)).status).toBe(200)
})

test.each(['partial', 'empty', 'nonempty', 'replaced'] as const)(
  'device expiry rolls back only empty directories owned by the rewind (%s)',
  async scenario => {
    const fixture = await createFileRewind(true, 'missing/nested/deleted.txt')
    const { sessionId, selector, transcript, first } = fixture
    const nested = dirname(first)
    const missing = dirname(nested)
    const { previewToken, code } = await fixture.preview()
    expect(previewToken).toEqual(expect.any(String))
    expect(code.filesChanged).toEqual([first])
    const confirm = { ...selector, previewToken }
    const before = await fixture.state()
    let partialEntries: string[] | undefined
    const current = () => {
      if (scenario === 'partial') {
        if (!existsSync(missing)) return true
        partialEntries = readdirSync(missing)
        return false
      }
      if (!readdirSync(dirname(transcript)).some(name => name.startsWith(basename(transcript) + '.rewind-'))) return true
      if (scenario === 'nonempty') writeFileSync(join(missing, 'manual.txt'), 'keep')
      if (scenario === 'replaced') {
        renameSync(nested, nested + '.moved')
        mkdirSync(nested)
      }
      return false
    }
    const response = await post(sessionId, confirm, undefined, new AbortController().signal, current)
    expect(response.status).toBe(scenario === 'replaced' ? 409 : 401)
    expect(await fixture.state()).toEqual(before)
    if (scenario === 'replaced') {
      expect(readdirSync(nested)).toEqual([])
      expect(await readFile(join(nested + '.moved', basename(first)))).toEqual(Buffer.from([0, 1]))
    } else if (scenario === 'nonempty') {
      expect(readdirSync(missing)).toEqual(['manual.txt'])
      expect(await readFile(join(missing, 'manual.txt'), 'utf8')).toBe('keep')
    } else {
      if (scenario === 'partial') expect(partialEntries).toEqual([])
      await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await post(sessionId, confirm, undefined, undefined, () => true)).status).toBe(200)
      expect(await readFile(first)).toEqual(Buffer.from([0, 1]))
    }
  },
)

test('simultaneous confirms cannot both trim, and a cancelled attempt releases its session', async () => {
  const { conversationService } = await import('../services/conversationService.js')
  const { sessionId, transcript, confirm } = await previewTwoTurns()
  const before = await readFile(transcript)
  const controller = new AbortController()
  let draining!: () => void
  const started = new Promise<void>(resolve => { draining = resolve })
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementationOnce(async () => {
    draining()
    await wait
  })
  const pending = post(sessionId, confirm, controller.signal)
  try {
    await started
    expect((await post(sessionId, confirm)).status).toBe(409)
    expect(await readFile(transcript)).toEqual(before)
  } finally {
    controller.abort()
    release()
    stop.mockRestore()
  }
  expect((await pending).status).toBe(499)
  expect((await post(sessionId, confirm)).status).toBe(200)
})

for (const change of ['new turn', 'external save', 'disconnect', 'device expiry', 'retention disabled'] as const) {
  test(`rechecks ${change} after staging the trimmed transcript and before publication`, async () => {
    const { sessionService } = await import('../services/sessionService.js')
    const { sessionId, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
    const original = await readFile(transcript, 'utf8')
    const addition = row('user', 'A message from another window')
    const device = new AbortController()
    const staged = () => readdirSync(dirname(transcript)).filter(name => name.startsWith(basename(transcript) + '.rewind-'))
    let injected = false
    const persist = spyOn(sessionService, 'shouldPersistSession').mockImplementation(() => {
      if (!injected && staged().length) {
        injected = true
        if (change === 'new turn') appendFileSync(transcript, addition)
        if (change === 'external save') writeFileSync(edited, 'manual edit')
        if (change === 'disconnect') device.abort()
      }
      return !injected || change !== 'retention disabled'
    })
    try {
      const current = change === 'device expiry' ? () => !injected : undefined
      const response = await post(sessionId, confirm, undefined, device.signal, current)
      expect(injected).toBe(true)
      expect(response.status).toBe(change === 'device expiry' ? 401 : change === 'disconnect' ? 499 : 409)
      expect(await readFile(transcript, 'utf8')).toBe(original + (change === 'new turn' ? addition : ''))
      expect(await readFile(edited)).toEqual(change === 'external save' ? Buffer.from('manual edit') : Buffer.from([0xfe]))
      expect(await readFile(created, 'utf8')).toBe('generated')
      expect(await Bun.file(deleted).exists()).toBe(false)
      expect(staged()).toEqual([])
    } finally {
      persist.mockRestore()
    }
    const retry = await post(sessionId, { targetUserMessageId: confirm.targetUserMessageId, dryRun: true })
    expect(retry.status).toBe(200)
  })
}

test('requires confirmed exit before touching a workspace and never retries the stop on its own', async () => {
  const { conversationService, ProcessExitUnconfirmedError } = await import('../services/conversationService.js')
  const { sessionId, edited, created, deleted, transcript, confirm } = await previewTwoTurns()
  const paths = [edited, created, deleted, transcript]
  const before = await fileEvidence(paths)
  const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementation(async (id, _timeout, options) => {
    if (options?.requireExit) throw new ProcessExitUnconfirmedError(id)
  })
  try {
    expect((await post(sessionId, confirm)).status).toBe(409)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await fileEvidence(paths)).toEqual(before)
  } finally {
    stop.mockRestore()
  }
  expect((await post(sessionId, confirm)).status).toBe(200)
})
