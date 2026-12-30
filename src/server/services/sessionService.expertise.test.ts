import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import { createSessionBranch } from '../../utils/sessionBranching.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { handleSessionsApi } from '../api/sessions.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'
import { HISTORY_SEMANTIC_RECORD_BYTES } from './boundedSessionHistory.js'
import { conversationService } from './conversationService.js'
import { SessionService, sessionService, type MessageEntry } from './sessionService.js'
import { closeSideChatsForParent, getSideChat, registerSideChat } from './sideChatRegistry.js'

const general: ExpertiseSelection = { version: 1, ids: [] }
const combined: ExpertiseSelection = { version: 1, ids: ['research', 'coding', 'data-analysis', 'writing'] }
const writing: ExpertiseSelection = { version: 1, ids: ['writing'] }
const local = { localTrustedRequest: true }
const liveSessions = (conversationService as unknown as { sessions: Map<string, object> }).sessions
let directory: string
let oldHome: string | undefined
let oldConfig: string | undefined

beforeEach(async () => {
  oldHome = process.env.HOME
  oldConfig = process.env.CLAUDE_CONFIG_DIR
  directory = await realpath(await mkdtemp(join(tmpdir(), 'session-expertise-')))
  process.env.HOME = directory
  process.env.CLAUDE_CONFIG_DIR = directory
  resetSettingsCache()
})

afterEach(async () => {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfig
  resetSettingsCache()
  await rm(directory, { recursive: true, force: true })
})

function request(method: string, suffix: string, body?: unknown, context: ApiRequestContext = local) {
  const url = new URL('http://localhost/api/sessions' + suffix)
  const req = new Request(url, { method, body: JSON.stringify(body) })
  return handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean), context)
}

async function create(expertise?: ExpertiseSelection) {
  const response = await request('POST', '', { workDir: directory, expertise })
  expect(response.status).toBe(201)
  const { sessionId } = await response.json() as { sessionId: string }
  const info = (await sessionService.getSessionLaunchInfo(sessionId))!
  return { sessionId, route: '/' + sessionId + '/expertise', file: info.filePath }
}

const lines = (...records: unknown[]) => records.map(record => JSON.stringify(record)).join('\n') + '\n'

test('local standard sessions retain an ordered combination across runtime patches, restart and clear', async () => {
  const { sessionId, route, file } = await create(combined)
  await sessionService.appendSessionMetadata(sessionId, {
    workDir: directory, cliRuntimeId: 'bundled', runtimeProviderId: null, runtimeModelId: 'fixture', effortLevel: 'high',
  })
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.expertise).toEqual(combined)
  expect(await (await request('GET', route)).json()).toEqual({ expertise: combined })
  expect(await sessionService.getSessionSummary(sessionId)).not.toHaveProperty('expertise')
  const original = await readFile(file, 'utf8')
  const update = await request('PUT', route, { expertise: general, previous: combined })
  expect(update.status).toBe(200)
  expect(await update.json()).toEqual({ expertise: general })
  const updated = await readFile(file, 'utf8')
  expect(updated.startsWith(original)).toBe(true)
  expect(JSON.parse(updated.slice(original.length))).toMatchObject({ type: 'session-meta', expertise: general })
  expect((await request('PUT', route, { expertise: general, previous: combined })).status).toBe(200)
  expect(await readFile(file, 'utf8')).toBe(updated)
  await sessionService.clearSessionTranscript(sessionId, directory)
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({
    expertise: general, runtimeModelId: 'fixture', effortLevel: 'high', cliRuntimeId: 'bundled',
  })
})

test('legacy sessions read as general without mutation and competing edits cannot both win', async () => {
  const { sessionId, route, file } = await create()
  const original = lines(
    { type: 'session-meta', workDir: directory, extension: { keep: true } },
    { type: 'user', uuid: 'old', message: { role: 'user', content: 'legacy turn' } },
  )
  await writeFile(file, original)
  expect((await sessionService.getSessionLaunchInfo(sessionId))?.expertise).toEqual(general)
  expect(await (await request('GET', route)).json()).toEqual({ expertise: general })
  expect(await readFile(file, 'utf8')).toBe(original)
  const choices = [combined, writing]
  const results = await Promise.all(choices.map(expertise => request('PUT', route, { expertise, previous: general })))
  expect(results.map(response => response.status).sort()).toEqual([200, 409])
  const winner = choices[results.findIndex(response => response.ok)]
  const restarted = new SessionService()
  expect((await restarted.getSessionLaunchInfo(sessionId))?.expertise).toEqual(winner)
  await restarted.clearSessionTranscript(sessionId, directory)
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.expertise).toEqual(winner)
  expect(await readFile(file, 'utf8')).toContain('"extension":{"keep":true}')
})

test('a concurrent rewind and selection change preserve the surviving prompt and current expertise', async () => {
  const { sessionId, file } = await create(combined)
  await appendFile(file, lines(
    { type: 'user', uuid: 'first', message: { role: 'user', content: 'First' }, expertise: combined },
    { type: 'assistant', uuid: 'reply', parentUuid: 'first', message: { role: 'assistant', content: 'Answer' } },
    { type: 'user', uuid: 'second', parentUuid: 'reply', message: { role: 'user', content: 'Second' } },
  ))
  const concurrent = new SessionService()
  const [trim, selection] = await Promise.all([
    sessionService.trimSessionMessagesFrom(sessionId, 'second'),
    concurrent.updateSessionExpertise(sessionId, writing, combined),
  ])
  expect(trim.removedMessageIds).toEqual(['second'])
  expect(selection).toEqual(writing)
  const restarted = new SessionService()
  expect((await restarted.getSessionLaunchInfo(sessionId))?.expertise).toEqual(writing)
  const { messages } = await (await request('GET', '/' + sessionId + '/messages?mode=full')).json() as { messages: MessageEntry[] }
  expect(messages.map(message => message.id)).toEqual(['first', 'reply'])
  expect(messages[0]?.expertise).toEqual(combined)
})

test('a historical fork keeps the selector and the user turn snapshots from its branch point', async () => {
  const service = new SessionService()
  const initial = structuredClone(combined)
  const creation = service.createSession(directory, undefined, undefined, 'standard', initial)
  initial.ids.length = 0
  const { sessionId } = await creation
  await service.appendSessionMetadata(sessionId, { workDir: directory, cliRuntimeId: 'bundled' })
  const launch = (await service.getSessionLaunchInfo(sessionId))!
  expect(launch.expertise).toEqual(combined)
  launch.expertise!.ids.reverse()
  const uuid = crypto.randomUUID()
  await appendFile(launch.filePath, lines({
    type: 'user', sessionId, uuid, parentUuid: null, cwd: directory,
    message: { role: 'user', content: 'Earlier question' }, expertise: writing,
  }))
  const previous = structuredClone(combined)
  const next = structuredClone(general)
  const edit = service.updateSessionExpertise(sessionId, next, previous)
  previous.ids.pop()
  next.ids.push('research')
  expect(await edit).toEqual(general)
  const fork = await createSessionBranch({
    sourceSessionId: sessionId, sourceTranscriptPath: launch.filePath, targetMessageId: uuid,
  })
  const restarted = new SessionService()
  expect((await restarted.getSessionLaunchInfo(sessionId))?.expertise).toEqual(general)
  expect(await restarted.getSessionLaunchInfo(fork.sessionId)).toMatchObject({
    expertise: combined, cliRuntimeId: 'bundled', transcriptMessageCount: 1,
  })
  expect(await restarted.getSessionMessages(fork.sessionId)).toMatchObject([{ id: uuid, expertise: writing }])
  expect((await restarted.getSessionHistoryRecovery(fork.sessionId)).messages).toMatchObject([{ id: uuid, expertise: writing }])
  await restarted.clearSessionTranscript(fork.sessionId, directory)
  expect(await new SessionService().getSessionLaunchInfo(fork.sessionId)).toMatchObject({
    expertise: combined, transcriptMessageCount: 0,
  })
})

test('invalid new selections and missing or invalid previous selections fail before writing', async () => {
  const { route, file } = await create(general)
  const original = await readFile(file, 'utf8')
  for (const expertise of [null, [], { version: 2, ids: [] }, { version: 1, ids: ['other'] }, { version: 1, ids: ['coding', 'coding'] }]) {
    expect((await request('POST', '', { workDir: directory, expertise })).status).toBe(400)
    expect((await request('PUT', route, { expertise, previous: general })).status).toBe(400)
    expect((await request('PUT', route, { expertise: combined, previous: expertise })).status).toBe(400)
  }
  expect((await request('PUT', route, { expertise: combined })).status).toBe(400)
  expect((await request('POST', '', { workDir: directory, agentProfile: 'lean', expertise: general })).status).toBe(400)
  expect(await readFile(file, 'utf8')).toBe(original)
})

test('expertise requires trusted local access on create, read and update and only handles its exact route', async () => {
  const { route } = await create()
  const desktop = { localRuntime: {} as NonNullable<ApiRequestContext['localRuntime']> }
  for (const context of [
    {}, { remoteBrowser: true }, { remoteDeviceId: 'fixture', localTrustedRequest: true },
    { ...desktop, remoteBrowser: true }, { ...desktop, deviceSignal: new AbortController().signal },
  ]) {
    expect((await request('POST', '', { workDir: directory, expertise: combined }, context)).status).toBe(403)
    expect((await request('GET', route, undefined, context)).status).toBe(403)
    expect((await request('PUT', route, { expertise: combined, previous: general }, context)).status).toBe(403)
  }
  expect((await request('GET', route, undefined, desktop)).status).toBe(200)
  expect((await request('POST', '', { workDir: directory }, { remoteBrowser: true })).status).toBe(201)
  expect((await request('POST', route)).status).toBe(405)
  expect((await request('GET', route + '/other')).status).toBe(404)
  expect((await request('GET', '/' + crypto.randomUUID() + '/expertise')).status).toBe(404)
})

test('lean, worker, external and installed runtimes reject expertise even for an empty selection', async () => {
  for (const binding of [
    { agentProfile: 'lean' },
    { entrypoint: 'claude-desktop-team-worker' },
    { cliRuntimeId: 'installed' },
    { executionBinding: { schemaVersion: 1, driverId: 'antigravity-acp', engineId: 'antigravity', installationId: 'fixture', cwd: directory } },
  ]) {
    const { route, file } = await create()
    await appendFile(file, lines({ type: 'session-meta', ...binding }))
    const original = await readFile(file, 'utf8')
    if (binding.entrypoint) expect((await request('GET', route)).status).toBe(409)
    for (const expertise of [general, combined]) {
      expect((await request('PUT', route, { expertise, previous: general })).status).toBe(409)
    }
    expect(await readFile(file, 'utf8')).toBe(original)
  }
})

test('a worker identified only by a transcript turn stays ineligible after clear and restart', async () => {
  const service = new SessionService()
  const { sessionId } = await service.createSession(directory)
  const file = (await service.getSessionLaunchInfo(sessionId))!.filePath
  await appendFile(file, lines({
    type: 'user', entrypoint: 'claude-desktop-team-worker', uuid: 'worker',
    message: { role: 'user', content: 'Worker task' }, expertise: writing,
  }))
  expect((await service.getSessionLaunchInfo(sessionId))?.isTeamWorker).toBe(true)
  expect((await service.getSessionMessages(sessionId))[0]).not.toHaveProperty('expertise')
  await service.clearSessionTranscript(sessionId, directory)
  const restarted = new SessionService()
  expect((await restarted.getSessionLaunchInfo(sessionId))?.isTeamWorker).toBe(true)
  await expect(restarted.updateSessionExpertise(sessionId, writing, general)).rejects.toMatchObject({
    statusCode: 409, code: 'EXPERTISE_UNAVAILABLE',
  })
})

test('an ephemeral side chat and a live worker cannot update expertise', async () => {
  const { sessionId, route, file } = await create(combined)
  const cliSessionId = crypto.randomUUID()
  const sideId = 'side-' + cliSessionId
  const launchInfo = (await sessionService.getSessionLaunchInfo(sessionId))!
  registerSideChat({
    sessionId: sideId, parentSessionId: sessionId, cliSessionId, resumePath: file, resumeAt: 'fixture',
    launchInfo: { ...launchInfo, filePath: '' }, createdAt: new Date().toISOString(), started: false, closed: false,
  })
  liveSessions.set(sessionId, { teamWorker: true, cliRuntime: { cliRuntimeId: 'bundled' } })
  try {
    await expect(sessionService.updateSessionExpertise(sideId, writing, combined)).rejects.toMatchObject({ statusCode: 409 })
    for (const path of ['/' + sideId + '/expertise', route]) {
      expect((await request('GET', path)).status).toBe(409)
      expect((await request('PUT', path, { expertise: writing, previous: combined })).status).toBe(409)
    }
    expect(getSideChat(sideId)?.launchInfo.expertise).toEqual(combined)
    expect((await sessionService.getSessionLaunchInfo(sessionId))?.expertise).toEqual(combined)
  } finally {
    liveSessions.delete(sessionId)
    closeSideChatsForParent(sessionId)
  }
})

test('an installed CLI running without a persisted pin cannot accept an edit', async () => {
  const { sessionId, route, file } = await create(general)
  const original = await readFile(file, 'utf8')
  liveSessions.set(sessionId, { cliRuntime: { cliRuntimeId: 'installed' } })
  try {
    const body = { expertise: writing, previous: general, cliRuntimeId: 'bundled' }
    expect((await request('PUT', route, body)).status).toBe(409)
    expect(await readFile(file, 'utf8')).toBe(original)
    liveSessions.set(sessionId, { cliRuntime: { cliRuntimeId: 'bundled' } })
    expect((await request('PUT', route, body)).status).toBe(200)
  } finally {
    liveSessions.delete(sessionId)
  }
})

test('oversized metadata survives cold launch and clear, and a later future version blocks replacement', async () => {
  const { sessionId, route, file } = await create(general)
  const expertise = { ...combined, extra: 'preserve' }
  await appendFile(file, lines({ type: 'session-meta', padding: 'x'.repeat(HISTORY_SEMANTIC_RECORD_BYTES), expertise }))
  const restarted = new SessionService()
  expect((await restarted.getSessionLaunchInfo(sessionId))?.expertise).toEqual(combined)
  await restarted.clearSessionTranscript(sessionId, directory)
  expect(await (await request('GET', route)).json()).toEqual({ expertise: combined })
  expect((await request('PUT', route, { expertise: writing, previous: combined })).status).toBe(200)
  expect(JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!).expertise).toEqual({ ...writing, extra: 'preserve' })
  await appendFile(file, lines({ type: 'session-meta', expertise: { version: 2, ids: [], extra: 'future' } }))
  const original = await readFile(file, 'utf8')
  expect((await request('GET', route)).status).toBe(409)
  expect((await request('PUT', route, { expertise: general, previous: general })).status).toBe(409)
  expect(await readFile(file, 'utf8')).toBe(original)
})

test('unrelated runtime, title and clear operations preserve unsupported expertise verbatim', async () => {
  for (const expertise of [null, { version: 1, ids: ['unknown'] }, { version: 3, future: ['x'] }]) {
    const { sessionId, route, file } = await create(combined)
    await appendFile(file, lines({ type: 'session-meta', expertise }))
    await sessionService.renameSession(sessionId, 'Renamed')
    await sessionService.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
    await sessionService.clearSessionTranscript(sessionId, directory)
    const saved = JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!)
    expect(saved).toMatchObject({ type: 'session-meta', permissionMode: 'plan', expertise })
    expect((await request('PUT', route, { expertise: writing, previous: general })).status).toBe(409)
  }
})

test('the first edit after an unterminated legacy record starts a separate JSONL line', async () => {
  const { sessionId, file, route } = await create()
  const last = JSON.stringify({ type: 'user', uuid: 'old', message: { role: 'user', content: 'Last prompt' } })
  await writeFile(file, last)
  expect((await request('PUT', route, { expertise: writing, previous: general })).status).toBe(200)
  expect((await readFile(file, 'utf8')).startsWith(last + '\n')).toBe(true)
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({ expertise: writing, transcriptMessageCount: 1 })
})

test('a partial record fences edits until the original writer finishes it', async () => {
  const { sessionId, file } = await create(combined)
  await appendFile(file, '{"type":"session-meta","expertise":')
  const partial = await readFile(file, 'utf8')
  await expect(sessionService.updateSessionExpertise(sessionId, general, combined)).rejects.toMatchObject({ statusCode: 409 })
  expect(await readFile(file, 'utf8')).toBe(partial)
  await appendFile(file, JSON.stringify(writing) + '}\n')
  await expect(sessionService.updateSessionExpertise(sessionId, general, combined)).rejects.toMatchObject({ statusCode: 409 })
  expect(await sessionService.updateSessionExpertise(sessionId, general, writing)).toEqual(general)
})

test('a retry after a failed sync recognizes an already appended selection', async () => {
  const { sessionId, file } = await create(general)
  const handle = await open(file)
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  await handle.close()
  const sync = spyOn(prototype, 'sync').mockRejectedValueOnce(new Error('fixture sync failure'))
  try {
    await expect(sessionService.updateSessionExpertise(sessionId, writing, general)).rejects.toThrow('fixture sync failure')
  } finally {
    sync.mockRestore()
  }
  const written = await readFile(file, 'utf8')
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.expertise).toEqual(writing)
  expect(await sessionService.updateSessionExpertise(sessionId, writing, general)).toEqual(writing)
  expect(await readFile(file, 'utf8')).toBe(written)
})

test('re-enabling retention keeps private edits off disk and reflects the next explicit persisted edit', async () => {
  const { route, sessionId, file } = await create(general)
  const original = await readFile(file, 'utf8')
  const settings = join(directory, 'settings.json')
  await writeFile(settings, JSON.stringify({ cleanupPeriodDays: 0 }))
  resetSettingsCache()
  expect((await request('PUT', route, { expertise: combined, previous: general })).status).toBe(200)
  expect(await readFile(file, 'utf8')).toBe(original)
  await writeFile(settings, JSON.stringify({ cleanupPeriodDays: 30 }))
  resetSettingsCache()
  expect((await request('PUT', route, { expertise: writing, previous: combined })).status).toBe(200)
  expect(await (await request('GET', route)).json()).toEqual({ expertise: writing })
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.expertise).toEqual(writing)
  const persisted = await readFile(file, 'utf8')
  expect(persisted.startsWith(original)).toBe(true)
  const appended = persisted.slice(original.length).trim().split('\n').map(line => JSON.parse(line))
  expect(appended).toEqual([{ type: 'session-meta', isMeta: true, expertise: writing, timestamp: expect.any(String) }])
  await new SessionService().updateSessionExpertise(sessionId, general, writing)
  expect((await sessionService.getSessionLaunchInfo(sessionId))?.expertise).toEqual(general)
  await expect(sessionService.updateSessionExpertise(sessionId, combined, writing)).rejects.toMatchObject({ statusCode: 409 })
})

for (const memory of [false, true]) {
  test('selector edits keep empty sessions replaceable but never renew an unrelated claim, memory=' + memory, async () => {
    if (memory) {
      await writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
      resetSettingsCache()
    }
    const { sessionId, route } = await create(combined)
    const empty = await create(general)
    await sessionService.appendSessionMetadata(empty.sessionId, { workDir: directory, runtimeModelId: 'mock' }, undefined, 'prewarm')
    expect((await request('PUT', empty.route, { expertise: combined, previous: general })).status).toBe(200)
    expect((await request('PUT', empty.route, { expertise: writing, previous: combined })).status).toBe(200)
    try {
      expect((await request('POST', '/' + empty.sessionId + '/discard-placeholder')).status).toBe(200)
      expect((await request('GET', empty.route)).status).toBe(404)
    } finally {
      conversationService.unmarkSessionDeleted(empty.sessionId)
    }
    await sessionService.renameSession(sessionId, 'Keep my session')
    await sessionService.appendSessionMetadata(sessionId, { workDir: directory, runtimeModelId: 'mock' }, undefined, 'prewarm')
    expect((await request('PUT', route, { expertise: writing, previous: combined })).status).toBe(200)
    await expect(sessionService.discardPlaceholder(sessionId, () => {})).rejects.toMatchObject({ statusCode: 409 })
    await sessionService.clearSessionTranscript(sessionId, directory)
    expect(await (await request('GET', route)).json()).toEqual({ expertise: writing })
    if (memory) expect(await sessionService.findSessionFile(sessionId)).toBeNull()
  })
}

async function startWorktree(sessionId: string) {
  const workDir = join(directory, 'worktree')
  const folder = join(directory, 'projects', sanitizePath(workDir))
  await mkdir(folder, { recursive: true })
  const target = join(folder, sessionId + '.jsonl')
  await writeFile(target, lines({
    type: 'user', uuid: 'first', cwd: workDir, message: { role: 'user', content: 'First turn' }, expertise: writing,
  }))
  return { workDir, target }
}

test('an oversized placeholder cannot drop its installed CLI pin when the first turn lands in a worktree', async () => {
  const { sessionId, file } = await create(combined)
  await appendFile(file, lines({
    type: 'session-meta', padding: 'x'.repeat(HISTORY_SEMANTIC_RECORD_BYTES), cliRuntimeId: 'installed',
  }))
  const { workDir, target } = await startWorktree(sessionId)
  const original = await readFile(target, 'utf8')
  const service = new SessionService()
  await expect(service.updateSessionExpertise(sessionId, writing, combined)).rejects.toMatchObject({
    statusCode: 409, code: 'EXPERTISE_UNAVAILABLE',
  })
  expect(await readFile(target, 'utf8')).toBe(original)
  await service.appendSessionMetadata(sessionId, { workDir })
  expect(await service.deletePlaceholderSessionFiles(sessionId, workDir)).toBe(1)
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({
    filePath: target, expertise: combined, cliRuntimeId: 'installed',
  })
})

test('an interrupted placeholder append cannot bypass an existing installed CLI pin', async () => {
  const { sessionId, file } = await create(combined)
  await appendFile(file, lines({ type: 'session-meta', cliRuntimeId: 'installed' }) + '{"type":')
  const { target } = await startWorktree(sessionId)
  const before = await readFile(target, 'utf8')
  await expect(sessionService.updateSessionExpertise(sessionId, writing, general)).rejects.toMatchObject({
    statusCode: 409, code: 'EXPERTISE_UNAVAILABLE',
  })
  expect(await readFile(target, 'utf8')).toBe(before)
})

test.each(['current', 'future'])('worktree startup transfers the %s placeholder selection before cleanup', async version => {
  const { sessionId, route, file } = await create(combined)
  const future = version === 'future'
  const selection = future ? { version: 3, future: ['keep'] } : combined
  if (future) await appendFile(file, lines({
    type: 'session-meta', padding: 'x'.repeat(HISTORY_SEMANTIC_RECORD_BYTES), expertise: selection,
  }))
  const { workDir, target } = await startWorktree(sessionId)
  const before = await request('GET', route)
  if (future) expect(before.status).toBe(409)
  else expect(await before.json()).toEqual({ expertise: combined })
  await sessionService.appendSessionMetadata(sessionId, { workDir })
  expect(await sessionService.deletePlaceholderSessionFiles(sessionId, workDir)).toBe(1)
  const saved = JSON.parse((await readFile(target, 'utf8')).trim().split('\n').at(-1)!)
  expect(saved).toMatchObject({ type: 'session-meta', expertise: selection })
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.expertise).toEqual(future ? undefined : combined)
})

test('only human prompts own expertise in restored history, including prompts with no origin field', async () => {
  const service = new SessionService()
  const { sessionId } = await service.createSession(directory)
  const file = (await service.getSessionLaunchInfo(sessionId))!.filePath
  const user = { type: 'user', message: { role: 'user', content: 'Question' }, expertise: combined }
  await appendFile(file, lines(
    { ...user, uuid: 'keyboard' },
    { ...user, uuid: 'desktop', origin: { kind: 'human' } },
    { ...user, uuid: 'remote', origin: { kind: 'channel', server: 'fixture' } },
    { ...user, uuid: 'coordinator', origin: { kind: 'coordinator' } },
    { ...user, uuid: 'task', origin: { kind: 'task-notification' } },
    { ...user, uuid: 'invalid', origin: null },
    { ...user, uuid: 'virtual', isVirtual: true },
    { ...user, uuid: 'child', parent_tool_use_id: 'agent' },
    { ...user, uuid: 'side', isSidechain: true },
  ))
  const restarted = new SessionService()
  const { messages } = await restarted.getSessionHistoryPage(sessionId)
  expect(messages.filter(message => message.expertise).map(message => message.id)).toEqual(['keyboard', 'desktop'])
  expect((await restarted.getSessionLaunchInfo(sessionId))?.expertise).toEqual(general)
})

test('full and paged HTTP history project validated turn selections only for real user prompts', async () => {
  const { sessionId, file, route } = await create(writing)
  const user = { type: 'user', message: { role: 'user', content: 'Question' } }
  await appendFile(file, lines(
    { ...user, uuid: 'plain', expertise: { ...combined, instruction: 'ignored' } },
    { ...user, uuid: 'empty', expertise: general, message: { role: 'user', content: [{ type: 'text', text: 'Again' }] } },
    { ...user, uuid: 'legacy' },
    { ...user, uuid: 'invalid', expertise: { version: 1, ids: ['coding', 'coding'] } },
    { ...user, uuid: 'future', expertise: { version: 2, ids: ['writing'] } },
    { ...user, uuid: 'nested', message: { ...user.message, expertise: combined } },
    { ...user, uuid: 'synthetic', isSynthetic: true, expertise: combined },
    { ...user, uuid: 'meta', isMeta: true, expertise: combined },
    { ...user, uuid: 'summary', isCompactSummary: true, expertise: combined },
    { ...user, uuid: 'display', isVisibleInTranscriptOnly: true, expertise: combined },
    { type: 'assistant', uuid: 'reply', message: { role: 'assistant', content: 'Answer' }, expertise: combined },
    { ...user, uuid: 'tool', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'done' }] }, expertise: combined },
  ))
  for (const suffix of ['/messages', '/messages?mode=full']) {
    const response = await request('GET', '/' + sessionId + suffix)
    expect(response.status).toBe(200)
    const { messages } = await response.json() as { messages: MessageEntry[] }
    expect(messages.filter(message => 'expertise' in message).map(message => [message.id, message.expertise]))
      .toEqual([['plain', combined], ['empty', general]])
    expect(messages.map(message => message.id)).toEqual(['plain', 'empty', 'legacy', 'invalid', 'future', 'nested', 'summary', 'display', 'reply', 'tool'])
  }
  expect(await (await request('GET', route)).json()).toEqual({ expertise: writing })
})
