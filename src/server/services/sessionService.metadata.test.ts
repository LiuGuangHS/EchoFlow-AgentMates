import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { appendFile, mkdtemp, mkdir, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionService } from './sessionService.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { HISTORY_SEMANTIC_RECORD_BYTES } from './boundedSessionHistory.js'
import { openLocalIndexDatabase } from './localIndex/database.js'
import { createSessionIndex, type LocalIndexGateway } from './localIndex/sessionIndex.js'
import { createSessionProjector } from './localIndex/sessionProjector.js'
import { readSessionEntriesByLocator } from './localIndex/sessionEntries.js'
import { WorkspaceService } from './workspaceService.js'
import { withResolvers } from '../../utils/withResolvers.js'

const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
let directory: string
let file: string
let oldHome: string | undefined
let oldConfig: string | undefined
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'session-metadata-'))
  oldHome = process.env.HOME
  oldConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.HOME = directory
  process.env.CLAUDE_CONFIG_DIR = directory
  resetSettingsCache()
  const project = join(directory, 'projects', sanitizePath(directory))
  await mkdir(project, { recursive: true })
  file = join(project, `${sessionId}.jsonl`)
})
afterEach(async () => {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfig
  resetSettingsCache()
  await rm(directory, { recursive: true, force: true })
})
const body = 'x'.repeat(HISTORY_SEMANTIC_RECORD_BYTES + 1)
async function seed(entries: unknown[]) {
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
}

test('a pending notification append cannot land in a replaced transcript after rewind', async () => {
  const uuid = crypto.randomUUID()
  await seed([{ type: 'user', uuid, cwd: directory, message: { role: 'user', content: 'question' } }])
  const service = new SessionService()
  const ready = withResolvers<void>()
  const release = withResolvers<void>()
  const handle = await open(file)
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  await handle.close()
  const original = prototype.writeFile
  const pause = spyOn(prototype, 'writeFile').mockImplementation(async function (this: typeof handle, data, options) {
    ready.resolve()
    await release.promise
    return original.call(this, data, options)
  })
  const writing = service.appendSessionTaskNotification(sessionId, {
    taskId: 'task', toolUseId: 'call', status: 'completed',
  })
  try {
    await ready.promise
    await expect(new SessionService().trimSessionMessagesFrom(sessionId, uuid))
      .rejects.toMatchObject({ code: 'REWIND_PREVIEW_CHANGED' })
  } finally {
    release.resolve()
    await writing
    pause.mockRestore()
  }
  expect(await service.getSessionTaskNotifications(sessionId)).toMatchObject([{ taskId: 'task', status: 'completed' }])
  expect(await service.getSessionMessages(sessionId)).toMatchObject([{ id: uuid }])
})

test('cold session metadata and restart survive a large image and retain the latest runtime selection', async () => {
  await seed([
    { type: 'session-meta', workDir: directory, runtimeProviderId: 'old', runtimeModelId: 'old', effortLevel: 'high' },
    { type: 'user', cwd: directory, message: { role: 'user', content: [{ type: 'image', source: { data: body } }, { type: 'text', text: 'Image task' }] } },
    { type: 'session-meta', workDir: directory, runtimeProviderId: 'new', runtimeModelId: 'new' },
  ])
  const before = await readFile(file)
  for (let restart = 0; restart < 2; restart++) {
    const service = new SessionService()
    expect(await service.getSessionWorkDir(sessionId)).toBe(directory)
    expect(await service.getSessionLaunchInfo(sessionId)).toMatchObject({ workDir: directory, transcriptMessageCount: 1, runtimeProviderId: 'new', runtimeModelId: 'new' })
    expect((await service.getSessionLaunchInfo(sessionId))?.effortLevel).toBeUndefined()
  }
  expect(await readFile(file)).toEqual(before)
})

test('a sole oversized legacy turn remains resumable and cannot be mistaken for an empty placeholder', async () => {
  await seed([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: body } }] }, cwd: directory, repository: { repoName: 'fixture', projectRoot: directory } }])
  const info = await new SessionService().getSessionLaunchInfo(sessionId)
  expect(info).toMatchObject({ transcriptMessageCount: 1, workDir: directory, repository: { repoName: 'fixture', projectRoot: directory } })
})

test('large bodies preserve system turn counts, isMeta exclusion, and explicit worktree clearing', async () => {
  await seed([
    { type: 'worktree-state', worktreeSession: { worktreePath: '/fixture/worktree', worktreeName: 'fixture' } },
    { type: 'system', message: { role: 'system', content: body }, cwd: directory },
    { type: 'user', isMeta: true, message: { role: 'user', content: body } },
    { type: 'worktree-state', worktreeSession: null },
  ])
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({ transcriptMessageCount: 1, workDir: directory, worktreeSession: null })
})

test('cold launch retains a CLI runtime pin from oversized metadata without leaking it into summaries or lists', async () => {
  await seed([
    { type: 'session-meta', workDir: directory, cliRuntimeId: 'installed', unknownRuntimeField: { body } },
    { type: 'user', uuid: 'fixture-user', cwd: directory, message: { role: 'user', content: 'Keep this conversation' } },
  ])
  const before = await readFile(file)
  const service = new SessionService()
  const launchInfo = await service.getSessionLaunchInfo(sessionId)
  const summary = await service.getSessionSummary(sessionId)
  const listed = (await service.listSessions()).sessions.find(session => session.id === sessionId)

  expect(await readFile(file)).toEqual(before)
  for (const result of [summary, listed]) {
    expect(result).toMatchObject({ workDir: directory, messageCount: 1, title: 'Keep this conversation' })
    expect(result).not.toHaveProperty('cliRuntimeId')
    expect(result).not.toHaveProperty('unknownRuntimeField')
  }
  expect(launchInfo).not.toHaveProperty('unknownRuntimeField')
  expect(launchInfo).toMatchObject({ filePath: file, workDir: directory, transcriptMessageCount: 1, cliRuntimeId: 'installed' })
})

test('oversized metadata preserves a bounded execution binding through a cold read', async () => {
  const executionBinding = {
    schemaVersion: 1, engineId: 'antigravity', driverId: 'antigravity-acp', installationId: 'system-agy',
    cwd: directory, nativeSessionId: 'native', extension: { keep: true },
  } as const
  await seed([{ type: 'session-meta', workDir: directory, body, executionBinding }])
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.executionBinding).toEqual(executionBinding)
})

test('actual over-budget launch metadata still blocks unsafe launch', async () => {
  await seed([{ type: 'session-meta', workDir: body }])
  await expect(new SessionService().getSessionLaunchInfo(sessionId)).rejects.toMatchObject({ code: 'SESSION_METADATA_TOO_LARGE' })
})

async function indexedFixture() {
  const database = openLocalIndexDatabase({ path: join(directory, 'lookup.sqlite') })
  const index = createSessionIndex(database)
  const projector = createSessionProjector({ database, index, scope: directory })
  const status = {
    mode: 'on', state: 'ready', discovered: 1, indexed: 1, degradedSources: 0,
    databaseBytes: 0, walBytes: 0, lastUpdatedAt: '2026-01-01T00:10:00.000Z', lastErrorCode: null,
  } as const
  const gateway: LocalIndexGateway = {
    ...index, getMode: () => 'on', getPublicStatus: () => status, isSessionScopeReady: () => true,
    start: async () => {}, stop: async () => {}, rebuild: async () => status,
  }
  async function refresh(path = file, projectPath = sanitizePath(directory)) {
    const snapshot = await stat(path)
    const result = await projector.projectSource({
      path, sessionId, projectPath, modifiedAtMs: snapshot.mtimeMs,
      fallbackCreatedAt: snapshot.birthtime.toISOString(), fallbackModifiedAt: snapshot.mtime.toISOString(),
      fallbackWorkDir: directory,
    })
    expect(result.kind).toBe('indexed')
  }
  return { database, gateway, refresh }
}

test('indexed workspace reads verify the saved directory without replaying large turns after restart or append', async () => {
  const moved = join(directory, 'moved')
  await mkdir(moved)
  await writeFile(join(directory, 'note.txt'), 'original')
  await writeFile(join(moved, 'note.txt'), 'moved')
  await seed([
    { type: 'session-meta', workDir: directory, runtimeModelId: 'first' },
    { type: 'user', cwd: moved, message: { role: 'user', content: 'open note' } },
    { type: 'assistant', message: { role: 'assistant', content: body } },
    { type: 'session-meta', runtimeModelId: 'second' },
  ])
  const { database, gateway, refresh } = await indexedFixture()
  const handle = await open(file)
  const prototype = Object.getPrototypeOf(handle) as { read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }> }
  await handle.close()
  const reads = spyOn(prototype, 'read')
  const bytes = () => reads.mock.calls.reduce((total, call) => total + call[2], 0)
  try {
    await refresh()
    for (const content of ['original', 'moved']) {
      const service = new SessionService(gateway)
      const workspace = new WorkspaceService(id => service.getSessionWorkDir(id))
      reads.mockClear()
      const views = await Promise.all([workspace.readFile(sessionId, 'note.txt'), workspace.readFile(sessionId, 'note.txt')])
      for (const view of views) expect(view).toMatchObject({ content })
      expect(bytes()).toBeGreaterThan(0)
      expect(bytes()).toBeLessThan(256 * 1024)
      reads.mockClear()
      expect(await service.getSessionWorkDir(sessionId)).toBe(content === 'original' ? directory : moved)
      expect(bytes()).toBe(0)
      expect((await service.getSessionLaunchInfo(sessionId))?.runtimeModelId).toBe('second')
      if (content === 'original') {
        await appendFile(file, JSON.stringify({ type: 'session-meta', workDir: moved }) + '\n')
        // While the index still lags, the file is authoritative.
        expect((await workspace.readFile(sessionId, 'note.txt')).content).toBe('moved')
        await refresh()
      }
    }
  } finally {
    reads.mockRestore()
    database.close()
  }
})

test('indexed workspace lookup rejects stale fingerprints, damaged directories, partial tails and replaced metadata', async () => {
  const first = join(directory, 'one')
  const second = join(directory, 'two')
  const metadata = (workDir: string) => ({ type: 'session-meta', workDir })
  const time = new Date('2026-01-01T00:00:00Z')
  await seed([metadata(first)])
  await utimes(file, time, time)
  const { database, gateway, refresh } = await indexedFixture()
  try {
    await refresh()
    database.write(writer => writer.run('UPDATE sessions SET work_dir = ? WHERE transcript_path = ?', second, file))
    const service = new SessionService(gateway)
    expect(await service.getSessionWorkDir(sessionId)).toBe(first)
    database.write(writer => writer.run('UPDATE sessions SET work_dir = ? WHERE transcript_path = ?', first, file))
    await seed([metadata(second)])
    await utimes(file, time, time)
    expect(await service.getSessionWorkDir(sessionId)).toBe(second)
    expect(await new SessionService(gateway).getSessionWorkDir(sessionId)).toBe(second)
    await appendFile(file, JSON.stringify(metadata(first)))
    await refresh()
    expect(await new SessionService(gateway).getSessionWorkDir(sessionId)).toBe(first)
    await appendFile(file, '\n')
    await refresh()
    const changing = new SessionService(gateway, {
      targetedEntryReader: async options => {
        await appendFile(file, JSON.stringify(metadata(second)) + '\n')
        return readSessionEntriesByLocator(options)
      },
    })
    expect(await changing.getSessionWorkDir(sessionId)).toBe(second)
  } finally {
    database.close()
  }
})

test('indexed workspace lookup follows the selected transcript when a newer placeholder shares its ID', async () => {
  const actual = join(directory, 'actual')
  await seed([{ type: 'user', cwd: actual, message: { role: 'user', content: 'real' } }])
  const duplicate = join(directory, 'projects', 'other')
  await mkdir(duplicate)
  const placeholder = join(duplicate, sessionId + '.jsonl')
  await writeFile(placeholder, JSON.stringify({ type: 'session-meta', workDir: duplicate }) + '\n')
  await utimes(file, 1, 1)
  const { database, gateway, refresh } = await indexedFixture()
  try {
    await refresh()
    await refresh(placeholder, 'other')
    expect(await new SessionService(gateway).getSessionWorkDir(sessionId)).toBe(actual)
  } finally {
    database.close()
  }
})
