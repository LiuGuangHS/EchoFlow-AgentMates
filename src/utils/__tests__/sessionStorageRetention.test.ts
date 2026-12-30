import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { getSessionId, getSessionProjectDir, switchSession } from '../../bootstrap/state.js'
import { asSessionId } from '../../types/ids.js'
import type { SystemMemorySavedMessage, UserMessage } from '../../types/message.js'
import { validateUuid } from '../uuid.js'
import {
  captureMemorySavedRecorder,
  clearSessionMessagesCache,
  doesMessageExistInSession,
  flushSessionStorage,
  getLastSessionLog,
  getProjectDir,
  getTranscriptPathForSession,
  loadMessageLogs,
  reAppendSessionMetadata,
  recordTranscript,
  recordSidechainTranscript,
  getAgentTranscriptPath,
  resetProjectForTesting,
  getCurrentSessionTitle,
  saveAiGeneratedTitle,
  saveTaskSummary,
  saveCustomTitle,
  saveTag,
  saveAgentName,
  saveAgentColor,
  saveWorktreeState,
  linkSessionToPR,
  adoptResumedSessionFile,
  recordContentReplacement,
  removeTranscriptMessage,
} from '../sessionStorage.js'
import { resetSettingsCache, setSessionSettingsCache } from '../settings/settingsCache.js'

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalTestPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
const retention = (days: number) => setSessionSettingsCache({ settings: { cleanupPeriodDays: days }, errors: [] })
let messageClock = 0
const user = (content: string): UserMessage => ({
  type: 'user' as const,
  uuid: randomUUID(),
  timestamp: new Date(1_700_000_000_000 + messageClock++).toISOString(),
  message: { role: 'user', content },
})

// Exercise the growing in-memory history used by QueryEngine without a model.
describe('session retention transitions', () => {
  let tmpDir: string
  let sessionId: UUID
  let previousSession: ReturnType<typeof getSessionId>
  let previousDir: string | null
  beforeEach(async () => {
    previousSession = getSessionId()
    previousDir = getSessionProjectDir()
    getProjectDir.cache.clear?.()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-retention-'))
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    resetProjectForTesting()
    clearSessionMessagesCache()
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId))
    retention(365)
  })
  afterEach(async () => {
    try {
      await flushSessionStorage()
    } finally {
      switchSession(previousSession, previousDir)
      getProjectDir.cache.clear?.()
      resetProjectForTesting()
      clearSessionMessagesCache()
      resetSettingsCache()
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
      if (originalTestPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      else process.env.TEST_ENABLE_SESSION_PERSISTENCE = originalTestPersistence
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  for (const initiallyEnabled of [false, true]) {
    it(`never backfills disabled user/assistant/tool history (${initiallyEnabled ? 'positive→0→positive' : '0→positive'})`, async () => {
      const history: any[] = []
      const transcriptPath = getTranscriptPathForSession(sessionId)
      if (initiallyEnabled) {
        history.push(user('previously saved and then removed'))
        await recordTranscript(history)
        await flushSessionStorage()
        await fs.unlink(transcriptPath)
      }
      retention(0)
      const privateUser = user('PRIVATE USER CANARY')
      const privateAssistant = {
        type: 'assistant', uuid: randomUUID(), timestamp: new Date(1_700_000_000_000 + messageClock++).toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-private', name: 'Read', input: { file_path: 'PRIVATE TOOL INPUT' } }] },
      }
      const privateResult = {
        ...user(''), sourceToolAssistantUUID: privateAssistant.uuid,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-private', content: 'PRIVATE TOOL RESULT' }] },
      }
      history.push(privateUser, privateAssistant, privateResult)
      const disabledParent = await recordTranscript(history)
      await flushSessionStorage()
      expect(await fs.access(transcriptPath).then(() => true, () => false)).toBe(false)
      retention(365)
      // An incremental caller can retain a stale parent hint; tool results may
      // also explicitly refer to a suppressed assistant across the transition.
      const fresh = { ...user('NEW PUBLIC MESSAGE'), sourceToolAssistantUUID: privateAssistant.uuid }
      history.push(fresh)
      await recordTranscript(history, undefined, disabledParent ?? undefined)
      await flushSessionStorage()
      reAppendSessionMetadata()
      const raw = await fs.readFile(transcriptPath, 'utf8')
      expect(raw).not.toContain('PRIVATE')
      expect(raw).not.toContain('previously saved and then removed')
      const entries = raw.trim().split('\n').map(line => JSON.parse(line))
      const messages = entries.filter(entry => entry.type === 'user' || entry.type === 'assistant')
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ uuid: fresh.uuid, parentUuid: null })
      const next = user('SECOND PUBLIC MESSAGE')
      history.push(next)
      await recordTranscript(history)
      await flushSessionStorage()
      const restored = await getLastSessionLog(sessionId)
      expect(restored?.messages.map(message => message.uuid)).toEqual([fresh.uuid, next.uuid])
    })
  }

  it('keeps an unflushed enabled prefix when a second incremental write arrives', async () => {
    const first = user('enabled first')
    const second = user('enabled second')
    const parent = await recordTranscript([first] as never[])
    await recordTranscript([first, second] as never[], undefined, parent ?? undefined)
    await flushSessionStorage()
    expect((await getLastSessionLog(sessionId))?.messages.map(message => message.uuid)).toEqual([first.uuid, second.uuid])
  })

  it('starts a valid new chain after cleanup even when no messages were sent while disabled', async () => {
    const old = user('OLD REMOVED HISTORY')
    await recordTranscript([old] as never[])
    await flushSessionStorage()
    retention(0)
    const transcriptPath = getTranscriptPathForSession(sessionId)
    await fs.unlink(transcriptPath)
    retention(365)
    const fresh = user('NEW AFTER IDLE CLEANUP')
    await recordTranscript([old, fresh] as never[])
    await flushSessionStorage()
    const raw = await fs.readFile(transcriptPath, 'utf8')
    expect(raw).not.toContain('OLD REMOVED HISTORY')
    expect(JSON.parse(raw.trim())).toMatchObject({ uuid: fresh.uuid, parentUuid: null })
    expect((await getLastSessionLog(sessionId))?.messages.map(message => message.uuid)).toEqual([fresh.uuid])
  })

  it('drops queued writes when retention is disabled before flush', async () => {
    const message = user('QUEUED PRIVATE PROMPT')
    await recordTranscript([message] as never[])
    const transcriptPath = getTranscriptPathForSession(sessionId)
    retention(0)
    await fs.rm(transcriptPath, { force: true })
    await flushSessionStorage()
    expect(await fs.access(transcriptPath).then(() => true, () => false)).toBe(false)
    retention(365)
    await recordTranscript([message, user('new after queued discard')] as never[])
    await flushSessionStorage()
    expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain('QUEUED PRIVATE PROMPT')
  })

  it.each(['deleted', 'replaced'])('refuses a delivery receipt when its transcript was %s', async change => {
    await recordTranscript([user('original turn')])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    await fs.rename(transcriptPath, transcriptPath + '.original')
    if (change === 'replaced') await fs.writeFile(transcriptPath, 'replacement\n')
    await expect(flushSessionStorage(randomUUID())).rejects.toThrow()
    if (change === 'replaced') expect(await fs.readFile(transcriptPath, 'utf8')).toBe('replacement\n')
    else await expect(fs.readFile(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps --continue on the last conversation when an older session saves memory while idle', async () => {
    const older = getTranscriptPathForSession(sessionId)
    expect(older.startsWith(path.join(tmpDir, 'projects') + path.sep)).toBe(true)
    const first = user('older conversation ' + 'a'.repeat(70 * 1024))
    await recordTranscript([first])
    await flushSessionStorage()
    const save = captureMemorySavedRecorder()
    if (!save) throw new Error('Expected an active transcript')
    const other = randomUUID()
    const newer = getTranscriptPathForSession(other)
    const second = { ...user('newer conversation'), sessionId: other, parentUuid: null }
    await fs.writeFile(newer, JSON.stringify(second) + '\n')
    const active = new Date(second.timestamp)
    await fs.utimes(newer, active, active)
    await save({
      type: 'system', subtype: 'memory_saved', uuid: randomUUID(), timestamp: new Date().toISOString(),
      writtenPaths: ['notes.md'], teamCount: 0,
    })
    await flushSessionStorage()
    reAppendSessionMetadata()
    expect((await fs.stat(older)).mtimeMs).toBeGreaterThan((await fs.stat(newer)).mtimeMs)
    expect((await loadMessageLogs()).map(log => log.sessionId)).toEqual([other, sessionId])
    await recordTranscript([first, user('back to the older conversation')])
    await flushSessionStorage()
    expect((await loadMessageLogs())[0]?.sessionId).toBe(sessionId)
  })

  it('binds delayed AutoDream receipts to the original transcript across turns and replacement', async () => {
    const path = getTranscriptPathForSession(sessionId)
    const first = user('first')
    await recordTranscript([first])
    const save = captureMemorySavedRecorder()
    if (!save) throw new Error('Expected an active transcript')
    const receipt: SystemMemorySavedMessage = {
      type: 'system', subtype: 'memory_saved', uuid: randomUUID(),
      timestamp: new Date().toISOString(), verb: 'Improved',
      writtenPaths: ['project-conventions.md'], teamCount: 1,
    }
    const next = user('second')
    await recordTranscript([first, next])
    await save(receipt)
    await save(receipt)
    await flushSessionStorage()
    const rows = (await fs.readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(rows.filter(row => row.uuid === receipt.uuid)).toHaveLength(1)
    expect(rows.find(row => row.uuid === receipt.uuid)?.teamCount).toBe(1)
    expect(rows.find(row => row.uuid === next.uuid)?.parentUuid).toBe(first.uuid)
    expect((await getLastSessionLog(sessionId))?.messages.map(row => row.uuid)).toEqual([first.uuid, next.uuid])

    // Keep the old inode alive while a subsequent turn reuses the same session ID and path.
    const stale = captureMemorySavedRecorder()
    if (!stale) throw new Error('Expected the original transcript')
    await fs.rename(path, path + '.old')
    const fresh = user('after cleanup')
    await recordTranscript([first, next, fresh])
    await stale({ ...receipt, uuid: randomUUID(), writtenPaths: ['stale.md'] })
    await flushSessionStorage()
    const replacement = await fs.readFile(path, 'utf8')
    expect(replacement).toContain(fresh.uuid)
    expect(replacement).not.toContain('stale.md')
    retention(0)
    expect(captureMemorySavedRecorder()).toBeUndefined()
  })

  it('keeps receipts out of the user chain and does not restore them after cleanup', async () => {
    const id = validateUuid(sessionId)
    if (!id) throw new Error('Invalid fixture session ID')
    const first = user('old input')
    const delivery = randomUUID()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    await recordTranscript([first])
    await flushSessionStorage(delivery)
    clearSessionMessagesCache()
    expect(await doesMessageExistInSession(id, delivery)).toBe(false)
    expect((await getLastSessionLog(id))?.messages.map(row => row.uuid)).toEqual([first.uuid])
    expect(await fs.readFile(transcriptPath, 'utf8')).toContain(delivery)
    retention(0)
    await fs.unlink(transcriptPath)
    const disabled = randomUUID()
    await flushSessionStorage(disabled)
    await expect(fs.readFile(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' })
    retention(365)
    const fresh = user('new input')
    await recordTranscript([first, fresh])
    await flushSessionStorage()
    const saved = await fs.readFile(transcriptPath, 'utf8')
    expect(saved).not.toContain(delivery)
    expect(saved).not.toContain(disabled)
    expect(JSON.parse(saved.trim())).toMatchObject({ uuid: fresh.uuid, parentUuid: null })
  })

  it('attributes discarded queued messages to their original session across a switch', async () => {
    const privateMessage = user('PRIVATE QUEUED SESSION A')
    await recordTranscript([privateMessage] as never[])
    switchSession(asSessionId(randomUUID()))
    retention(0)
    await flushSessionStorage()
    switchSession(asSessionId(sessionId))
    clearSessionMessagesCache()
    retention(365)
    const fresh = user('public session A')
    await recordTranscript([privateMessage, fresh] as never[])
    await flushSessionStorage()
    const raw = await fs.readFile(getTranscriptPathForSession(sessionId), 'utf8')
    expect(raw).not.toContain('PRIVATE')
    expect(JSON.parse(raw.trim())).toMatchObject({ uuid: fresh.uuid, parentUuid: null })
  })

  it('keeps excluded sidechain messages private after dedup cache invalidation', async () => {
    const privateMessage = user('PRIVATE SIDECHAIN')
    retention(0)
    await recordSidechainTranscript([privateMessage] as never[], 'retention-agent')
    clearSessionMessagesCache()
    retention(365)
    const fresh = user('public sidechain')
    await recordSidechainTranscript([privateMessage, fresh] as never[], 'retention-agent', privateMessage.uuid)
    await flushSessionStorage()
    const raw = await fs.readFile(getAgentTranscriptPath('retention-agent' as never), 'utf8')
    expect(raw).not.toContain('PRIVATE')
    expect(JSON.parse(raw.trim())).toMatchObject({ uuid: fresh.uuid, parentUuid: null })
  })

  async function updatePrivateMetadata() {
    saveAiGeneratedTitle(sessionId, 'PRIVATE AI TITLE')
    saveTaskSummary(sessionId, 'PRIVATE TASK SUMMARY')
    await saveCustomTitle(sessionId, 'PRIVATE CUSTOM TITLE')
    await saveTag(sessionId, 'PRIVATE TAG')
    await saveAgentName(sessionId, 'PRIVATE AGENT')
    await saveAgentColor(sessionId, 'PRIVATE COLOR')
    await linkSessionToPR(sessionId, 1, 'https://example.invalid/PRIVATE', 'PRIVATE REPO')
    saveWorktreeState(null)
  }

  it('removes an older failed message without losing later transcript content during a full rewrite', async () => {
    const failed = user('FAILED STREAM MESSAGE')
    const later = user('later retained content '.repeat(4000))
    await recordTranscript([failed, later] as never[])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    // Preserve an unparseable line as well: tombstoning only removes the
    // selected UUID, even when the target is outside the tail read window.
    await fs.appendFile(transcriptPath, 'incomplete trailing entry\n')
    await removeTranscriptMessage(failed.uuid)
    const saved = await fs.readFile(transcriptPath, 'utf8')
    expect(saved).not.toContain('FAILED STREAM MESSAGE')
    const lines = saved.trim().split('\n')
    expect(JSON.parse(lines[0]!)).toMatchObject({ uuid: later.uuid, message: later.message })
    expect(lines[1]).toBe('incomplete trailing entry')
    expect(lines).toHaveLength(2)
  })

  for (const replaceFile of [false, true]) {
    it(`binds resumed content replacement to its existing file (replaced=${replaceFile})`, async () => {
      const transcriptPath = getTranscriptPathForSession(sessionId)
      await fs.mkdir(path.dirname(transcriptPath), { recursive: true })
      await fs.writeFile(transcriptPath, '')
      adoptResumedSessionFile()
      const originalSetTimeout = globalThis.setTimeout
      globalThis.setTimeout = ((callback: any, delay?: number, ...args: any[]) =>
        originalSetTimeout(callback, delay === 100 ? 60_000 : delay, ...args)) as typeof setTimeout
      try {
        await recordContentReplacement([{ kind: 'tool-result', toolUseId: 'tool-private', replacement: 'PRIVATE REPLACEMENT' }])
        if (replaceFile) {
          await fs.rename(transcriptPath, transcriptPath + '.removed')
          await fs.writeFile(transcriptPath, '')
        }
        await flushSessionStorage()
        const saved = await fs.readFile(transcriptPath, 'utf8')
        if (replaceFile) expect(saved).toBe('')
        else expect(JSON.parse(saved)).toMatchObject({ type: 'content-replacement', replacements: [{ replacement: 'PRIVATE REPLACEMENT' }] })
      } finally {
        globalThis.setTimeout = originalSetTimeout
      }
    })
  }

  it('synchronous metadata helpers do not modify saved content while retention is zero', async () => {
    await recordTranscript([user('public before private metadata')] as never[])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    const before = await fs.readFile(transcriptPath, 'utf8')
    retention(0)
    await updatePrivateMetadata()
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(before)
    expect(getCurrentSessionTitle(asSessionId(sessionId))).toBe('PRIVATE CUSTOM TITLE')
  })

  it('synchronous metadata helpers do not recreate a removed transcript with enabled cached settings', async () => {
    await recordTranscript([user('public removed transcript')] as never[])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    await fs.unlink(transcriptPath)
    await updatePrivateMetadata()
    await expect(fs.readFile(transcriptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not reappend private metadata caches when new public records materialize after deletion', async () => {
    const old = user('old removed history')
    await recordTranscript([old] as never[])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    retention(0)
    await updatePrivateMetadata()
    await fs.unlink(transcriptPath)
    retention(365)
    await recordTranscript([old, user('new public history')] as never[])
    await flushSessionStorage()
    reAppendSessionMetadata()
    const saved = await fs.readFile(transcriptPath, 'utf8')
    expect(saved).toContain('new public history')
    expect(saved).not.toContain('PRIVATE')
    await saveCustomTitle(sessionId, 'new public title')
    await saveTag(sessionId, 'new public tag')
    reAppendSessionMetadata()
    const updated = await fs.readFile(transcriptPath, 'utf8')
    expect(updated).not.toContain('PRIVATE')
    expect(updated.match(/new public title/g)).toHaveLength(2)
    expect(updated.match(/new public tag/g)).toHaveLength(2)
  })

  it('does not rebuild a removed session through cached last-prompt metadata while disabled', async () => {
    await recordTranscript([user('old prompt')] as never[])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)
    retention(0)
    await fs.unlink(transcriptPath)
    await recordTranscript([user('PRIVATE LAST PROMPT')] as never[])
    reAppendSessionMetadata()
    await flushSessionStorage()
    expect(await fs.access(transcriptPath).then(() => true, () => false)).toBe(false)
  })
})
