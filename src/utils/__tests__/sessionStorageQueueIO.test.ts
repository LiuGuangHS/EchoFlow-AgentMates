import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import * as syncFs from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getPromptId, getSessionId, getSessionProjectDir, setPromptId, switchSession } from '../../bootstrap/state.js'
import {
  clearTraceCaptureStateForTests,
  shouldCaptureApiTrace,
  updateTraceCaptureSettings,
} from '../../services/api/traceCapture.js'
import { asSessionId } from '../../types/ids.js'
import { loadMessagesFromJsonlPath } from '../conversationRecovery.js'
import * as git from '../git.js'
import { createAssistantMessage, createUserMessage } from '../messages.js'
import {
  adoptResumedSessionFile,
  cacheSessionTitle,
  clearSessionMessagesCache,
  doesMessageExistInSession,
  flushSessionStorage,
  getProjectDir,
  getTranscriptPath,
  reAppendSessionMetadata,
  recordQueueOperation,
  recordTranscript,
  resetProjectFlushStateForTesting,
  resetProjectForTesting,
  resetSessionFilePointer,
  saveTag,
  setInternalEventWriter,
} from '../sessionStorage.js'
import { resetSettingsCache, setSessionSettingsCache } from '../settings/settingsCache.js'

const { constants } = syncFs
const previousConfig = process.env.CLAUDE_CONFIG_DIR
const previousPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
const previousTrace = process.env.ECHOFLOW_TRACE_API_CALLS
let previousPrompt: string | null
let previousSession: ReturnType<typeof getSessionId>
let previousDir: string | null
let root: string
let path: string

function retention(cleanupPeriodDays: number) {
  setSessionSettingsCache({ settings: { cleanupPeriodDays }, errors: [] })
}

beforeEach(async () => {
  previousPrompt = getPromptId()
  setPromptId(null)
  previousSession = getSessionId()
  previousDir = getSessionProjectDir()
  root = await fs.mkdtemp(join(tmpdir(), 'transcript-queue-'))
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  process.env.ECHOFLOW_TRACE_API_CALLS = '1'
  getProjectDir.cache.clear?.()
  resetProjectForTesting()
  clearSessionMessagesCache()
  retention(365)
  switchSession(asSessionId(randomUUID()))
  path = getTranscriptPath()
  spyOn(git, 'getBranch').mockResolvedValue('fixture')
})

afterEach(async () => {
  resetProjectFlushStateForTesting()
  mock.restore()
  clearTraceCaptureStateForTests()
  setPromptId(previousPrompt)
  switchSession(previousSession, previousDir)
  resetProjectForTesting()
  clearSessionMessagesCache()
  getProjectDir.cache.clear?.()
  resetSettingsCache()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
  else process.env.TEST_ENABLE_SESSION_PERSISTENCE = previousPersistence
  if (previousTrace === undefined) delete process.env.ECHOFLOW_TRACE_API_CALLS
  else process.env.ECHOFLOW_TRACE_API_CALLS = previousTrace
  await fs.rm(root, { recursive: true, force: true })
})

const eio = () => Object.assign(new Error('fixture EIO'), { code: 'EIO' })
const user = (content: string) => createUserMessage({ content })

async function rows(file = path) {
  return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
}

// Intercept only the existing writer's drain, after transcript creation.
function nextDrain(intercept: (file: fs.FileHandle) => void, failOpen = false, targetPath = path) {
  const open = fs.open
  const hook = spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const [target, flags] = args
    if (target !== targetPath || typeof flags !== 'number' || !(flags & constants.O_APPEND) || flags & constants.O_CREAT) {
      return open(...args)
    }
    hook.mockRestore()
    if (failOpen) throw eio()
    const file = await open(...args)
    intercept(file)
    return file
  })
}

function failDrain(phase: string) {
  nextDrain(file => {
    if (phase === 'close') {
      const close = file.close.bind(file)
      file.close = async () => {
        await close()
        throw eio()
      }
    } else {
      const append = file.appendFile.bind(file)
      file.appendFile = async data => {
        if (phase === 'after append') await append(data)
        throw eio()
      }
    }
  }, phase === 'open')
}

test.each(['open', 'before append', 'after append', 'close'])('EIO at %s keeps A before B and never resubmits the accepted event', async phase => {
  const events: unknown[] = []
  setInternalEventWriter(async (_, payload) => { events.push(payload.uuid) })
  const a = { ...user('A'), future: { keep: '保留' } }
  const b = user('B')
  await recordTranscript([a])
  failDrain(phase)
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  await flushSessionStorage()
  await recordTranscript([a, b])
  await flushSessionStorage()
  const saved = await rows()
  expect(saved.map(row => [row.uuid, row.parentUuid])).toEqual([[a.uuid, null], [b.uuid, a.uuid]])
  expect(saved[0].future).toEqual(a.future)
  expect(events).toEqual([a.uuid, b.uuid])
})

test('retry resumes after an exact complete UTF-8 row, ahead of newly queued work and without changing legacy bytes', async () => {
  const old = user('legacy')
  const prefix = JSON.stringify({ ...old, sessionId: getSessionId(), parentUuid: null, future: { nested: 42 } }) + '\r\n'
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, prefix)
  const a = user('A 你好')
  const b = user('B')
  const c = user('C')
  await recordTranscript([old, a, b])
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      const bytes = Buffer.from(String(data))
      await append(bytes.subarray(0, bytes.indexOf(10) + 1))
      throw eio()
    }
  })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  expect((await rows()).map(row => row.uuid)).toEqual([old.uuid, a.uuid])
  await Promise.all([recordTranscript([old, a, b, c]), recordTranscript([old, a, b, c])])
  await Promise.all([flushSessionStorage(), flushSessionStorage()])
  expect((await fs.readFile(path, 'utf8')).startsWith(prefix)).toBe(true)
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([
    [old.uuid, null], [a.uuid, old.uuid], [b.uuid, a.uuid], [c.uuid, b.uuid],
  ])
})

test('a torn UTF-8 row still blocks appends after a cold resume', async () => {
  const history = [user('old'), createAssistantMessage({ content: 'completed' })]
  await recordTranscript(history)
  await flushSessionStorage()
  await recordTranscript([...history, user('半行')])
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      const bytes = Buffer.from(String(data))
      const start = bytes.indexOf('半')
      expect(start).toBeGreaterThan(0)
      await append(bytes.subarray(0, start + 1))
      throw eio()
    }
  })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const damaged = await fs.readFile(path)
  await expect(flushSessionStorage()).rejects.toThrow()

  // A new process only has the file, without the old queue or UUID reservations.
  resetProjectForTesting()
  clearSessionMessagesCache()
  const { messages } = await loadMessagesFromJsonlPath(path)
  expect(messages.map(m => m.uuid)).toEqual(history.map(m => m.uuid))
  adoptResumedSessionFile()
  await recordTranscript([...messages, user('after restart')])
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await fs.readFile(path)).toEqual(damaged)
})

test('an exact queued object missing only LF can finish its batch without replay', async () => {
  const first = user('完整对象')
  const next = createAssistantMessage({ content: 'reply' })
  await recordTranscript([first, next])
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      const bytes = Buffer.from(String(data))
      await append(bytes.subarray(0, bytes.indexOf(10)))
      throw eio()
    }
  })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const prefix = await fs.readFile(path, 'utf8')
  expect(JSON.parse(prefix).uuid).toBe(first.uuid)
  await flushSessionStorage()
  expect((await fs.readFile(path, 'utf8')).startsWith(prefix + '\n{')).toBe(true)
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[first.uuid, null], [next.uuid, first.uuid]])
})

function legacyLine() {
  const old = user('历史')
  const line = JSON.stringify({
    ...old, sessionId: getSessionId(), parentUuid: null, isSidechain: false,
    version: '0.7.7', future: { keep: ['原样', 7] },
  })
  return { old, line }
}

test.each(['before append', 'separator only', 'after append', 'close'])(
  'an unterminated legacy object shares the queued proof across EIO at %s',
  async phase => {
    const { old, line } = legacyLine()
    await fs.mkdir(dirname(path), { recursive: true })
    await fs.writeFile(path, line)
    const { messages } = await loadMessagesFromJsonlPath(path)
    adoptResumedSessionFile()
    const next = user('new turn')
    const delivery = randomUUID()
    await recordTranscript([...messages, next])
    if (phase === 'separator only') failAfterFirstRow()
    else failDrain(phase)
    await expect(flushSessionStorage(delivery)).rejects.toMatchObject({ code: 'EIO' })
    if (phase === 'separator only') expect(await fs.readFile(path, 'utf8')).toBe(line + '\n')
    await recordTranscript([...messages, next])
    await flushSessionStorage()
    await flushSessionStorage(delivery)
    const saved = await rows()
    expect((await fs.readFile(path, 'utf8')).startsWith(line + '\n{')).toBe(true)
    expect(saved).toHaveLength(3)
    expect(saved[1]).toMatchObject({ uuid: next.uuid, parentUuid: old.uuid })
    expect(saved[2]).toMatchObject({ operation: 'consumed', source_uuid: delivery })
  },
)

test.each(['adopt', 'materialize', 'tag'])('synchronous metadata starts a new line after an intact long object on %s', async phase => {
  const { line } = legacyLine()
  const prefix = line + '\r\n' + JSON.stringify({ future: '文'.repeat(24000) }) + '\r'
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, prefix)
  if (phase === 'tag') {
    await saveTag(getSessionId() as UUID, 'kept')
  } else {
    cacheSessionTitle('kept')
    if (phase === 'adopt') adoptResumedSessionFile()
    else {
      await recordTranscript([user('continue')])
      await flushSessionStorage()
    }
  }
  const bytes = await fs.readFile(path, 'utf8')
  expect(bytes.startsWith(prefix + '\n{')).toBe(true)
  const saved = await rows()
  expect(saved[2]).toMatchObject(phase === 'tag' ? { type: 'tag', tag: 'kept' } : { type: 'custom-title', customTitle: 'kept' })
  expect(saved).toHaveLength(phase === 'materialize' ? 4 : 3)
})

test.each([
  ['truncated', Buffer.from('{"type":"user"')],
  ['broken UTF-8 in a string', Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xe6]), Buffer.from('"}')])],
  ['non-object', Buffer.from('[{"x":1}]')],
  ['joined objects', Buffer.from('{}{}')],
  ['whitespace', Buffer.from(' \t')],
] as const)('neither resume metadata nor the queue extends a %s tail', async (_, fragment) => {
  const { old, line } = legacyLine()
  const intact = line + '\n'
  const damaged = Buffer.concat([Buffer.from(intact), fragment])
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, damaged)
  cacheSessionTitle('new title')
  adoptResumedSessionFile()
  reAppendSessionMetadata()
  expect(await fs.readFile(path)).toEqual(damaged)
  await expect(saveTag(getSessionId() as UUID, 'new tag')).rejects.toThrow()
  const next = user('after repair')
  await recordTranscript([old, next])
  await expect(flushSessionStorage()).rejects.toThrow()
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await fs.readFile(path)).toEqual(damaged)
  await fs.writeFile(path, intact)
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[old.uuid, null], [next.uuid, old.uuid]])
})

test('a failed cold tail read blocks the drain and normal turns reuse the confirmed end', async () => {
  const { old, line } = legacyLine()
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, line)
  adoptResumedSessionFile()
  const first = user('first')
  await recordTranscript([old, first])
  nextDrain(file => { file.read = async () => { throw eio() } })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  expect(await fs.readFile(path, 'utf8')).toBe(line)
  await flushSessionStorage()
  const second = user('second')
  await recordTranscript([old, first, second])
  nextDrain(file => { file.read = async () => { throw new Error('unexpected tail read') } })
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([old.uuid, first.uuid, second.uuid])
})

test.each(['torn', 'foreign', 'extra tail'])('uncertain %s bytes block later messages and confirmations until the exact write is visible', async kind => {
  const a = user('A 你好')
  const b = user('B')
  await recordTranscript([a])
  let original = ''
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      original = String(data)
      const bytes = Buffer.from(original)
      if (kind === 'torn') await append(bytes.subarray(0, bytes.indexOf('你') + 1))
      if (kind === 'foreign') await append(original.replace('你好', '外部'))
      if (kind === 'extra tail') await append(original + '{"unfinished"')
      throw eio()
    }
  })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const partial = await fs.readFile(path)
  await recordTranscript([a, b])
  await expect(flushSessionStorage()).rejects.toThrow()
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await fs.readFile(path)).toEqual(partial)
  await fs.writeFile(path, original)
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[a.uuid, null], [b.uuid, a.uuid]])
})

test.each(['timer', 'explicit'])('a paused %s flush serializes later drains and concurrent callers', async trigger => {
  const a = user('A')
  const b = user('B')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      entered.resolve()
      await release.promise
      await append(data)
    }
  })
  await recordTranscript([a])
  const first = trigger === 'explicit' ? flushSessionStorage() : undefined
  await entered.promise
  await recordTranscript([a, b])
  await Bun.sleep(140)
  let done = false
  const second = flushSessionStorage().then(() => { done = true })
  try {
    await Bun.sleep(15)
    expect(done).toBe(false)
    expect(await rows()).toEqual([])
  } finally {
    release.resolve()
    await Promise.all([first, second])
  }
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid, b.uuid])
})

test.each(['before append', 'after append', 'close'])('consumption retries after %s EIO share one confirmed receipt', async phase => {
  const a = user('delivered')
  const delivery = randomUUID()
  await recordTranscript([a])
  failDrain(phase)
  await expect(flushSessionStorage(delivery)).rejects.toMatchObject({ code: 'EIO' })
  await flushSessionStorage()
  await Promise.all([flushSessionStorage(delivery), flushSessionStorage(delivery)])
  const saved = await rows()
  expect(saved).toHaveLength(2)
  expect(saved[0].uuid).toBe(a.uuid)
  expect(saved[1]).toMatchObject({ type: 'queue-operation', operation: 'consumed', source_uuid: delivery })
})

test('timer EIO is handled once and the next explicit flush owns recovery', async () => {
  const failed = Promise.withResolvers<void>()
  const a = user('A')
  nextDrain(file => {
    file.appendFile = async () => {
      failed.resolve()
      throw eio()
    }
  })
  await recordTranscript([a])
  await failed.promise
  await Bun.sleep(150)
  expect(await rows()).toEqual([])
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test.each(['flush', 'submission'])('observing disabled retention via %s discards a failed batch and stale parent hints', async action => {
  const a = user('private A')
  const b = user('private B')
  const c = user('allowed C')
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  retention(0)
  if (action === 'flush') await flushSessionStorage()
  else await recordTranscript([a, b])
  retention(365)
  await recordTranscript([a, c], {}, a.uuid)
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[c.uuid, null]])
  expect(await fs.readFile(path, 'utf8')).not.toContain('private')
})

test('a retry remains in its original session when a second session records a turn', async () => {
  const first = getSessionId()
  const a = user('first')
  const b = user('second')
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  switchSession(asSessionId(randomUUID()))
  await resetSessionFilePointer()
  await recordTranscript([b])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.sessionId])).toEqual([[a.uuid, first]])
  expect((await rows(getTranscriptPath())).map(row => [row.uuid, row.sessionId])).toEqual([[b.uuid, getSessionId()]])
})

test('a session handoff preserves a failed reservation until its retry then releases the old cache', async () => {
  const original = getSessionId()
  const first = user('original')
  const reply = createAssistantMessage({ content: 'completed after handoff' })
  const next = user('after resume')
  await recordTranscript([first])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  switchSession(asSessionId(randomUUID()))
  await resetSessionFilePointer()
  expect(await doesMessageExistInSession(original as UUID, first.uuid)).toBe(true)
  expect(await rows()).toEqual([])
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([first.uuid])

  await fs.appendFile(path, JSON.stringify({
    ...reply, sessionId: original, parentUuid: first.uuid, isSidechain: false,
  }) + '\n')
  switchSession(original)
  await resetSessionFilePointer()
  await recordTranscript([first, reply, next])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([
    [first.uuid, null], [reply.uuid, first.uuid], [next.uuid, reply.uuid],
  ])
})

test('project cache delete accepts the original project path across config roots', () => {
  const project = join(root, 'demo-a')
  const second = join(root, 'demo_a')
  const first = getProjectDir(project)
  getProjectDir(second)
  expect(getProjectDir.cache.delete(project)).toBe(true)
  expect(getProjectDir.cache.has(second)).toBe(true)
  expect(getProjectDir(project)).toBe(first)

  const other = join(root, 'other')
  process.env.CLAUDE_CONFIG_DIR = other
  expect(getProjectDir(project)).toStartWith(join(other, 'projects'))
  expect(getProjectDir.cache.has(second)).toBe(false)
  expect(getProjectDir.cache.delete?.(project)).toBe(true)
  getProjectDir(project)
  process.env.CLAUDE_CONFIG_DIR = root
  expect(getProjectDir(project)).toBe(first)
})

test.each(['idle', 'queued'])('explicit cache clear refreshes root B (%s) while root A has EIO', async mode => {
  const sessionId = getSessionId() as UUID
  const a = user('root A')
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })

  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  const other = getTranscriptPath()
  const b = user('root B')
  const peer = user('external reply')
  const next = user('follow-up')
  await recordTranscript([b])
  await flushSessionStorage()
  expect(await doesMessageExistInSession(sessionId, b.uuid)).toBe(true)
  await fs.appendFile(other, JSON.stringify({
    ...peer, parentUuid: b.uuid, isSidechain: false, sessionId, version: '0.7.7',
  }) + '\r\n')
  if (mode === 'queued') {
    await recordQueueOperation({
      type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(),
      sessionId: getSessionId(), content: 'queued in B',
    })
  }
  clearSessionMessagesCache()
  if (mode === 'queued') await flushSessionStorage()
  expect(await doesMessageExistInSession(sessionId, peer.uuid)).toBe(true)
  await recordTranscript([b, peer, next])
  await flushSessionStorage()
  const saved = await rows(other)
  if (mode === 'queued') expect(saved.filter(row => row.content === 'queued in B')).toHaveLength(1)
  expect(saved.filter(row => row.uuid).map(row => [row.uuid, row.parentUuid])).toEqual([
    [b.uuid, null], [peer.uuid, b.uuid], [next.uuid, peer.uuid],
  ])
  expect(await rows()).toEqual([])

  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  expect(await doesMessageExistInSession(sessionId, a.uuid)).toBe(true)
  await recordTranscript([a, next])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[a.uuid, null], [next.uuid, a.uuid]])
})

test('the same session ID in a second root releases the old history for another writer', async () => {
  const sessionId = getSessionId()
  const first = user('first')
  const peer = createAssistantMessage({ content: 'reply while away' })
  const next = user('follow-up')
  await recordTranscript([first])
  await flushSessionStorage()
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  await recordTranscript([user('independent history')])
  await flushSessionStorage()
  const second = getTranscriptPath()
  await fs.appendFile(path, JSON.stringify({
    ...peer, sessionId, parentUuid: first.uuid, isSidechain: false, version: '0.7.7',
  }) + '\r\n')

  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  await recordTranscript([first, peer, next])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([
    [first.uuid, null], [peer.uuid, first.uuid], [next.uuid, peer.uuid],
  ])
  expect((await rows(second)).map(row => row.message.content)).toEqual(['independent history'])
})

test('a different config root cannot drain or discard the first root’s failed queue', async () => {
  const a = user('root A')
  const other = join(root, 'other')
  await fs.mkdir(other)
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  process.env.CLAUDE_CONFIG_DIR = other
  retention(0)
  await flushSessionStorage()
  expect(await rows()).toEqual([])
  retention(365)
  await flushSessionStorage()
  expect(await rows()).toEqual([])
  expect(await fs.readdir(other)).toEqual([])
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test.each(['reset', 'no reset'])('switching roots isolates retries with the same session and UUID (%s)', async mode => {
  const a = user('root A')
  const b = { ...user('root B'), uuid: a.uuid }
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const other = join(root, 'other')
  process.env.CLAUDE_CONFIG_DIR = other
  retention(365)
  if (mode === 'reset') await resetSessionFilePointer()
  clearSessionMessagesCache()
  await recordTranscript([b])
  await flushSessionStorage()
  const second = getTranscriptPath()
  expect(second.startsWith(join(other, 'projects'))).toBe(true)
  expect((await rows(second)).map(row => row.message.content)).toEqual(['root B'])
  expect(await rows()).toEqual([])
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  if (mode === 'reset') await resetSessionFilePointer()
  const c = user('later A')
  await recordTranscript([a, c])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.message.content, row.parentUuid])).toEqual([['root A', null], ['later A', a.uuid]])
})

test('a read failure during confirmation never resubmits an accepted chunk', async () => {
  const a = user('A')
  await recordTranscript([a])
  failDrain('after append')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  nextDrain(file => { file.read = async () => { throw eio() } })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test.each(['deleted', 'replaced'])('a %s failed target cannot confirm or replay a delivery in its successor', async change => {
  const a = user('first')
  const b = user('fresh')
  const delivery = randomUUID()
  await recordTranscript([a])
  failDrain('after append')
  await expect(flushSessionStorage(delivery)).rejects.toMatchObject({ code: 'EIO' })
  await fs.rename(path, path + '.old')
  if (change === 'replaced') await fs.writeFile(path, '')
  await expect(flushSessionStorage(delivery)).rejects.toThrow()
  await recordTranscript([a, b], {}, a.uuid)
  await flushSessionStorage()
  await expect(flushSessionStorage(delivery)).rejects.toThrow()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[b.uuid, null]])
  expect((await rows(path + '.old')).map(row => row.uuid ?? row.source_uuid)).toEqual([a.uuid, delivery])
})

test('a pending consumption belongs to the submitting session', async () => {
  const first = getSessionId()
  const delivery = randomUUID()
  await recordTranscript([user('A')])
  failDrain('after append')
  await expect(flushSessionStorage(delivery)).rejects.toMatchObject({ code: 'EIO' })
  switchSession(asSessionId(randomUUID()))
  await resetSessionFilePointer()
  const b = user('B')
  await recordTranscript([b])
  await expect(flushSessionStorage(delivery)).rejects.toThrow()
  await flushSessionStorage()
  expect((await rows(getTranscriptPath())).map(row => row.uuid)).toEqual([b.uuid])
  switchSession(first)
  await resetSessionFilePointer()
  await flushSessionStorage(delivery)
  expect((await rows()).filter(row => row.source_uuid === delivery)).toHaveLength(1)
})

test('retrying a receipt after a generic flush requires the original bytes even on the same inode', async () => {
  const delivery = randomUUID()
  await recordTranscript([user('A')])
  failDrain('after append')
  await expect(flushSessionStorage(delivery)).rejects.toMatchObject({ code: 'EIO' })
  await flushSessionStorage()
  const original = await fs.readFile(path, 'utf8')
  const changed = original.replace(delivery, randomUUID())
  await fs.writeFile(path, changed)
  await expect(flushSessionStorage(delivery)).rejects.toThrow()
  expect(await fs.readFile(path, 'utf8')).toBe(changed)
  await fs.writeFile(path, original)
  await flushSessionStorage(delivery)
  expect(await fs.readFile(path, 'utf8')).toBe(original)
})

test('a disabled flush joining an in-flight failure clears the batch before re-enabling', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const a = user('private')
  await recordTranscript([a])
  nextDrain(file => {
    file.appendFile = async () => {
      entered.resolve()
      await release.promise
      throw eio()
    }
  })
  const first = flushSessionStorage()
  await entered.promise
  retention(0)
  const joined = flushSessionStorage()
  retention(365)
  release.resolve()
  const results = await Promise.allSettled([first, joined])
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
  const b = user('fresh')
  await recordTranscript([a, b])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[b.uuid, null]])
})

test('a truncated accepted write blocks its retry without blocking a different session', async () => {
  const a = user('original')
  await recordTranscript([a])
  failDrain('close')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const original = await fs.readFile(path)
  await fs.truncate(path)
  switchSession(asSessionId(randomUUID()))
  await resetSessionFilePointer()
  const b = user('other')
  await recordTranscript([b])
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await rows()).toEqual([])
  expect((await rows(getTranscriptPath())).map(row => row.uuid)).toEqual([b.uuid])
  await fs.writeFile(path, original)
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test('disabling recording drops the failed body but cannot turn a torn line into a valid append position', async () => {
  const a = user('private')
  await recordTranscript([a])
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      await append(String(data).slice(0, 10))
      throw eio()
    }
  })
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const damaged = await fs.readFile(path)
  retention(0)
  await flushSessionStorage()
  retention(365)
  const b = user('fresh')
  await recordTranscript([a, b])
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await fs.readFile(path)).toEqual(damaged)
  await fs.writeFile(path, '')
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.parentUuid])).toEqual([[b.uuid, null]])
})

test('an in-flight lookup cannot queue an old message under a new root', async () => {
  const a = user('root A')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  spyOn(git, 'getBranch').mockImplementationOnce(() => {
    entered.resolve()
    return release.promise
  })
  const pending = recordTranscript([a])
  await entered.promise
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  release.resolve('fixture')
  await expect(pending).rejects.toThrow()
  await flushSessionStorage()
  expect(await rows()).toEqual([])
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  await recordTranscript([a])
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test('a synchronous flush during open joins the same drain', async () => {
  const a = user('A')
  await recordTranscript([a])
  let calls = 0
  let nested: Promise<void> | undefined
  const open = fs.open
  spyOn(fs, 'open').mockImplementation((...args: Parameters<typeof fs.open>) => {
    if (args[0] === path && ++calls === 1) nested = flushSessionStorage()
    return open(...args)
  })
  await flushSessionStorage()
  await nested
  expect(calls).toBe(1)
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

test('an intact attempted row cannot be confirmed if the preceding legacy line lost its delimiter', async () => {
  const old = user('old')
  const a = user('A')
  await recordTranscript([old])
  await flushSessionStorage()
  const prefix = await fs.readFile(path)
  await recordTranscript([old, a])
  failDrain('after append')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const contents = await fs.readFile(path)
  contents[prefix.length - 1] = 32
  await fs.writeFile(path, contents)
  await expect(flushSessionStorage()).rejects.toThrow()
  expect(await fs.readFile(path)).toEqual(contents)
})

test('another root cannot join a queued file through an inherited resume directory', async () => {
  switchSession(getSessionId(), join(root, 'resumed'))
  path = getTranscriptPath()
  const a = user('A')
  await recordTranscript([a])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  await expect(recordTranscript([user('B')])).rejects.toThrow()
  await flushSessionStorage()
  expect(await rows()).toEqual([])
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
})

function pauseBranchLookup() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  spyOn(git, 'getBranch').mockImplementationOnce(() => {
    entered.resolve()
    return release.promise
  })
  return { entered: entered.promise, release: () => release.resolve('fixture') }
}

function failAfterFirstRow() {
  nextDrain(file => {
    const append = file.appendFile.bind(file)
    file.appendFile = async data => {
      const bytes = Buffer.from(String(data))
      await append(bytes.subarray(0, bytes.indexOf(10) + 1))
      throw eio()
    }
  })
}

test.each(['disk', 'cache cycle'])('a failed write revoked by %s excludes its original prompt and Trace after reopening', async source => {
  const owner = getSessionId()
  const prompt = randomUUID()
  const nextPrompt = randomUUID()
  setPromptId(prompt)
  const question = user('private question')
  const reply = createAssistantMessage({ content: 'private reply' })
  await recordTranscript([question])
  failDrain('before append')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  setPromptId(nextPrompt)
  switchSession(asSessionId(randomUUID()))
  await resetSessionFilePointer()
  if (source === 'disk') {
    const settings = join(root, 'settings.json')
    await fs.writeFile(settings, '{"cleanupPeriodDays":0}')
    await flushSessionStorage()
    await fs.writeFile(settings, '{"cleanupPeriodDays":365}')
  } else {
    retention(0)
    retention(365)
    await flushSessionStorage()
  }
  expect(shouldCaptureApiTrace()).toBe(true)
  switchSession(owner)
  await resetSessionFilePointer()
  expect(shouldCaptureApiTrace()).toBe(false)
  setPromptId(prompt)
  expect(await recordTranscript([question, reply])).toBeNull()
  setPromptId(nextPrompt)
  const fresh = user('fresh')
  await recordTranscript([question, reply, fresh], {}, question.uuid)
  await flushSessionStorage()
  expect(await rows()).toMatchObject([{ uuid: fresh.uuid, parentUuid: null, promptId: nextPrompt, traceExcluded: true }])
  expect(await fs.readFile(path, 'utf8')).not.toContain('private')
})

test.each(['lookup', 'branch'])('revocation during %s uses the submitting prompt even after a prompt switch', async boundary => {
  const prompt = randomUUID()
  setPromptId(prompt)
  const question = user('private question')
  const lookup = boundary === 'branch' ? pauseBranchLookup() : undefined
  const writing = recordTranscript([question])
  if (lookup) await lookup.entered
  const nextPrompt = randomUUID()
  setPromptId(nextPrompt)
  retention(0)
  if (boundary === 'branch') retention(365)
  lookup?.release()
  expect(await writing).toBeNull()
  retention(365)
  expect(shouldCaptureApiTrace()).toBe(false)
  setPromptId(prompt)
  const reply = createAssistantMessage({ content: 'private reply' })
  expect(await recordTranscript([reply], {}, question.uuid)).toBeNull()
  setPromptId(nextPrompt)
  const fresh = user('fresh')
  await recordTranscript([question, reply, fresh])
  await flushSessionStorage()
  expect((await rows()).map(row => [row.uuid, row.promptId, row.parentUuid])).toEqual([[fresh.uuid, nextPrompt, null]])
})

test('the same prompt and session are independent across roots after a disabled turn', async () => {
  const prompt = randomUUID()
  setPromptId(prompt)
  retention(0)
  const denied = user('private')
  expect(await recordTranscript([denied])).toBeNull()
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  const allowed = { ...user('allowed'), uuid: denied.uuid }
  expect(await recordTranscript([allowed])).toBe(allowed.uuid)
  await flushSessionStorage()
  expect(shouldCaptureApiTrace()).toBe(true)
  expect((await rows(getTranscriptPath())).map(row => [row.message.content, row.promptId, row.traceExcluded]))
    .toEqual([['allowed', prompt, undefined]])
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  expect(await recordTranscript([createAssistantMessage({ content: 'late private reply' })])).toBeNull()
  expect(shouldCaptureApiTrace()).toBe(false)
})

test('a different root cannot revoke the original Trace guard during a suspended branch lookup', async () => {
  const lookup = pauseBranchLookup()
  const a = user('A')
  const pending = recordTranscript([a])
  await lookup.entered
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(0)
  lookup.release()
  await expect(pending).rejects.toThrow()
  process.env.CLAUDE_CONFIG_DIR = root
  retention(365)
  expect(shouldCaptureApiTrace()).toBe(true)
  await recordTranscript([a])
  await flushSessionStorage()
  expect((await rows())[0].traceExcluded).toBeUndefined()
})

test.each(['all', 'clean prefix'])('a fork selecting %s after partial EIO keeps the original Trace provenance', async selection => {
  const old = user('legacy')
  const prefix = JSON.stringify({ ...old, sessionId: getSessionId(), parentUuid: null, future: 42 }) + '\r\n'
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, prefix)
  const prompt = randomUUID()
  setPromptId(prompt)
  await updateTraceCaptureSettings({ enabled: false })
  const question = user('kept locally')
  const reply = createAssistantMessage({ content: 'private reply' })
  await recordTranscript([old, question, reply])
  failAfterFirstRow()
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  await updateTraceCaptureSettings({ enabled: true })
  setPromptId(randomUUID())
  await flushSessionStorage()
  const saved = await rows()
  expect(saved.map(row => [row.uuid, row.parentUuid, row.traceExcluded])).toEqual([
    [old.uuid, null, undefined], [question.uuid, old.uuid, true], [reply.uuid, question.uuid, true],
  ])
  expect(saved[1].promptId).toBe(prompt)
  expect((await fs.readFile(path, 'utf8')).startsWith(prefix)).toBe(true)
  const { messages } = await loadMessagesFromJsonlPath(path)
  clearTraceCaptureStateForTests()
  resetProjectForTesting()
  clearSessionMessagesCache()
  switchSession(asSessionId(randomUUID()))
  const selected = selection === 'all' ? messages : messages.slice(0, 1)
  await recordTranscript([...selected, user('next')])
  await flushSessionStorage()
  expect(shouldCaptureApiTrace()).toBe(selection === 'clean prefix')
  const fork = await rows(getTranscriptPath())
  expect(fork[0].traceExcluded).toBeUndefined()
  expect(fork.map(row => row.traceExcluded)).toEqual(selection === 'all'
    ? [undefined, true, true, true] : [undefined, undefined])
})

test('growing an enabled batch keeps a single settings probe per additional row and no settings rereads', async () => {
  const file = join(root, 'settings.json')
  await fs.writeFile(file, '{"cleanupPeriodDays":365}')
  await recordTranscript([user('warm')])
  await flushSessionStorage()
  const stats = spyOn(syncFs, 'statSync')
  const reads = spyOn(syncFs, 'readFileSync')
  async function countProbes(count: number) {
    stats.mockClear()
    await recordTranscript(Array.from({ length: count }, (_, i) => user(String(i))))
    const probes = stats.mock.calls.filter(([name]) => name === file).length
    await flushSessionStorage()
    return probes
  }
  const small = await countProbes(2)
  const larger = await countProbes(12)
  expect(small).toBeGreaterThan(0)
  expect(larger - small).toBeLessThanOrEqual(10)
  expect(reads.mock.calls.some(([name]) => name === file)).toBe(false)
})

test('a new prompt queued before retry cannot inherit a failed parent across a retention cycle', async () => {
  const first = user('first')
  await recordTranscript([first])
  await flushSessionStorage()
  const privatePrompt = randomUUID()
  setPromptId(privatePrompt)
  const stale = user('discarded')
  await recordTranscript([first, stale])
  failDrain('open')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  retention(0)
  retention(365)
  const next = user('fresh')
  setPromptId(randomUUID())
  await recordTranscript([first, stale, next], {}, stale.uuid)
  await flushSessionStorage()
  const saved = await rows()
  expect(saved.map(row => [row.uuid, row.parentUuid])).toEqual([[first.uuid, null], [next.uuid, first.uuid]])
  expect(saved[1].traceExcluded).toBe(true)
  setPromptId(privatePrompt)
  expect(await recordTranscript([createAssistantMessage({ content: 'late' })])).toBeNull()
  reAppendSessionMetadata()
  expect((await rows()).at(-1)).toMatchObject({ type: 'last-prompt', lastPrompt: 'fresh' })
})

test('materializing buffered queue entries keeps only the reopened generation through EIO', async () => {
  const enqueue = (content: string) => recordQueueOperation({
    type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(),
    sessionId: getSessionId(), content,
  })
  await enqueue('private buffered draft')
  retention(0)
  retention(365)
  await enqueue('fresh draft')
  const first = user('first recorded turn')
  await recordTranscript([first])
  failDrain('before append')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  await flushSessionStorage()
  expect((await rows()).map(row => row.content ?? row.uuid)).toEqual(['fresh draft', first.uuid])
})

test('a Trace-only cycle during branch lookup keeps local history and the original prompt through EIO', async () => {
  await updateTraceCaptureSettings({ enabled: true })
  const prompt = randomUUID()
  setPromptId(prompt)
  const lookup = pauseBranchLookup()
  const question = user('local history')
  const writing = recordTranscript([question])
  await lookup.entered
  try {
    setPromptId(randomUUID())
    await updateTraceCaptureSettings({ enabled: false })
    await updateTraceCaptureSettings({ enabled: true })
  } finally {
    lookup.release()
  }
  expect(await writing).toBe(question.uuid)
  failDrain('after append')
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const original = await fs.readFile(path)
  await flushSessionStorage()
  expect(await fs.readFile(path)).toEqual(original)
  expect(await rows()).toMatchObject([{ uuid: question.uuid, promptId: prompt, traceExcluded: true }])
  expect(shouldCaptureApiTrace()).toBe(false)
})

test('a retention cycle while materializing the transcript revokes buffered operations as well as the turn', async () => {
  await recordQueueOperation({
    type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(),
    sessionId: getSessionId(), content: 'private draft',
  })
  const open = fs.open
  const hook = spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args)
    if (args[0] === path && typeof args[1] === 'number' && (args[1] & constants.O_CREAT)) {
      hook.mockRestore()
      retention(0)
      retention(365)
    }
    return file
  })
  setPromptId(randomUUID())
  const question = user('private question')
  expect(await recordTranscript([question])).toBeNull()
  setPromptId(randomUUID())
  const fresh = user('fresh')
  await recordTranscript([question, fresh])
  await flushSessionStorage()
  expect((await rows()).map(row => row.content ?? row.uuid)).toEqual([fresh.uuid])
})

test('reopening during EIO confirmation leaves the accepted prefix intact without replaying its revoked suffix', async () => {
  setPromptId(randomUUID())
  const a = user('accepted')
  const b = createAssistantMessage({ content: 'private reply' })
  await recordTranscript([a, b])
  failAfterFirstRow()
  await expect(flushSessionStorage()).rejects.toMatchObject({ code: 'EIO' })
  const before = await fs.readFile(path)
  nextDrain(() => {
    retention(0)
    retention(365)
  })
  await flushSessionStorage()
  expect(await fs.readFile(path)).toEqual(before)
  expect(shouldCaptureApiTrace()).toBe(false)
  expect(await recordTranscript([b])).toBeNull()
  setPromptId(randomUUID())
  const fresh = user('fresh')
  await recordTranscript([a, b, fresh])
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid, fresh.uuid])
})

test('an old lookup cannot borrow a materialized file from an intervening root with the same session', async () => {
  const lookup = pauseBranchLookup()
  const a = user('original')
  const b = user('other root')
  const pending = recordTranscript([a])
  await lookup.entered
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  const other = getTranscriptPath()
  const drained = Promise.withResolvers<void>()
  let flush: Promise<void> | undefined
  try {
    await recordTranscript([b])
    nextDrain(file => {
      const close = file.close.bind(file)
      file.close = async () => {
        await close()
        setImmediate(() => drained.resolve())
      }
    }, false, other)
    flush = flushSessionStorage()
    await drained.promise
  } finally {
    process.env.CLAUDE_CONFIG_DIR = root
    retention(365)
    lookup.release()
  }
  await Promise.all([expect(pending).rejects.toThrow(/Transcript storage root changed/), flush])
  expect((await rows(other)).map(row => row.uuid)).toEqual([b.uuid])
  await recordTranscript([a])
  await flushSessionStorage()
  expect((await rows()).map(row => row.uuid)).toEqual([a.uuid])
  process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
  retention(365)
  await flushSessionStorage()
  expect((await rows(other)).map(row => row.uuid)).toEqual([b.uuid])
})
