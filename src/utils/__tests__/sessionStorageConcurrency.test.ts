import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement, useEffect } from 'react'
import {
  getPromptId,
  getSessionId,
  getSessionProjectDir,
  setPromptId,
  switchSession,
} from '../../bootstrap/state.js'
import { useLogMessages } from '../../hooks/useLogMessages.js'
import { renderSync } from '../../ink/root.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { asAgentId, asSessionId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import * as git from '../git.js'
import {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createMemorySavedMessage,
  createProgressMessage,
  createUserMessage,
} from '../messages.js'
import {
  adoptResumedSessionFile,
  clearSessionMessagesCache,
  doesMessageExistInSession,
  enqueueSessionEntryAfterPendingForTesting,
  flushSessionStorage,
  getAgentTranscriptPath,
  getLastSessionLog,
  getProjectDir,
  getSessionFilesLite,
  getTranscriptPathForSession,
  loadFullLog,
  loadTranscriptFile,
  recordSidechainTranscript,
  recordTranscript,
  resetProjectForTesting,
  resetSessionFilePointer,
  restoreSessionMetadata,
  setSessionFileForTesting,
} from '../sessionStorage.js'
import { resetSettingsCache, setSessionSettingsCache } from '../settings/settingsCache.js'

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalTestPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE

async function transcriptUuids(filePath: string): Promise<string[]> {
  return (await readFile(filePath, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { uuid?: string })
    .flatMap(entry => entry.uuid ? [entry.uuid] : [])
}

function pauseNextBranchLookup() {
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<string>()
  const branch = spyOn(git, 'getBranch')
    .mockResolvedValue('fixture')
    .mockImplementationOnce(() => {
      started.resolve()
      return result.promise
    })
  return {
    started: started.promise,
    release() {
      result.resolve('fixture')
      branch.mockRestore()
    },
  }
}

// Keep the REPL hook mounted across renders. Wait only for the effect to
// submit its slice, so the next render can race the actual storage work.
async function withLogMessages(run: (show: (messages: Message[]) => Promise<void>) => Promise<void>) {
  function Probe({ messages, submitted }: { messages: Message[]; submitted: () => void }) {
    useLogMessages(messages)
    useEffect(() => { submitted() }, [submitted])
    return null
  }
  const store = createStore(getDefaultAppState())
  const input = new PassThrough()
  const output = new PassThrough()
  const app = renderSync(null, {
    stdin: input,
    stdout: output,
    stderr: output,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  try {
    await run(messages => {
      const submitted = Promise.withResolvers<void>()
      app.rerender(createElement(AppStoreContext.Provider, { value: store },
        createElement(Probe, { messages, submitted: submitted.resolve }),
      ))
      return submitted.promise
    })
  } finally {
    app.unmount()
    app.cleanup()
    input.destroy()
    output.destroy()
  }
}

describe('concurrent transcript recording', () => {
  let directory: string
  let sessionId: UUID
  let previousSession: ReturnType<typeof getSessionId>
  let previousDir: string | null
  let previousPrompt: string | null

  beforeEach(async () => {
    previousSession = getSessionId()
    previousDir = getSessionProjectDir()
    previousPrompt = getPromptId()
    getProjectDir.cache.clear?.()
    directory = await mkdtemp(join(tmpdir(), 'session-storage-concurrency-'))
    process.env.CLAUDE_CONFIG_DIR = directory
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    setSessionSettingsCache({ settings: { cleanupPeriodDays: 365 }, errors: [] })
    resetProjectForTesting()
    clearSessionMessagesCache()
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId))
  })

  afterEach(async () => {
    try {
      await flushSessionStorage()
    } finally {
      switchSession(previousSession, previousDir)
      setPromptId(previousPrompt)
      getProjectDir.cache.clear?.()
      resetProjectForTesting()
      clearSessionMessagesCache()
      resetSettingsCache()
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
      if (originalTestPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      else process.env.TEST_ENABLE_SESSION_PERSISTENCE = originalTestPersistence
      await rm(directory, { recursive: true, force: true })
    }
  })

  for (const immediate of [false, true]) {
    it(`restores the first question after ${immediate ? 'an immediate' : 'a delayed'} incremental reply and follow-up`, async () => {
      const prompt = createUserMessage({ content: 'First question' })
      const reply = createAssistantMessage({ content: 'First answer' })
      // Resume selects the latest timestamp, even when all three writes start
      // in the same tick. Give the intended leaf a distinct timestamp.
      const followUp = createUserMessage({
        content: 'Follow-up question', timestamp: new Date(Date.now() + 1).toISOString(),
      })
      const progress = createProgressMessage({
        toolUseID: 'hook', parentToolUseID: 'prompt',
        data: { type: 'hook_progress', hookEvent: 'UserPromptSubmit', hookName: 'fixture', command: 'fixture' },
      })
      const first = recordTranscript([prompt, progress], {}, undefined, [prompt, progress])
      if (!immediate) {
        await first
        await flushSessionStorage()
      }
      const second = recordTranscript([reply], {}, prompt.uuid, [prompt, progress, reply])
      if (!immediate) await second
      const third = recordTranscript([followUp], {}, reply.uuid, [prompt, progress, reply, followUp])
      // /exit can start flushing before any of the writes have returned.
      await flushSessionStorage()
      await Promise.all([first, second, third])

      const expected = [prompt.uuid, reply.uuid, followUp.uuid]
      expect((await getLastSessionLog(sessionId))?.messages.map(message => message.uuid))
        .toEqual(expected)
      expect(await transcriptUuids(getTranscriptPathForSession(sessionId))).toEqual(expected)
    })
  }

  it('retries overlapping REPL slices after a failed parent enqueue without orphaning its reply', async () => {
    const prompt = createUserMessage({ content: 'Retry question' })
    const reply = createAssistantMessage({ content: 'Retry answer' })
    const next = createUserMessage({ content: 'Continue' })
    const path = getTranscriptPathForSession(sessionId)
    await withLogMessages(async show => {
      const lookup = pauseNextBranchLookup()
      try {
        await show([prompt])
        await lookup.started
        await show([prompt, reply])
        // The file is ready, but neither UUID has been enqueued yet.
        setSessionFileForTesting(directory)
      } finally {
        lookup.release()
      }
      await flushSessionStorage()
      expect(await transcriptUuids(path)).toEqual([])
      setSessionFileForTesting(path)
      await show([prompt, reply, next])
      await flushSessionStorage()
    })
    expect(await transcriptUuids(path)).toEqual([prompt.uuid, reply.uuid, next.uuid])
    const { messages } = await loadTranscriptFile(path)
    expect(messages.get(reply.uuid)?.parentUuid).toBe(prompt.uuid)
    expect(messages.get(next.uuid)?.parentUuid).toBe(reply.uuid)
  })

  it('starts a fresh REPL cursor when another session inherits the same prefix', async () => {
    const prompt = createUserMessage({ content: 'Shared question' })
    const reply = createAssistantMessage({ content: 'New session answer' })
    const nextId = randomUUID()
    await withLogMessages(async show => {
      await show([prompt])
      await flushSessionStorage()
      switchSession(asSessionId(nextId))
      await resetSessionFilePointer()
      await show([prompt, reply])
      await flushSessionStorage()
    })
    const path = getTranscriptPathForSession(nextId)
    expect(await transcriptUuids(path)).toEqual([prompt.uuid, reply.uuid])
    expect((await loadTranscriptFile(path)).messages.get(reply.uuid)?.parentUuid).toBe(prompt.uuid)
    expect(await transcriptUuids(getTranscriptPathForSession(sessionId))).toEqual([prompt.uuid])
  })

  it.each(['picker', 'ID'])('resumes a completed turn written while the REPL was in a branch (%s)', async source => {
    const path = getTranscriptPathForSession(sessionId)
    const original = createUserMessage({ content: 'Original question' })
    const answer = createAssistantMessage({ content: 'Original answer' })
    const question = createUserMessage({ content: 'Another turn' })
    const reply = createAssistantMessage({ content: 'Completed before resume' })
    const now = Date.now()
    const next = createUserMessage({ content: 'Back in the original', timestamp: new Date(now + 3).toISOString() })
    const history = [original, answer, question, reply]
    await withLogMessages(async show => {
      await show([original, answer])
      await flushSessionStorage()
      switchSession(asSessionId(randomUUID()))
      await resetSessionFilePointer()
      await show([original, answer])
      await flushSessionStorage()

      const lite = (await getSessionFilesLite(dirname(path))).find(row => row.sessionId === sessionId)
      if (!lite) throw new Error('Missing original session')
      const preview = await loadFullLog(lite)
      expect(preview.messages.map(message => message.uuid)).toEqual([original.uuid, answer.uuid])

      // The original session has been released. Its next owner completes
      // both rows before the first REPL selects the session again.
      await appendFile(path, [question, reply].map((message, index) => JSON.stringify({
        ...message, sessionId, parentUuid: history[index + 1]!.uuid, isSidechain: false,
        timestamp: new Date(now + index + 1).toISOString(), version: '0.7.7',
      })).join('\r\n') + '\r\n')
      using reads = spyOn(await import('node:fs/promises'), 'readFile')
      const log = source === 'ID' ? await getLastSessionLog(sessionId) : await loadFullLog(lite)
      if (!log) throw new Error('Failed to reload original session')
      expect(log.messages.map(message => message.uuid)).toEqual(history.map(message => message.uuid))
      switchSession(asSessionId(sessionId), dirname(path))
      await resetSessionFilePointer()
      restoreSessionMetadata(log)
      adoptResumedSessionFile()
      await show(log.messages)
      await flushSessionStorage()
      await show([...log.messages, next])
      await flushSessionStorage()
      expect(reads.mock.calls.filter(([name]) => name === path)).toHaveLength(1)
    })
    expect(await transcriptUuids(path)).toEqual([...history, next].map(message => message.uuid))
    expect((await loadTranscriptFile(path)).messages.get(next.uuid)?.parentUuid).toBe(reply.uuid)
  })

  it('uses the compact summary and the rewound prefix as parents during rapid REPL renders', async () => {
    const prompt = createUserMessage({ content: 'Before compact' })
    const kept = createAssistantMessage({ content: 'Kept response' })
    const discarded = createUserMessage({ content: 'Removed by rewind' })
    const replacement = createUserMessage({ content: 'Replacement' })
    const boundary = createCompactBoundaryMessage('manual', 500)
    const summary = createUserMessage({ content: 'Summary', isCompactSummary: true })
    const next = createAssistantMessage({ content: 'After compact' })
    const path = getTranscriptPathForSession(sessionId)
    await withLogMessages(async show => {
      await show([prompt, kept, discarded])
      await flushSessionStorage()
      await show([prompt, kept])
      await show([prompt, kept, replacement])
      await flushSessionStorage()
      expect((await loadTranscriptFile(path)).messages.get(replacement.uuid)?.parentUuid).toBe(kept.uuid)

      const compacted = [boundary, summary, kept]
      const lookup = pauseNextBranchLookup()
      try {
        await show(compacted)
        await lookup.started
        await show([...compacted, next])
      } finally {
        lookup.release()
      }
      await flushSessionStorage()
      const { messages } = await loadTranscriptFile(path)
      expect(messages.get(boundary.uuid)?.parentUuid).toBeNull()
      expect(messages.get(summary.uuid)?.parentUuid).toBe(boundary.uuid)
      expect(messages.get(next.uuid)?.parentUuid).toBe(summary.uuid)
    })
  })

  it('finishes pending incremental writes in their original session after a switch', async () => {
    const prompt = createUserMessage({ content: 'Original question' })
    const reply = createAssistantMessage({ content: 'Original answer' })
    const next = createUserMessage({ content: 'New session' })
    const nextId = randomUUID()
    switchSession(asSessionId(sessionId), join(directory, 'resumed-project'))
    const path = getTranscriptPathForSession(sessionId)
    const promptId = randomUUID()
    setPromptId(promptId)
    const lookup = pauseNextBranchLookup()
    const first = recordTranscript([prompt], {}, undefined, [prompt])
    let second: Promise<unknown>
    try {
      await lookup.started
      second = recordTranscript([reply], {}, prompt.uuid, [prompt, reply])
      switchSession(asSessionId(nextId))
      await resetSessionFilePointer()
      setPromptId(randomUUID())
      await recordTranscript([next], {}, undefined, [next])
    } finally {
      lookup.release()
    }
    await Promise.all([first, second])
    await flushSessionStorage()
    expect(await transcriptUuids(getTranscriptPathForSession(nextId))).toEqual([next.uuid])
    expect(await transcriptUuids(path)).toEqual([prompt.uuid, reply.uuid])
    const { messages } = await loadTranscriptFile(path)
    expect(messages.get(prompt.uuid)).toMatchObject({ sessionId, promptId, parentUuid: null })
    expect(messages.get(reply.uuid)).toMatchObject({ sessionId, parentUuid: prompt.uuid })
  })

  it('marks only inherited memory receipts on the first --resume --fork-session write', async () => {
    const prompt = createUserMessage({ content: 'Parent question', timestamp: '2026-01-01T00:00:00Z' })
    const receipt = { ...createMemorySavedMessage(['parent.md']), timestamp: '2026-01-01T00:00:01Z' }
    const reply = { ...createAssistantMessage({ content: 'Parent answer' }), timestamp: '2026-01-01T00:00:02Z' }
    await recordTranscript([prompt, receipt, reply])
    await flushSessionStorage()

    const forkId = randomUUID()
    switchSession(asSessionId(forkId))
    await resetSessionFilePointer()
    const parent = await getLastSessionLog(sessionId)
    expect(parent?.messages[1]).toMatchObject({ uuid: receipt.uuid, sessionId })
    expect(parent?.messages[1]).not.toHaveProperty('forkedFrom')

    const next = createUserMessage({ content: 'Fork question' })
    const local = { ...createMemorySavedMessage(['child.md']), sessionId: forkId }
    await recordTranscript([...parent!.messages, next, local])
    await flushSessionStorage()

    const { messages } = await loadTranscriptFile(getTranscriptPathForSession(forkId))
    expect(messages.get(receipt.uuid)).toMatchObject({
      ...receipt, sessionId: forkId, parentUuid: prompt.uuid,
      forkedFrom: { sessionId, messageUuid: receipt.uuid },
    })
    expect(messages.get(reply.uuid)).toMatchObject({ sessionId: forkId, parentUuid: receipt.uuid })
    expect(messages.get(reply.uuid)).not.toHaveProperty('forkedFrom')
    expect(messages.get(next.uuid)?.parentUuid).toBe(reply.uuid)
    expect(messages.get(local.uuid)).toMatchObject({ ...local, parentUuid: next.uuid })
    expect(messages.get(local.uuid)).not.toHaveProperty('forkedFrom')
  })

  it('flushes the final assistant block even when shutdown begins before its UUID lookup finishes', async () => {
    const prompt = createUserMessage({ content: 'Last question' })
    const reply = createAssistantMessage({ content: 'Final answer' })
    await recordTranscript([prompt])
    await flushSessionStorage()
    clearSessionMessagesCache()
    const write = recordTranscript([prompt, reply])
    try {
      await flushSessionStorage()
      expect(await transcriptUuids(getTranscriptPathForSession(sessionId)))
        .toEqual([prompt.uuid, reply.uuid])
    } finally {
      await write
    }
  })

  it('records each streamed block once when growing transcript writes overlap', async () => {
    const history: Message[] = [
      createUserMessage({ content: 'Read each file in sequence' }),
      createAssistantMessage({ content: 'First page read; continuing' }),
    ]
    await recordTranscript(history)
    await flushSessionStorage()

    for (let round = 0; round < 2; round++) {
      // QueryEngine fire-and-forgets each completed assistant block. The text
      // write and the following tool-block write can reach the UUID check
      // together after their asynchronous branch lookup finishes.
      const text = createAssistantMessage({ content: 'Page read; continuing' })
      const tool = createAssistantMessage({ content: [{
        type: 'tool_use', id: `read-${round}`, name: 'Read', input: { file_path: `page-${round}.txt` },
      }] })
      const waiters: Array<(branch: string) => void> = []
      const branch = spyOn(git, 'getBranch').mockImplementation(() => new Promise(resolve => {
        waiters.push(resolve)
        if (waiters.length === 2) {
          for (const release of waiters.splice(0)) release('fixture')
        }
      }))
      try {
        await Promise.all([
          recordTranscript([...history, text]),
          recordTranscript([...history, text, tool]),
        ])
      } finally {
        branch.mockRestore()
      }
      history.push(text, tool)
    }

    // A later call replays the growing array. Equal prose with distinct UUIDs
    // is still two real responses, while replayed UUIDs must not be appended.
    await recordTranscript(history)
    await flushSessionStorage()
    expect(await transcriptUuids(getTranscriptPathForSession(sessionId)))
      .toEqual(history.map(message => message.uuid))
  })

  it('keeps inherited UUIDs in sidechains without claiming main transcript rows', async () => {
    const prompt = createUserMessage({ content: 'Shared prompt' })
    const child = createAssistantMessage({ content: 'Child response' })
    const parent = createAssistantMessage({ content: 'Parent response' })
    const agentId = asAgentId('concurrent-storage-child')

    await recordTranscript([prompt])
    await recordSidechainTranscript([prompt, child], agentId)
    await recordTranscript([prompt, child, parent])
    await flushSessionStorage()

    expect(await transcriptUuids(getAgentTranscriptPath(agentId)))
      .toEqual([prompt.uuid, child.uuid])
    expect(await transcriptUuids(getTranscriptPathForSession(sessionId)))
      .toEqual([prompt.uuid, child.uuid, parent.uuid])
  })

  it('allows retrying a UUID after its enqueue fails', async () => {
    const prompt = createUserMessage({ content: 'Saved prompt' })
    const reply = createAssistantMessage({ content: 'Retryable response' })
    await recordTranscript([prompt])
    await flushSessionStorage()
    const transcriptPath = getTranscriptPathForSession(sessionId)

    let reachedLookup!: () => void
    const lookupStarted = new Promise<void>(resolve => { reachedLookup = resolve })
    let releaseLookup!: (value: string) => void
    const lookupResult = new Promise<string>(resolve => { releaseLookup = resolve })
    const branch = spyOn(git, 'getBranch').mockImplementation(() => {
      reachedLookup()
      return lookupResult
    })
    try {
      const write = recordTranscript([prompt, reply])
      await lookupStarted
      // File preparation has finished. Redirect only the pending enqueue to
      // an invalid destination so it fails after the UUID was reserved.
      setSessionFileForTesting(directory)
      releaseLookup('fixture')
      await expect(write).rejects.toThrow(/Refusing non-regular transcript target|EISDIR|EPERM/)
    } finally {
      branch.mockRestore()
      setSessionFileForTesting(transcriptPath)
    }

    await recordTranscript([prompt, reply])
    await flushSessionStorage()
    expect(await transcriptUuids(transcriptPath)).toEqual([prompt.uuid, reply.uuid])
  })

  it('keeps UUID ownership when compaction invalidates the cache during an append', async () => {
    const history = [createUserMessage({ content: 'Read each page' })]
    await recordTranscript(history)
    await flushSessionStorage()
    const text = createAssistantMessage({ content: 'Page read; continuing' })
    const tool = createAssistantMessage({ content: [{
      type: 'tool_use', id: 'cache-boundary-read', name: 'Read', input: { file_path: 'next.txt' },
    }] })
    let shorterWrite: Promise<unknown> | undefined
    let shortStarted!: () => void
    const didStartShort = new Promise<void>(resolve => { shortStarted = resolve })
    let invalidated = false
    const branch = spyOn(git, 'getBranch').mockImplementation(() => {
      if (!invalidated) {
        invalidated = true
        // appendEntry captures the old memoized Set in the first continuation.
        // A concurrent compaction clears it before that await resumes. The
        // shorter snapshot then starts while the earlier writes are unflushed.
        queueMicrotask(() => queueMicrotask(() => {
          clearSessionMessagesCache()
          shorterWrite = recordTranscript([...history, text])
          shortStarted()
        }))
      }
      return Promise.resolve('fixture')
    })
    try {
      await recordTranscript([...history, text, tool])
      await didStartShort
      await shorterWrite
    } finally {
      branch.mockRestore()
    }
    await flushSessionStorage()

    expect(await transcriptUuids(getTranscriptPathForSession(sessionId)))
      .toEqual([...history, text, tool].map(message => message.uuid))
  })

  it('drains a new writer when cache invalidation overlaps an explicit flush', async () => {
    const prompt = createUserMessage({ content: 'Saved prompt' })
    const text = createAssistantMessage({ content: 'Pending response' })
    const next = createAssistantMessage({ content: 'A newer completed block' })
    await recordTranscript([prompt])
    await flushSessionStorage()

    let reachedLookup!: () => void
    const lookupStarted = new Promise<void>(resolve => { reachedLookup = resolve })
    let releaseLookup!: (value: string) => void
    const lookupResult = new Promise<string>(resolve => { releaseLookup = resolve })
    let firstLookup = true
    const branch = spyOn(git, 'getBranch').mockImplementation(() => {
      if (!firstLookup) return Promise.resolve('fixture')
      firstLookup = false
      reachedLookup()
      return lookupResult
    })
    try {
      const pending = recordTranscript([prompt, text])
      await lookupStarted
      clearSessionMessagesCache()
      const flush = flushSessionStorage()
      await recordTranscript([prompt, text, next])
      releaseLookup('fixture')
      await Promise.all([pending, flush])
    } finally {
      releaseLookup('fixture')
      branch.mockRestore()
    }

    clearSessionMessagesCache()
    await recordTranscript([prompt, text, next])
    await flushSessionStorage()
    expect(await transcriptUuids(getTranscriptPathForSession(sessionId)))
      .toEqual([prompt.uuid, text.uuid, next.uuid])
  })

  it('invalidates an idle cache immediately so the next read sees external entries', async () => {
    const prompt = createUserMessage({ content: 'Saved prompt' })
    const reply = createAssistantMessage({ content: 'Written by another transcript source' })
    await recordTranscript([prompt])
    await flushSessionStorage()
    await appendFile(getTranscriptPathForSession(sessionId), JSON.stringify({
      ...reply, parentUuid: prompt.uuid, sessionId, isSidechain: false,
    }) + '\n')
    expect(await doesMessageExistInSession(sessionId, reply.uuid)).toBe(false)

    clearSessionMessagesCache()

    expect(await doesMessageExistInSession(sessionId, reply.uuid)).toBe(true)
  })

  it('waits for a writer started between a shared flush reaching idle and settling', async () => {
    const filePath = join(directory, 'flush-settlement.jsonl')
    const first = flushSessionStorage()
    let write: Promise<void> | undefined
    let second: Promise<void> | undefined
    let enqueued = false
    await new Promise<void>(resolve => {
      // The empty drain reaches idle first, but its finally callback has not
      // settled the shared promise when this continuation starts a new writer.
      queueMicrotask(() => {
        write = enqueueSessionEntryAfterPendingForTesting(filePath, {
          type: 'custom-title', customTitle: 'late writer is durable', sessionId,
        }, 20).then(() => { enqueued = true })
        second = flushSessionStorage()
        resolve()
      })
    })
    try {
      await second
      expect(enqueued).toBe(true)
      expect(await readFile(filePath, 'utf8')).toContain('late writer is durable')
    } finally {
      await Promise.all([first, write])
      await flushSessionStorage()
    }
  })
})
