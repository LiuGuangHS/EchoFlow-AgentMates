import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { UUID } from 'node:crypto'
import { existsSync, mkdtempSync, promises as fs, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  getPromptId, getSessionId, getSessionProjectDir, isSessionPersistenceDisabled,
  regenerateSessionId, setPromptId, setSessionPersistenceDisabled, switchSession,
} from '../../bootstrap/state.js'
import { offlineFetch } from '../../server/__tests__/helpers/offlineFetch.js'
import { envNamesWithLegacy, legacyEnvName } from '../../shared/brandCompatibility.js'
import { loadMessagesFromJsonlPath } from '../../utils/conversationRecovery.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { createAssistantMessage, createCompactBoundaryMessage, createUserMessage } from '../../utils/messages.js'
import {
  clearSessionMessagesCache, flushSessionStorage, getProjectDir, getTranscriptPath,
  recordTranscript, resetProjectForTesting, restoreSessionMetadata, saveCustomTitle,
} from '../../utils/sessionStorage.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { clearDumpState, createDumpPromptsFetch, getDumpPromptsPath, getLastApiRequests } from './dumpPrompts.js'
import {
  flushPromptSnapshotWritesForTests, recordPromptSnapshot, recordUserContextSnapshot,
  resetPromptSnapshotStateForTests,
} from './promptSnapshot.js'
import {
  clearTraceCaptureStateForTests, drainTraceCaptureForTests, getTraceStorageDir,
  setTraceAppendBeforeWriteHookForTests, shouldCaptureApiTrace, traceCaptureService,
  updateTraceCaptureSettings,
} from './traceCapture.js'

const keys = [
  'TEST_ENABLE_SESSION_PERSISTENCE',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SKIP_PROMPT_HISTORY', 'USER_TYPE',
  ...['TRACE_DIR', 'TRACE_API_CALLS', 'PROMPT_SNAPSHOT', 'LOCAL_INDEX'].flatMap(name => envNamesWithLegacy(name)),
]
let root: string
let restore: () => void

beforeEach(() => {
  const env = keys.map(key => process.env[key])
  const originalFetch = globalThis.fetch
  const session = getSessionId()
  const project = getSessionProjectDir()
  const promptId = getPromptId()
  const disabled = isSessionPersistenceDisabled()
  restore = () => {
    globalThis.fetch = originalFetch
    setSessionPersistenceDisabled(disabled)
    setPromptId(promptId)
    switchSession(session, project)
    keys.forEach((key, i) => {
      if (env[i] === undefined) delete process.env[key]
      else process.env[key] = env[i]
    })
  }
  for (const key of keys) delete process.env[key]
  root = mkdtempSync(join(tmpdir(), 'cli-capture-'))
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
  process.env.ECHOFLOW_TRACE_API_CALLS = '1'
  process.env.ECHOFLOW_LOCAL_INDEX = 'off'
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  resetHistory()
  setSessionPersistenceDisabled(false)
  regenerateSessionId()
  resetPromptSnapshotStateForTests({ resolvePath: snapshotPath })
  globalThis.fetch = offlineFetch(async (_, init) => Response.json({ reply: 'answer-' + JSON.parse(String(init?.body)).model }))
})

afterEach(async () => {
  await flushSessionStorage()
  resetHistory()
  await flushPromptSnapshotWritesForTests()
  await drainTraceCaptureForTests()
  resetPromptSnapshotStateForTests()
  clearTraceCaptureStateForTests()
  clearDumpState(basename(root))
  restore()
  rmSync(root, { recursive: true, force: true })
})

function resetHistory() {
  getProjectDir.cache.clear?.()
  resetProjectForTesting()
  clearSessionMessagesCache()
  resetSettingsCache()
}

const snapshotPath = () => join(root, getSessionId(), 'prompt-snapshots.jsonl')
const tracePath = () => join(getTraceStorageDir(), getSessionId() + '.jsonl')
function retention(days: number) {
  const path = join(root, 'settings.json')
  writeFileSync(path + '.tmp', JSON.stringify({ cleanupPeriodDays: days }))
  renameSync(path + '.tmp', path)
}

function createFetch() {
  return createDumpPromptsFetch(basename(root), { traceSessionId: getSessionId() })!
}

async function send(fetcher: ReturnType<typeof createFetch>, model: string, content: string) {
  recordUserContextSnapshot({ userContext: { claudeMd: content } })
  recordPromptSnapshot({ systemPrompt: [content], model, tools: [] })
  const response = await fetcher('https://fixture.invalid/v1/messages', {
    method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
  })
  expect(await response.json()).toEqual({ reply: 'answer-' + model })
  await flushPromptSnapshotWritesForTests()
  // Let the detached response clone enqueue its write.
  await new Promise<void>(resolve => setImmediate(resolve))
  await drainTraceCaptureForTests()
}

test.each(['trace', 'retention'])('a running CLI stops %s capture and excludes replayed history after re-enable', async setting => {
  retention(365)
  const fetcher = createFetch()
  await send(fetcher, 'allowed', 'first question')
  // recordCall resolves before the separate completion event is queued.
  for (let i = 0; i < 30; i++) {
    const trace = await traceCaptureService.getSessionTrace(getSessionId())
    if (trace.events.some(event => event.phase === 'api_call_completed')) break
    await Bun.sleep(5)
  }
  const original = readFileSync(tracePath(), 'utf8')
  const snapshot = readFileSync(snapshotPath(), 'utf8')
  expect(original).toContain('first question')
  expect(original).toContain('answer-allowed')
  expect(snapshot).toContain('first question')

  if (setting === 'trace') await updateTraceCaptureSettings({ enabled: false })
  else retention(0)
  await send(fetcher, 'private', 'second question')
  expect(readFileSync(tracePath(), 'utf8')).toBe(original)
  expect(readFileSync(snapshotPath(), 'utf8')).toBe(snapshot)

  if (setting === 'trace') await updateTraceCaptureSettings({ enabled: true })
  else retention(365)
  await send(createFetch(), 'resumed', 'second question and answer-private')
  expect(readFileSync(tracePath(), 'utf8')).toBe(original)
  expect(readFileSync(snapshotPath(), 'utf8')).toBe(snapshot)

  regenerateSessionId()
  await send(createFetch(), 'clean', 'new session')
  expect(readFileSync(tracePath(), 'utf8')).toContain('new session')
  expect(readFileSync(snapshotPath(), 'utf8')).toContain('new session')
})

test.each(['no-session-persistence', 'skip-history', 'trace-off'])('desktop capture respects %s', async reason => {
  delete process.env.ECHOFLOW_TRACE_API_CALLS
  if (reason === 'no-session-persistence') setSessionPersistenceDisabled(true)
  if (reason === 'skip-history') process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = '1'
  if (reason === 'trace-off') process.env[legacyEnvName('TRACE_API_CALLS')] = '0'
  await send(createFetch(), 'private', 'side chat with parent context')
  expect([existsSync(tracePath()), existsSync(snapshotPath())]).toEqual([false, false])
})

test('a reused fetch wrapper skips deferred debug dumps and request caching after revocation', async () => {
  process.env.USER_TYPE = 'ant'
  const fetcher = createFetch()
  const before = getLastApiRequests()
  await updateTraceCaptureSettings({ enabled: false })
  const response = await fetcher('https://fixture.invalid/v1/messages', {
    method: 'POST', body: JSON.stringify({ model: 'private', messages: [] }),
  })
  expect(await response.json()).toEqual({ reply: 'answer-private' })
  await new Promise<void>(resolve => setImmediate(resolve))
  await drainTraceCaptureForTests()
  expect(getLastApiRequests()).toEqual(before)
  expect(existsSync(getDumpPromptsPath(basename(root)))).toBe(false)
  expect(existsSync(tracePath())).toBe(false)
})

test('standalone CLI opt-in respects the query gate when no fetch wrapper is created', () => {
  process.env.CLAUDE_CODE_ENTRYPOINT = 'cli'
  delete process.env.ECHOFLOW_TRACE_API_CALLS
  expect(shouldCaptureApiTrace()).toBe(false)
  process.env[legacyEnvName('TRACE_API_CALLS')] = '1'
  expect(shouldCaptureApiTrace()).toBe(true)
  retention(0)
  expect(shouldCaptureApiTrace()).toBe(false)
  retention(365)
  expect(shouldCaptureApiTrace()).toBe(false)
  regenerateSessionId()
  expect(shouldCaptureApiTrace()).toBe(true)
})

test('a queued write checks the original session after a session switch', async () => {
  retention(365)
  const original = tracePath()
  setTraceAppendBeforeWriteHookForTests(async () => retention(0))
  const pending = traceCaptureService.recordEvent({
    source: 'anthropic', sessionId: getSessionId(), phase: 'failed', message: 'queued error',
  })
  regenerateSessionId()
  expect(await pending).toBeNull()
  expect(existsSync(original)).toBe(false)
  retention(365)
  expect(shouldCaptureApiTrace()).toBe(true)
})

test('a denied owner stops capture before the payload or queue is reached', async () => {
  const sessionId = getSessionId()
  const denied = () => false
  const payload = () => { throw new Error('unexpected payload access') }
  expect(await traceCaptureService.recordCall({
    sessionId, source: 'proxy', canWrite: denied, get request() { return payload() },
  })).toBeNull()
  expect(await traceCaptureService.recordEvent({
    sessionId, phase: 'api_retry', canWrite: denied, get message() { return payload() },
  })).toBeNull()
  expect(await traceCaptureService.recordEvent({
    sessionId, source: 'anthropic', phase: 'failed', canWrite: denied,
  })).toBeNull()

  let allowed = true
  const pending = traceCaptureService.recordCall({
    sessionId, source: 'proxy', canWrite: () => allowed,
    request: {
      get body() {
        allowed = false
        return 'revoked while preparing'
      },
    },
  })
  allowed = true
  expect(await pending).toBeNull()
  expect(existsSync(tracePath())).toBe(false)
})

test('revocation cancels the pending proxy write and queued events including a sourceless SDK retry', async () => {
  let active = true
  const owner = { sessionId: getSessionId(), canWrite: () => active }
  setTraceAppendBeforeWriteHookForTests(async () => {
    setTraceAppendBeforeWriteHookForTests(null)
    active = false
  })
  const writes = await Promise.all([
    traceCaptureService.recordCall({ ...owner, source: 'proxy', status: 'pending', request: {} }),
    traceCaptureService.recordEvent({ ...owner, source: 'proxy', phase: 'api_call_started' }),
    traceCaptureService.recordEvent({ ...owner, phase: 'api_retry', message: 'private retry' }),
  ])
  expect(writes).toEqual([null, null, null])
  expect(existsSync(getTraceStorageDir())).toBe(false)
})

test('a queued completion retains its original guard when recording reopens', async () => {
  process.env.ECHOFLOW_LOCAL_INDEX = 'on'
  const sessionId = getSessionId()
  let active = true
  const call = { id: 'call', sessionId, source: 'proxy' as const, canWrite: () => active, request: {} }
  const pending = await traceCaptureService.recordCall({ ...call, status: 'pending' })
  const event = await traceCaptureService.recordEvent({ sessionId, phase: 'api_call_started', canWrite: call.canWrite })
  expect(pending).not.toHaveProperty('canWrite')
  expect(event).not.toHaveProperty('canWrite')
  const before = readFileSync(tracePath(), 'utf8')
  const completion = {
    ...call, request: { body: 'private question' }, response: { status: 200, body: 'private reply' },
  }
  setTraceAppendBeforeWriteHookForTests(async () => {
    active = false
    completion.canWrite = () => true
  })
  expect(await traceCaptureService.recordCall(completion)).toBeNull()
  expect(readFileSync(tracePath(), 'utf8')).toBe(before)
  const overview = await traceCaptureService.getSessionTraceOverview(sessionId)
  expect(overview.calls.map(entry => entry.status)).toEqual(['pending'])
  expect(overview.events.map(entry => entry.phase)).toEqual(['api_call_started'])
  expect(before + JSON.stringify(overview)).not.toContain('canWrite')
})

test.each(['default', 'shared'])('checks the owner after mkdir before creating a %s trace', async storage => {
  if (storage === 'shared') process.env.ECHOFLOW_TRACE_DIR = join(root, 'shared')
  const dir = getTraceStorageDir()
  const result = await traceCaptureService.recordEvent({
    sessionId: getSessionId(), phase: 'api_retry', canWrite: () => !existsSync(dir),
  })
  expect(existsSync(dir)).toBe(true)
  expect(result).toBeNull()
  expect(existsSync(tracePath())).toBe(false)
})

test('an owner error after the shared file opens prevents append and releases the queue', async () => {
  process.env.ECHOFLOW_TRACE_DIR = join(root, 'shared')
  const sessionId = getSessionId()
  await traceCaptureService.recordEvent({ sessionId, phase: 'started' })
  const file = tracePath()
  const before = readFileSync(file, 'utf8')
  const open = spyOn(fs, 'open')
  try {
    const canWrite = () => {
      if (open.mock.calls.some(([path]) => path === file)) throw new Error('owner unavailable')
      return true
    }
    expect(await traceCaptureService.recordCall({
      sessionId, source: 'proxy', request: { body: 'private' }, canWrite,
    })).toBeNull()
    expect(open).toHaveBeenCalled()
  } finally {
    open.mockRestore()
  }
  expect(readFileSync(file, 'utf8')).toBe(before)
  expect(await traceCaptureService.recordEvent({ sessionId, phase: 'fresh', canWrite: () => true })).not.toBeNull()
})

test('an approving owner cannot override native CLI or original-scope managed settings', async () => {
  const event = { sessionId: getSessionId(), phase: 'api_retry', canWrite: () => true }
  setSessionPersistenceDisabled(true)
  expect(await traceCaptureService.recordEvent({ ...event, source: 'anthropic' })).toBeNull()
  setSessionPersistenceDisabled(false)
  expect(await traceCaptureService.recordEvent({ ...event, source: 'proxy' })).not.toBeNull()
  process.env.ECHOFLOW_TRACE_API_CALLS = '0'
  expect(await traceCaptureService.recordEvent(event)).toBeNull()
  delete process.env.ECHOFLOW_TRACE_API_CALLS
  const original = tracePath()
  const before = readFileSync(original, 'utf8')
  setTraceAppendBeforeWriteHookForTests(async () => {
    await updateTraceCaptureSettings({ enabled: false })
    process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  })
  expect(await traceCaptureService.recordEvent(event)).toBeNull()
  expect(readFileSync(original, 'utf8')).toBe(before)
})

test('legacy managed defaults still respect a denying owner and stricter direct capture', async () => {
  delete process.env.ECHOFLOW_TRACE_API_CALLS
  await updateTraceCaptureSettings({ enabled: true })
  const file = join(getEchoFlowInternalDir(root), 'settings.json')
  const invalid = Buffer.from([0xff])
  writeFileSync(file, invalid)
  const event = { sessionId: getSessionId(), phase: 'api_retry' }
  expect(await traceCaptureService.recordEvent({ ...event, canWrite: () => false })).toBeNull()
  expect(await traceCaptureService.recordEvent({ ...event, source: 'anthropic' })).toBeNull()
  expect(await traceCaptureService.recordEvent(event)).not.toBeNull()
  expect(readFileSync(file)).toEqual(invalid)
})

test('queued snapshots recheck settings before appending', async () => {
  recordUserContextSnapshot({ userContext: { claudeMd: 'queued context' } })
  retention(0)
  await flushPromptSnapshotWritesForTests()
  expect(existsSync(snapshotPath())).toBe(false)
})

test.each(['before headers', 'mid-stream'])('a rapid off/on cycle %s keeps the reply out of Trace', async phase => {
  retention(365)
  const toggle = () => {
    retention(0)
    retention(365)
  }
  globalThis.fetch = offlineFetch(async () => {
    await drainTraceCaptureForTests()
    if (phase === 'before headers') toggle()
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"reply":'))
        setImmediate(() => {
          if (phase === 'mid-stream') toggle()
          controller.enqueue(new TextEncoder().encode('"answer-late"}'))
          controller.close()
        })
      },
    }))
  })
  await send(createFetch(), 'late', 'allowed before disable')
  const raw = readFileSync(tracePath(), 'utf8')
  expect(raw).toContain('api_call_started')
  expect(raw).not.toContain('answer-late')
  expect(shouldCaptureApiTrace()).toBe(false)
})

test.each(['--resume', '--fork-session', 'clean prefix', 'compaction'])('%s respects the selected transcript after a restart', async mode => {
  retention(365)
  const first = createUserMessage({ content: 'public' })
  const question = createUserMessage({ content: 'private' })
  const answer = createAssistantMessage({ content: 'private reply' })
  await recordTranscript([first])
  await flushSessionStorage()
  await updateTraceCaptureSettings({ enabled: false })
  await recordTranscript([first, question, answer])
  await flushSessionStorage()
  await updateTraceCaptureSettings({ enabled: true })
  if (mode === 'compaction') {
    await recordTranscript([
      createCompactBoundaryMessage('manual', 200, answer.uuid),
      createUserMessage({ content: 'summary of private reply', isCompactSummary: true }),
    ])
    await flushSessionStorage()
  }

  const { messages } = await loadMessagesFromJsonlPath(getTranscriptPath())
  expect(JSON.stringify(messages)).toContain('private reply')
  const selected = mode === 'clean prefix' ? messages.slice(0, 1) : messages
  clearTraceCaptureStateForTests()
  resetHistory()
  if (mode !== '--resume') regenerateSessionId()
  await recordTranscript([...selected, createUserMessage({ content: 'next' })])
  await flushSessionStorage()
  const allowed = mode === 'clean prefix'
  expect(shouldCaptureApiTrace()).toBe(allowed)
  await send(createFetch(), 'after-restart', JSON.stringify(selected))
  expect([existsSync(tracePath()), existsSync(snapshotPath())]).toEqual([allowed, allowed])
  const saved = readFileSync(getTranscriptPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(saved.find(m => m.uuid === first.uuid)?.traceExcluded).toBeUndefined()
  if (mode === '--fork-session') {
    for (const message of [question, answer]) {
      expect(saved.find(m => m.uuid === message.uuid)).toMatchObject({ sessionId: getSessionId(), traceExcluded: true })
    }
  }
})

test('an interrupted private prompt is excluded before the CLI requeues it with a new UUID', async () => {
  const prompt = { ...createUserMessage({ content: 'private' }), traceExcluded: true }
  restoreSessionMetadata({ messages: [prompt] })
  await recordTranscript([createUserMessage({ content: prompt.message.content })])
  await flushSessionStorage()
  expect(shouldCaptureApiTrace()).toBe(false)
  expect(JSON.parse(readFileSync(getTranscriptPath(), 'utf8').trim())).toMatchObject({ traceExcluded: true })
})

test('zero retention beats a stale settings cache at submission, flush and metadata writes', async () => {
  retention(365)
  const first = createUserMessage({ content: 'allowed' })
  await recordTranscript([first])
  await flushSessionStorage()
  const path = getTranscriptPath()
  const before = readFileSync(path, 'utf8')
  const queued = createUserMessage({ content: 'queued' })
  await recordTranscript([first, queued])
  retention(0)
  expect(getInitialSettings().cleanupPeriodDays).toBe(365)
  await flushSessionStorage()
  await saveCustomTitle(getSessionId() as UUID, 'private title')
  const history = [first, queued, createUserMessage({ content: 'private prompt' })]
  setPromptId(crypto.randomUUID())
  await recordTranscript(history)
  await flushSessionStorage()
  expect(readFileSync(path, 'utf8')).toBe(before)
  retention(365)
  const late = createAssistantMessage({ content: 'private late reply' })
  await recordTranscript([...history, late])
  setPromptId(crypto.randomUUID())
  await recordTranscript([...history, late, createUserMessage({ content: 'fresh' })])
  await flushSessionStorage()
  const saved = readFileSync(path, 'utf8')
  expect(saved).toContain('fresh')
  expect(saved).not.toMatch(/private|queued/)
})

test('revocation while building a transcript entry also excludes the late reply', async () => {
  retention(365)
  setPromptId(crypto.randomUUID())
  const question = {
    ...createUserMessage({ content: 'private question' }),
    // Flip the file as the writer copies the message, after its async setup.
    get permissionMode() {
      retention(0)
      return undefined
    },
  }
  await recordTranscript([question])
  expect(JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).cleanupPeriodDays).toBe(0)
  retention(365)
  const captureAfterReopen = shouldCaptureApiTrace()
  const history = [question, createAssistantMessage({ content: 'private reply' })]
  await recordTranscript(history)
  setPromptId(crypto.randomUUID())
  await recordTranscript([...history, createUserMessage({ content: 'fresh' })])
  await flushSessionStorage()
  const saved = readFileSync(getTranscriptPath(), 'utf8')
  expect({ captured: captureAfterReopen, privateReply: saved.includes('private reply') })
    .toEqual({ captured: false, privateReply: false })
  expect(saved).not.toContain('private question')
  expect(saved).toContain('fresh')
})

test.each(['', '  \t\r\n', '\uFEFF\r\n'])('empty user settings keep the CLI default for history (%j)', async content => {
  const settings = join(root, 'settings.json')
  writeFileSync(settings, content)
  expect(getInitialSettings().cleanupPeriodDays).not.toBe(0)
  await recordTranscript([createUserMessage({ content: 'kept with empty settings' })])
  await flushSessionStorage()
  expect(existsSync(getTranscriptPath())).toBe(true)
  expect(readFileSync(getTranscriptPath(), 'utf8')).toContain('kept with empty settings')
  expect(shouldCaptureApiTrace()).toBe(true)
  expect(readFileSync(settings, 'utf8')).toBe(content)
})

test('a broken retention setting cannot release a pending write or a late response', async () => {
  retention(365)
  setPromptId(crypto.randomUUID())
  const first = createUserMessage({ content: 'private question' })
  await recordTranscript([first])
  const settings = join(root, 'settings.json')
  const broken = '{"cleanupPeriodDays":0'
  writeFileSync(settings, broken)
  await flushSessionStorage()
  expect(shouldCaptureApiTrace()).toBe(false)
  expect(readFileSync(settings, 'utf8')).toBe(broken)
  retention(365)
  const history = [first, createAssistantMessage({ content: 'private reply' })]
  await recordTranscript(history)
  setPromptId(crypto.randomUUID())
  await recordTranscript([...history, createUserMessage({ content: 'new question' })])
  await flushSessionStorage()
  const saved = readFileSync(getTranscriptPath(), 'utf8')
  expect(saved).not.toContain('private')
  expect(saved).toContain('new question')
})

test('reopening user retention allows a clean session even when the watcher still has zero', async () => {
  retention(0)
  expect(getInitialSettings().cleanupPeriodDays).toBe(0)
  retention(365)
  regenerateSessionId()
  await recordTranscript([createUserMessage({ content: 'clean' })])
  await flushSessionStorage()
  expect(shouldCaptureApiTrace()).toBe(true)
  expect(readFileSync(getTranscriptPath(), 'utf8')).toContain('clean')
})

test.each(['user', 'managed'])('an unrelated %s settings edit does not poison the active session', async source => {
  retention(365)
  await updateTraceCaptureSettings({ enabled: true })
  const file = join(source === 'user' ? root : getEchoFlowInternalDir(root), 'settings.json')
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  globalThis.fetch = offlineFetch(async () => {
    await drainTraceCaptureForTests()
    writeFileSync(file, JSON.stringify({ ...settings, language: 'fr' }))
    return Response.json({ reply: 'answer-allowed' })
  })
  await send(createFetch(), 'allowed', 'before language change')
  expect(shouldCaptureApiTrace()).toBe(true)
  expect(readFileSync(tracePath(), 'utf8')).toContain('answer-allowed')
})
