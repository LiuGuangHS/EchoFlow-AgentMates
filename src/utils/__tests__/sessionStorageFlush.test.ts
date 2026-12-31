import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  adoptResumedSessionFile,
  buildConversationChain,
  clearSessionMessagesCache,
  doesMessageExistInSession,
  enqueueSessionEntryAfterPendingForTesting,
  enrichLogs,
  flushSessionStorage,
  getLastSessionLog,
  getSessionFilesLite,
  getTranscriptPathForSession,
  loadAllLogsFromSessionFile,
  loadFullLog,
  loadTranscriptFile,
  loadTranscriptFromFile,
  readAgentMetadata,
  recordTranscript,
  resetProjectForTesting,
  writeAgentMetadata,
} from '../sessionStorage.js'
import {
  dequeue,
  enqueue,
  getCommandQueue,
  popAllEditable,
  remove,
  resetCommandQueue,
} from '../messageQueueManager.js'
import { createAssistantMessage, createUserMessage, normalizeMessagesForAPI } from '../messages.js'
import { getSessionId, getSessionProjectDir, switchSession } from '../../bootstrap/state.js'
import { asAgentId, asSessionId, type SessionId } from '../../types/ids.js'
import { PLAN_EXECUTION_CONTINUE_MESSAGE, PLAN_EXECUTION_ORIGIN } from '../../constants/messages.js'
import { deserializeMessagesWithInterruptDetection } from '../conversationRecovery.js'
import { parseSessionIdentifier } from '../sessionUrl.js'
import { LITE_READ_BUF_SIZE, SKIP_PRECOMPACT_THRESHOLD } from '../sessionStoragePortable.js'
import type { CustomTitleMessage } from '../../types/logs.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalTranscriptEntrypoint = readLegacyProductEnv('TRANSCRIPT_ENTRYPOINT')
const originalEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
const originalTestPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
const originalUserType = process.env.USER_TYPE

async function createTmpDir(): Promise<string> {
  const dir = path.join(
    os.tmpdir(),
    `session-storage-flush-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  await fs.mkdir(dir, { recursive: true })
  return dir
}

describe('sessionStorage flush', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await createTmpDir()
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    process.env.USER_TYPE = 'external'
    resetProjectForTesting()
  })

  afterEach(async () => {
    resetProjectForTesting()
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    if (originalTranscriptEntrypoint === undefined) {
      deleteEnvWithLegacy(process.env, 'TRANSCRIPT_ENTRYPOINT')
    } else {
      process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = originalTranscriptEntrypoint
    }
    if (originalEntrypoint === undefined) {
      delete process.env.CLAUDE_CODE_ENTRYPOINT
    } else {
      process.env.CLAUDE_CODE_ENTRYPOINT = originalEntrypoint
    }
    if (originalTestPersistence === undefined) {
      delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    } else {
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = originalTestPersistence
    }
    if (originalUserType === undefined) {
      delete process.env.USER_TYPE
    } else {
      process.env.USER_TYPE = originalUserType
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('round-trips a nested Agent lifecycle owner through its sidecar', async () => {
    switchSession('11111111-2222-4333-8444-555555555555' as SessionId)
    resetProjectForTesting()
    const agentId = asAgentId('cold-resume-agent')

    await writeAgentMetadata(agentId, {
      agentType: 'general-purpose',
      toolUseId: 'toolu_nested_agent',
      ownerAgentId: 'parent-agent',
    })

    expect(await readAgentMetadata(agentId)).toEqual({
      agentType: 'general-purpose',
      toolUseId: 'toolu_nested_agent',
      ownerAgentId: 'parent-agent',
    })
  })

  it('records the desktop transcript entrypoint without changing the runtime entrypoint', async () => {
    const sessionId = '22222222-2222-4222-8222-222222222222'
    switchSession(sessionId as SessionId)
    process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'
    process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop'
    resetProjectForTesting()

    await recordTranscript([{
      type: 'user',
      uuid: '33333333-3333-4333-8333-333333333333',
      message: { role: 'user', content: 'desktop resume visibility' },
    } as never])
    await flushSessionStorage()

    const transcript = await fs.readFile(getTranscriptPathForSession(sessionId), 'utf-8')
    const userEntry = transcript
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.type === 'user')

    expect(userEntry?.entrypoint).toBe('claude-desktop')
    expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBe('sdk-cli')
  })

  it('persists explicit desktop file attachments so resumed sessions retain their content', async () => {
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const attachmentUuid = '55555555-5555-4555-8555-555555555555'
    switchSession(sessionId as SessionId)
    process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'
    process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop'
    resetProjectForTesting()

    await recordTranscript([
      {
        type: 'user',
        uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        timestamp: '2026-07-21T00:00:00.000Z',
        message: { role: 'user', content: '@"/workspace/README.md" summarize it' },
      } as never,
      {
        type: 'attachment',
        uuid: attachmentUuid,
        timestamp: '2026-07-21T00:00:01.000Z',
        attachment: {
          type: 'file',
          filename: '/workspace/README.md',
          displayPath: 'README.md',
          content: {
            type: 'text',
            file: {
              filePath: '/workspace/README.md',
              content: 'desktop attachment resume canary',
              numLines: 1,
              startLine: 1,
              totalLines: 1,
            },
          },
        },
      },
    ] as never[])
    await flushSessionStorage()

    const transcriptPath = getTranscriptPathForSession(sessionId)
    const transcript = await fs.readFile(transcriptPath, 'utf-8')
    expect(transcript).toContain('desktop attachment resume canary')

    const restored = await loadTranscriptFile(transcriptPath)
    expect(restored.messages.get(attachmentUuid as never)).toMatchObject({
      type: 'attachment',
      attachment: {
        type: 'file',
        content: {
          type: 'text',
          file: { content: 'desktop attachment resume canary' },
        },
      },
    })
  })

  it('keeps desktop internal attachments and sdk-cli file attachments out of external transcripts', async () => {
    const desktopSessionId = '66666666-6666-4666-8666-666666666666'
    switchSession(desktopSessionId as SessionId)
    process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop'
    resetProjectForTesting()

    await recordTranscript([
      {
        type: 'user',
        uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        timestamp: '2026-07-21T00:00:00.000Z',
        message: { role: 'user', content: 'desktop internal attachment' },
      } as never,
      {
        type: 'attachment',
        uuid: '77777777-7777-4777-8777-777777777777',
        timestamp: '2026-07-21T00:00:01.000Z',
        attachment: {
          type: 'todo_reminder',
          content: [],
          itemCount: 0,
        },
      },
    ] as never[])
    await flushSessionStorage()
    const desktopTranscript = await fs.readFile(
      getTranscriptPathForSession(desktopSessionId),
      'utf-8',
    )
    expect(desktopTranscript).not.toContain('todo_reminder')

    const cliSessionId = '88888888-8888-4888-8888-888888888888'
    switchSession(cliSessionId as SessionId)
    process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'sdk-cli'
    resetProjectForTesting()

    await recordTranscript([
      {
        type: 'user',
        uuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        timestamp: '2026-07-21T00:00:00.000Z',
        message: { role: 'user', content: '@"/workspace/private.md" summarize it' },
      } as never,
      {
        type: 'attachment',
        uuid: '99999999-9999-4999-8999-999999999999',
        timestamp: '2026-07-21T00:00:01.000Z',
        attachment: {
          type: 'file',
          filename: '/workspace/private.md',
          displayPath: 'private.md',
          content: {
            type: 'text',
            file: {
              filePath: '/workspace/private.md',
              content: 'must remain filtered outside desktop',
              numLines: 1,
              startLine: 1,
              totalLines: 1,
            },
          },
        },
      },
    ] as never[])
    await flushSessionStorage()
    const cliTranscript = await fs.readFile(
      getTranscriptPathForSession(cliSessionId),
      'utf-8',
    )
    expect(cliTranscript).not.toContain('must remain filtered outside desktop')
  })

  it.each([false, true])('evaluates trailing metadata and sidechain leaves within each thread (prune=%p)', async prune => {
    const flags = await import('../../services/analytics/growthbook.js')
    const file = path.join(tmpDir, 'leaves.jsonl')
    const root = createUserMessage({ content: 'read' })
    const main = createAssistantMessage({ content: 'reply' })
    const agent = createAssistantMessage({ content: 'agent reply' })
    const end = createUserMessage({ content: 'agent finished' })
    const rows = [
      { ...root, parentUuid: null },
      { type: 'system', uuid: crypto.randomUUID(), parentUuid: root.uuid, subtype: 'informational' },
      { ...main, parentUuid: root.uuid },
      { ...agent, parentUuid: main.uuid, isSidechain: true },
      { ...end, parentUuid: agent.uuid, isSidechain: true },
    ]
    await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    using feature = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE')
      .mockReturnValueOnce(prune)
    const { leafUuids } = await loadTranscriptFile(file)
    expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
    expect(leafUuids).toEqual(new Set([...(prune ? [] : [root.uuid]), main.uuid, end.uuid]))
    feature.mockClear().mockReturnValueOnce(prune)
    const logs = await loadAllLogsFromSessionFile(file)
    expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
    expect(logs.find(log => log.leafUuid === main.uuid)?.messages.map(row => row.uuid)).toEqual([root.uuid, main.uuid])
    expect(logs.find(log => log.leafUuid === end.uuid)?.isSidechain).toBe(true)
  })

  it('keeps the selected leaf and summary when recovering a sibling behind that leaf', async () => {
    const file = path.join(tmpDir, 'parallel-summary.jsonl')
    const prompt = createUserMessage({ content: 'read' })
    const selected = createAssistantMessage({ content: 'first part' })
    const sibling = createAssistantMessage({ content: 'second part' })
    const rows = [
      { ...prompt, parentUuid: null, timestamp: '2026-01-01T00:00:00.000Z' },
      ...[selected, sibling].map(row => ({
        ...row, parentUuid: prompt.uuid, timestamp: '2026-01-01T00:00:01.000Z',
        message: { ...row.message, id: 'response' },
      })),
      { type: 'summary', leafUuid: selected.uuid, summary: 'first summary' },
      { type: 'summary', leafUuid: sibling.uuid, summary: 'other summary' },
    ]
    await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const log = await loadTranscriptFromFile(file)
    expect(log.messages.map(row => row.uuid)).toEqual([prompt.uuid, selected.uuid, sibling.uuid])
    expect(log).toMatchObject({ leafUuid: selected.uuid, summary: 'first summary' })
  })

  it.each(['session ID', 'JSONL path', 'resume picker'])('keeps the first tied main reply across a sidechain by %s', async source => {
    const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
    const sessionId = crypto.randomUUID()
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`)
    const prompt = createUserMessage({ content: 'choose a reply' })
    const first = createAssistantMessage({ content: 'selected' })
    const last = createAssistantMessage({ content: 'other reply' })
    const timestamp = '2026-01-01T12:00:00.000Z'
    const rows = [
      { ...prompt, parentUuid: null },
      { ...first, parentUuid: prompt.uuid },
      { ...last, parentUuid: prompt.uuid },
    ]
    const history = rows.map(row => ({
      ...row, timestamp: row.parentUuid ? timestamp : '2025-12-30T00:00:00.000Z',
      sessionId, isSidechain: false, userType: 'external', cwd: tmpDir, version: '1.0.0',
    }))
    const other = { ...history[1], uuid: crypto.randomUUID() }
    const bytes = [
      { type: 'session-meta', sessionId, isMeta: true, workDir: tmpDir },
      ...history,
      { ...other, timestamp: '2025-12-31T23:59:59.000Z' },
      { ...other, uuid: crypto.randomUUID(), parentUuid: first.uuid, isSidechain: true,
        teamName: 'worker', timestamp: '2026-01-02T00:00:00.000Z' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'
    await fs.writeFile(transcriptPath, bytes)
    const previousSession = getSessionId()
    const previousDir = getSessionProjectDir()
    try {
      switchSession(asSessionId(sessionId), tmpDir)
      const read = {
        'session ID': () => getLastSessionLog(sessionId),
        'JSONL path': () => loadMessagesFromJsonlPath(transcriptPath),
        'resume picker': async () => {
          const { logs } = await enrichLogs(await getSessionFilesLite(tmpDir), 0, 1)
          expect(logs.map(log => log.sessionId)).toEqual([sessionId])
          expect(logs[0]).toMatchObject({ firstPrompt: 'choose a reply', projectPath: tmpDir })
          return loadFullLog(logs[0]!)
        },
      }
      const log = await read[source]()
      expect(log?.messages.map(message => message.uuid)).toEqual([prompt.uuid, first.uuid])
      expect(await fs.readFile(transcriptPath, 'utf8')).toBe(bytes)
    } finally {
      clearSessionMessagesCache()
      switchSession(previousSession, previousDir)
    }
  })

  it.each([false, true])('uses top-level ownership in the resume picker after metadata (truncated=%p)', async large => {
    const mainId = crypto.randomUUID()
    const prompt = 'the main prompt' + (large ? 'x'.repeat(LITE_READ_BUF_SIZE) : '')
    const header = JSON.stringify({ type: 'session-meta', timestamp: 'earlier', isMeta: true })
    for (const { id, owner } of [
      { id: mainId, owner: {} },
      { id: crypto.randomUUID(), owner: { isSidechain: true } },
      { id: crypto.randomUUID(), owner: { teamName: 'worker' } },
    ]) {
      const file = path.join(tmpDir, `${id}.jsonl`)
      const user = {
        parentUuid: null, ...owner, type: 'user', uuid: crypto.randomUUID(),
        message: { role: 'user', extra: { teamName: 'nested', isSidechain: true }, content: prompt },
      }
      const setting = JSON.stringify({ sessionId: id, type: 'agent-setting', agentSetting: 'owner' })
      await fs.writeFile(file, header + '\n' + setting + '\n' + JSON.stringify(user) + '\n')
    }
    const { logs } = await enrichLogs(await getSessionFilesLite(tmpDir), 0, 3)
    expect(logs.map(log => log.sessionId)).toEqual([mainId])
    expect(logs[0]?.agentSetting).toBe('owner')
    expect(logs[0]!.firstPrompt.startsWith('the main prompt')).toBe(true)
  })

  describe('UUID resume timestamp ties', () => {
    const sessionId = crypto.randomUUID()
    const timestamp = '2026-12-01T08:00:00.000Z'
    const prompt = {
      type: 'user', uuid: crypto.randomUUID(), parentUuid: null,
      message: { role: 'user', content: 'question' },
    }
    const reply = {
      type: 'assistant', uuid: crypto.randomUUID(), parentUuid: prompt.uuid,
      message: { role: 'assistant', id: 'reply', content: [{ type: 'text', text: 'answer' }] },
    }
    const other = {
      ...reply, uuid: crypto.randomUUID(), message: { ...reply.message, id: 'other' },
    }

    async function resume(rows: object[]) {
      const previousSession = getSessionId()
      const previousDir = getSessionProjectDir()
      const file = path.join(tmpDir, sessionId + '.jsonl')
      const bytes = rows.map(row => JSON.stringify({
        sessionId, cwd: tmpDir, isSidechain: false, version: '1.0.0', userType: 'external', timestamp, ...row,
      })).join('\n') + '\n'
      await fs.writeFile(file, bytes)
      try {
        switchSession(asSessionId(sessionId), tmpDir)
        const log = await getLastSessionLog(sessionId)
        expect(await fs.readFile(file, 'utf8')).toBe(bytes)
        return { messages: log?.messages.map(m => m.uuid), leaf: log?.leafUuid, summary: log?.summary }
      } finally {
        clearSessionMessagesCache()
        switchSession(previousSession, previousDir)
      }
    }

    async function recordAndResume(messages: Parameters<typeof recordTranscript>[0]) {
      const previousSession = getSessionId()
      const previousDir = getSessionProjectDir()
      try {
        switchSession(asSessionId(sessionId), tmpDir)
        process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop'
        await recordTranscript(messages)
        await flushSessionStorage()
        clearSessionMessagesCache()
        const log = await getLastSessionLog(sessionId)
        expect(await doesMessageExistInSession(sessionId, messages.at(-1)!.uuid)).toBe(true)
        return log
      } finally {
        clearSessionMessagesCache()
        switchSession(previousSession, previousDir)
      }
    }

    it.each(['notice', 'plan'])('keeps a deduplicated human prompt after a same-millisecond %s', async source => {
      const first = source === 'notice'
        ? { ...createUserMessage({ content: 'background notice', isMeta: true, timestamp }), isSynthetic: true as const }
        : createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE, origin: PLAN_EXECUTION_ORIGIN, timestamp })
      const human = createUserMessage({ content: 'Review only.', timestamp })
      const log = await recordAndResume([first, human])
      expect(log?.messages.map(message => message.uuid)).toEqual([first.uuid, human.uuid])
      expect(log?.leafUuid).toBe(human.uuid)
      const restored = deserializeMessagesWithInterruptDetection(log!.messages)
      expect(restored.turnInterruptionState).toMatchObject({
        kind: 'interrupted_prompt', message: { uuid: human.uuid, message: human.message },
      })
    })

    it.each(['reply', 'plan'])('does not requeue a human prompt preceding a same-millisecond %s', async source => {
      const human = createUserMessage({ content: 'Original question', timestamp })
      const last = source === 'reply'
        ? { ...createAssistantMessage({ content: 'Done.' }), timestamp }
        : createUserMessage({ content: PLAN_EXECUTION_CONTINUE_MESSAGE, origin: PLAN_EXECUTION_ORIGIN, timestamp })
      const log = await recordAndResume([human, last])
      expect(deserializeMessagesWithInterruptDetection(log!.messages).turnInterruptionState).toEqual({ kind: 'none' })
      expect(log?.leafUuid).toBe(last.uuid)
      if (source === 'plan') expect(log?.messages.at(-1)).toMatchObject({ origin: PLAN_EXECUTION_ORIGIN })
    })

    it('recovers the child and its summary in either physical order', async () => {
      for (const rows of [[prompt, reply], [reply, prompt]]) {
        const log = await resume([
          ...rows,
          { type: 'summary', leafUuid: reply.uuid, summary: 'reply summary' },
          { type: 'summary', leafUuid: prompt.uuid, summary: 'older summary' },
        ])
        expect(log).toEqual({ messages: [prompt.uuid, reply.uuid], leaf: reply.uuid, summary: 'reply summary' })
      }
    })

    it('follows the old progress bridge to the tip, even with a later sidechain', async () => {
      const progress = { type: 'progress', uuid: crypto.randomUUID(), parentUuid: prompt.uuid }
      const next = { ...prompt, uuid: crypto.randomUUID(), parentUuid: reply.uuid }
      const log = await resume([
        prompt, progress, { ...reply, parentUuid: progress.uuid }, next,
        { ...other, parentUuid: next.uuid, isSidechain: true, timestamp: '2026-12-01T08:00:00.001Z' },
      ])
      expect(log.messages).toEqual([prompt.uuid, reply.uuid, next.uuid])
    })

    it('keeps stable sibling order and never jumps to a disconnected branch', async () => {
      const root = { ...prompt, uuid: crypto.randomUUID(), parentUuid: null }
      const log = await resume([prompt, root, reply, other])
      expect(log.messages).toEqual([prompt.uuid, reply.uuid])
      expect((await resume([prompt, other, reply])).leaf).toBe(other.uuid)
      expect((await resume([prompt, root])).leaf).toBe(prompt.uuid)
    })

    it('uses the first tied conversation leaf, including through out-of-order intermediate messages', async () => {
      const tip = { ...prompt, uuid: crypto.randomUUID(), parentUuid: reply.uuid }
      const system = { type: 'system', subtype: 'turn_duration', uuid: crypto.randomUUID(), parentUuid: tip.uuid }
      expect((await resume([prompt, tip, reply, system])).messages).toEqual([prompt.uuid, reply.uuid, tip.uuid])
      expect((await resume([prompt, reply, other, tip])).leaf).toBe(other.uuid)
    })

    it('prefers the requested session on ties while retaining inherited ancestors and unstamped history', async () => {
      const foreign = { ...reply, sessionId: crypto.randomUUID() }
      expect((await resume([prompt, foreign])).messages).toEqual([prompt.uuid])
      expect((await resume([foreign, prompt])).messages).toEqual([prompt.uuid])
      const inherited = { ...prompt, sessionId: foreign.sessionId }
      expect((await resume([inherited, reply])).messages).toEqual([prompt.uuid, reply.uuid])
      const legacy = [prompt, reply].map(row => ({ ...row, sessionId: undefined, isSidechain: undefined }))
      expect((await resume(legacy)).messages).toEqual([prompt.uuid, reply.uuid])
      expect((await resume([prompt, legacy[1]!])).messages).toEqual([prompt.uuid, reply.uuid])
    })

    it('keeps parallel blocks and results local when a message id is reused', async () => {
      const foreign = crypto.randomUUID()
      const sibling = { ...reply, uuid: crypto.randomUUID() }
      const result = {
        type: 'user', parentUuid: reply.uuid,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: 'text' }] },
      }
      const log = await resume([
        prompt, reply, sibling,
        { ...reply, uuid: crypto.randomUUID(), sessionId: foreign },
        { ...reply, uuid: crypto.randomUUID(), isSidechain: true },
        { ...result, uuid: crypto.randomUUID(), sessionId: foreign },
        { ...result, uuid: crypto.randomUUID(), isSidechain: true },
        { type: 'summary', leafUuid: reply.uuid, summary: 'selected leaf' },
        { type: 'summary', leafUuid: sibling.uuid, summary: 'parallel block' },
      ])
      expect(log.messages).toEqual([prompt.uuid, reply.uuid, sibling.uuid])
      expect(log.leaf).toBe(reply.uuid)
      expect(log.summary).toBe('selected leaf')
    })

    it('keeps the tied descendant when the clock briefly moved backwards', async () => {
      const older = { ...reply, timestamp: '2026-12-01T07:59:59.999Z' }
      const leaf = { ...prompt, uuid: crypto.randomUUID(), parentUuid: reply.uuid }
      const log = await resume([prompt, older, leaf])
      expect(log.messages).toEqual([prompt.uuid, reply.uuid, leaf.uuid])
    })

    it('keeps strict time precedence on either side of the millisecond', async () => {
      const older = { ...reply, timestamp: '2026-12-01T07:59:59.999Z' }
      const newer = { ...reply, timestamp: '2026-12-01T08:00:00.001Z' }
      expect((await resume([prompt, older])).messages).toEqual([prompt.uuid])
      expect((await resume([newer, prompt])).messages).toEqual([prompt.uuid, reply.uuid])
      const offset = { ...reply, timestamp: '2026-12-01T09:00:00+01:00' }
      expect((await resume([prompt, offset])).leaf).toBe(reply.uuid)
      const system = { type: 'system', subtype: 'turn_duration', uuid: crypto.randomUUID(), parentUuid: reply.uuid }
      expect((await resume([prompt, reply, { ...system, timestamp: newer.timestamp }])).leaf).toBe(system.uuid)
    })

    it('keeps old missing parents, invalid times and unrelated cycles out of the chosen branch', async () => {
      const missing = { ...reply, parentUuid: crypto.randomUUID() }
      const invalid = { ...reply, timestamp: 'unknown' }
      expect((await resume([prompt, missing])).leaf).toBe(prompt.uuid)
      expect((await resume([prompt, invalid])).leaf).toBe(prompt.uuid)
      expect((await resume([{ ...reply, isSidechain: true }])).messages).toBeUndefined()
      const loop = { ...reply, parentUuid: other.uuid }
      const loopBack = { ...other, parentUuid: loop.uuid }
      expect((await resume([prompt, loop, loopBack])).messages).toEqual([prompt.uuid])
    })
  })

  it.each([false, true])('resumes a JSONL path when the main reply has only a sidechain child (prune=%p)', async prune => {
    const flags = await import('../../services/analytics/growthbook.js')
    const sessionId = crypto.randomUUID()
    const file = path.join(tmpDir, 'legacy.jsonl')
    const prompt = createUserMessage({ content: 'question' })
    const reply = createAssistantMessage({ content: 'answer' })
    const side = createAssistantMessage({ content: 'side branch' })
    const bytes = [
      { ...prompt, parentUuid: null, isSidechain: false },
      { ...reply, parentUuid: prompt.uuid, isSidechain: false },
      { ...side, parentUuid: reply.uuid, isSidechain: true },
    ].map((row, index) => JSON.stringify({
      ...row, sessionId, cwd: tmpDir, version: '1.0.0', userType: 'external',
      timestamp: new Date(1_700_000_000_000 + index).toISOString(),
    })).join('\n') + '\n'
    await fs.writeFile(file, bytes)

    const simple = process.env.CLAUDE_CODE_SIMPLE
    try {
      process.env.CLAUDE_CODE_SIMPLE = '1'
      const { loadConversationForResume, loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
      expect((await loadTranscriptFile(file)).leafUuids).toEqual(new Set([reply.uuid, side.uuid]))
      using feature = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValueOnce(prune)
      const snapshot = await loadMessagesFromJsonlPath(file)
      expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
      expect(snapshot.messages.map(m => m.uuid)).toEqual([prompt.uuid, reply.uuid])
      const parsed = parseSessionIdentifier(file)!
      feature.mockClear().mockReturnValueOnce(prune)
      const resumed = await loadConversationForResume(parsed.sessionId, parsed.jsonlFile!, {
        resumeSessionAt: snapshot.messages.at(-1)!.uuid,
      })
      expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
      expect(resumed?.sessionId).toBe(sessionId)
      expect(resumed?.messages.map(m => m.uuid)).toEqual([prompt.uuid, reply.uuid])
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    } finally {
      if (simple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
      else process.env.CLAUDE_CODE_SIMPLE = simple
    }
  })

  it('does not guess between multiple main tips hidden by sidechains on path resume', async () => {
    const file = path.join(tmpDir, 'branches.jsonl')
    const sessionId = crypto.randomUUID()
    const prompt = createUserMessage({ content: 'question' })
    const branches = ['first', 'second'].flatMap(content => {
      const reply = createAssistantMessage({ content })
      return [
        { ...reply, parentUuid: prompt.uuid, isSidechain: false },
        { ...createAssistantMessage({ content: 'side' }), parentUuid: reply.uuid, isSidechain: true },
      ]
    })
    const rows = [{ ...prompt, parentUuid: null, isSidechain: false }, ...branches]
    await fs.writeFile(file, rows.map(row => JSON.stringify({ ...row, sessionId })).join('\n') + '\n')
    const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
    expect(await loadMessagesFromJsonlPath(file)).toEqual({ messages: [], sessionId: undefined })
  })

  it('resumes legacy JSONL across consecutive progress entries and appends after both tool results', async () => {
    const sessionId = crypto.randomUUID()
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`)
    const prompt = crypto.randomUUID()
    const request = crypto.randomUUID()
    const progress = crypto.randomUUID()
    const moreProgress = crypto.randomUUID()
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    const calls = [
      { type: 'text', text: 'Reading both files' },
      { type: 'tool_use', id: 'read-a', name: 'Read', input: { file_path: 'a.txt' } },
      { type: 'tool_use', id: 'read-b', name: 'Read', input: { file_path: 'b.txt' } },
    ] satisfies ContentBlockParam[]
    const resultA = { type: 'tool_result', tool_use_id: 'read-a', content: 'contents of A' } satisfies ContentBlockParam
    const resultB = { type: 'tool_result', tool_use_id: 'read-b', content: 'contents of B' } satisfies ContentBlockParam
    const rows = [
      { type: 'user', uuid: prompt, parentUuid: null, message: { role: 'user', content: 'Read both' } },
      {
        type: 'assistant', uuid: request, parentUuid: prompt,
        message: {
          id: 'legacy-response', model: 'test-model', role: 'assistant', content: calls,
          stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: 'progress', uuid: progress, parentUuid: request },
      { type: 'progress', uuid: moreProgress, parentUuid: progress },
      // The latest result is a sibling. Recovering A requires bridging both progress entries.
      { type: 'user', uuid: first, parentUuid: moreProgress, message: { role: 'user', content: [resultA] } },
      { type: 'user', uuid: second, parentUuid: request, message: { role: 'user', content: [resultB] } },
    ]
    const legacy = rows.map((row, index) => JSON.stringify({
      sessionId, cwd: tmpDir, userType: 'external', version: '1.0.0', isSidechain: false,
      timestamp: new Date(1_700_000_000_000 + index).toISOString(), ...row,
    })).join('\n') + '\n'
    await fs.writeFile(transcriptPath, legacy)

    const previousSession = getSessionId()
    const previousDir = getSessionProjectDir()
    try {
      switchSession(asSessionId(sessionId), tmpDir)
      const resumed = await getLastSessionLog(sessionId)
      expect(resumed?.messages.map(m => m.uuid)).toEqual([prompt, request, first, second])
      adoptResumedSessionFile()
      const reply = createAssistantMessage({ content: 'Read both files' })
      await recordTranscript([...resumed!.messages, reply])
      await flushSessionStorage()

      const written = await fs.readFile(transcriptPath, 'utf8')
      expect(written.startsWith(legacy)).toBe(true)
      const appended = written.slice(legacy.length).trim().split('\n').map(line => JSON.parse(line))
      expect(appended.filter(row => row.uuid).map(row => row.uuid)).toEqual([reply.uuid])
      const { messages } = await loadTranscriptFile(transcriptPath)
      expect([...messages.values()].map(m => [m.uuid, m.parentUuid])).toEqual([
        [prompt, null], [request, prompt], [first, request], [second, request], [reply.uuid, second],
      ])
      const chain = buildConversationChain(messages, messages.get(reply.uuid)!)
      expect(normalizeMessagesForAPI(chain).map(m => m.message.content)).toEqual([
        'Read both', calls, [resultA, resultB], reply.message.content,
      ])
    } finally {
      clearSessionMessagesCache()
      switchSession(previousSession, previousDir)
    }
  })

  describe('parallel transcript replay', () => {
    const user = (parentUuid: string | null, content: string) => ({
      parentUuid, uuid: crypto.randomUUID(), type: 'user', message: { role: 'user', content },
    })
    const call = (id: string) => ({
      type: 'tool_use', id, name: 'Read', input: { file_path: id },
    } satisfies ContentBlockParam)
    const result = (id: string) => ({
      type: 'tool_result', tool_use_id: id, content: 'read ' + id,
    } satisfies ContentBlockParam)
    const request = (parentUuid: string | null, ...ids: string[]) => ({
      parentUuid, uuid: crypto.randomUUID(), type: 'assistant',
      message: { role: 'assistant', id: 'shared', content: ids.map(call) },
    })
    const results = (parentUuid: string, ...ids: string[]) => ({
      parentUuid, uuid: crypto.randomUUID(), type: 'user',
      message: { role: 'user', content: ids.map(result) },
    })
    const answer = (parentUuid: string, id = 'done') => ({
      parentUuid, uuid: crypto.randomUUID(), type: 'assistant',
      message: { role: 'assistant', id, content: [{ type: 'text', text: 'complete' } satisfies ContentBlockParam] },
    })

    async function fixture(rows: { parentUuid: string | null; uuid: string; [key: string]: unknown }[]) {
      const sessionId = crypto.randomUUID()
      const file = path.join(tmpDir, sessionId + '.jsonl')
      // The byte filter recognizes parentUuid first and adjacent uuid/timestamp fields.
      const bytes = rows.map(({ parentUuid, uuid, ...fields }, index) => JSON.stringify({
        parentUuid, isSidechain: false, uuid, timestamp: new Date(1_700_000_000_000 + index).toISOString(),
        sessionId, ...fields,
      })).join('\n') + '\n'
      await fs.writeFile(file, bytes)
      return { file, bytes }
    }

    it.each([false, true])('rejects competing worker branches through trailing metadata on JSONL resume (prune=%p)', async prune => {
      const flags = await import('../../services/analytics/growthbook.js')
      const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
      const prompt = user(null, 'question')
      const first = answer(prompt.uuid, 'first')
      const duration = { type: 'system', subtype: 'turn_duration', uuid: crypto.randomUUID(), parentUuid: first.uuid }
      const newer = answer(prompt.uuid, 'newer')
      // A large first branch would be lost by the single-chain byte filter.
      for (const size of [1, SKIP_PRECOMPACT_THRESHOLD]) {
        const { file, bytes } = await fixture([
          prompt, first, duration,
          { ...user(duration.uuid, 'a'.repeat(size)), isSidechain: true },
          newer, { ...user(newer.uuid, 'second worker'), isSidechain: true },
        ])
        using feature = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValueOnce(prune)
        expect(await loadMessagesFromJsonlPath(file)).toEqual({ messages: [], sessionId: undefined })
        expect(feature.mock.calls[0]).toEqual(['tengu_pebble_leaf_prune', false])
        expect(await fs.readFile(file, 'utf8')).toBe(bytes)
      }
    })

    it('keeps results in their own batch and the final answer last when a gateway reuses an ID', async () => {
      const { loadMessagesFromJsonlPath, deserializeMessagesWithInterruptDetection } = await import('../conversationRecovery.js')
      const prompt = user(null, 'read files')
      const first = request(prompt.uuid, 'a', 'b')
      const a = results(first.uuid, 'a')
      const b = results(first.uuid, 'b')
      const duplicate = results(first.uuid, 'b')
      const stale = request(duplicate.uuid, 'stale')
      const abandoned = request(b.uuid, 'other')
      const second = request(b.uuid, 'c', 'd')
      const c = results(second.uuid, 'c')
      const d = results(second.uuid, 'd')
      const final = answer(d.uuid, 'shared')
      const { file, bytes } = await fixture([
        prompt, first, a, answer(a.uuid, 'shared'), duplicate, stale, results(stale.uuid, 'stale'), b,
        abandoned, results(abandoned.uuid, 'other'), second, c, d, final,
      ])
      const loaded = await loadMessagesFromJsonlPath(file)
      const replay = deserializeMessagesWithInterruptDetection(loaded.messages)
      expect(replay.turnInterruptionState.kind).toBe('none')
      expect(replay.messages.map(row => row.uuid)).toEqual([
        prompt.uuid, first.uuid, a.uuid, b.uuid, second.uuid, c.uuid, d.uuid, final.uuid,
      ])
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    })

    it('keeps inherited turns distinct when the fork reuses response and call IDs', async () => {
      const source = crypto.randomUUID()
      const first = request(null, 'a', 'b')
      const inherited = [first, results(first.uuid, 'a'), results(first.uuid, 'b')]
      const prompt = user(inherited.at(-1)!.uuid, 'read again')
      const second = request(prompt.uuid, 'a', 'b')
      const current = [prompt, second, results(second.uuid, 'a'), results(second.uuid, 'b')]
      const { file } = await fixture([
        ...inherited.map(row => ({ ...row, sessionId: source })),
        ...current,
      ])
      const { messages } = await loadTranscriptFile(file)
      const chain = buildConversationChain(messages, messages.get(current.at(-1)!.uuid)!)
      expect(chain.map(row => row.uuid)).toEqual([...inherited, ...current].map(row => row.uuid))
    })

    it.each(['chained', 'shared prompt'])('restores both branches of a compacted response (%s)', async layout => {
      const prompt = user(null, 'read files')
      const abandoned = { ...request(prompt.uuid, 'other'), requestId: 'previous' }
      const first = { ...request(prompt.uuid, 'a'), requestId: 'current' }
      const second = request(layout === 'chained' ? first.uuid : prompt.uuid, 'b')
      const b = results(second.uuid, 'b')
      const a = results(first.uuid, 'a')
      const boundary = crypto.randomUUID()
      const summary = crypto.randomUUID()
      const next = answer(summary)
      const { file, bytes } = await fixture([
        prompt, abandoned, first,
        {
          ...second, requestId: 'current',
          message: { ...second.message, usage: { input_tokens: 180000, output_tokens: 20, future_counter: 42 } },
        },
        b, a,
        {
          parentUuid: null, uuid: boundary, type: 'system', subtype: 'compact_boundary',
          compactMetadata: {
            trigger: 'auto', preTokens: 180000,
            preservedSegment: { headUuid: first.uuid, tailUuid: a.uuid, anchorUuid: summary },
          },
        },
        { parentUuid: boundary, uuid: summary, type: 'user', message: { role: 'user', content: 'summary' } },
        next,
      ])
      const { messages } = await loadTranscriptFile(file)
      const chain = buildConversationChain(messages, messages.get(next.uuid)!)
      expect(chain.map(row => row.uuid)).toEqual([boundary, summary, first.uuid, second.uuid, b.uuid, a.uuid, next.uuid])
      expect(messages.has(abandoned.uuid)).toBe(false)
      expect(messages.has(prompt.uuid)).toBe(false)
      expect(messages.get(first.uuid)).not.toHaveProperty('message.usage')
      expect(messages.get(second.uuid)).toMatchObject({
        message: { usage: { input_tokens: 0, output_tokens: 0, future_counter: 42 } },
      })
      expect(normalizeMessagesForAPI(chain).map(row => row.message.content)).toEqual([
        'summary', [call('a'), call('b')], [result('b'), result('a')], next.message.content,
      ])
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    })

    it('retains interleaved calls and their Read document across progress with either byte filter setting', async () => {
      const prompt = user(null, 'read files')
      const abandoned = user(prompt.uuid, 'x'.repeat(SKIP_PRECOMPACT_THRESHOLD))
      const timestamp = '2023-11-14T22:13:20.002Z'
      const first = { ...request(prompt.uuid, 'a', 'c'), timestamp }
      const peer = { ...request(prompt.uuid, 'peer'), timestamp }
      const peerResult = results(peer.uuid, 'peer')
      const progress = { type: 'progress', uuid: crypto.randomUUID(), parentUuid: first.uuid }
      const a = results(progress.uuid, 'a')
      const second = request(a.uuid, 'b')
      const b = results(second.uuid, 'b')
      const document = {
        parentUuid: b.uuid, uuid: crypto.randomUUID(), type: 'user', isMeta: true,
        message: { role: 'user', content: [{ type: 'document', source: {
          type: 'base64', media_type: 'application/pdf', data: 'JVBERg==',
        } }] },
      }
      const c = results(first.uuid, 'c')
      const next = answer(c.uuid)
      const { file, bytes } = await fixture([
        prompt, abandoned, first, peer, peerResult, progress, a, second, b, document,
        { ...document, uuid: crypto.randomUUID(), sourceToolUseID: 'c' },
        { ...document, uuid: crypto.randomUUID(), isSidechain: true },
        { ...user(b.uuid, 'unrelated'), isMeta: true },
        c, { ...next, metadata: { isSidechain: true } },
      ])
      for (const keepAllLeaves of [true, false]) {
        const { messages } = await loadTranscriptFile(file, { keepAllLeaves })
        expect(messages.has(abandoned.uuid)).toBe(keepAllLeaves)
        const chain = buildConversationChain(messages, messages.get(next.uuid)!)
        expect(chain.map(row => row.uuid)).toEqual([
          prompt.uuid, first.uuid, peer.uuid, second.uuid, peerResult.uuid,
          a.uuid, b.uuid, document.uuid, c.uuid, next.uuid,
        ])
      }
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    })

    it.each([true, false])('fills only missing results for legacy calls without response IDs (timestamps=%p)', async timestamps => {
      const tools = request(null, 'a', 'b', 'c')
      const a = results(tools.uuid, 'other', 'a', 'c')
      const b = results(tools.uuid, 'b')
      const selected = results(tools.uuid, 'c')
      const rows = [
        { ...tools, message: { ...tools.message, id: undefined } },
        { ...results(tools.uuid, 'a'), sessionId: crypto.randomUUID() },
        { ...results(tools.uuid, 'a'), isSidechain: true },
        results(tools.uuid, 'c'), a, results(tools.uuid, 'a'), b, selected,
      ]
      const { file, bytes } = await fixture(timestamps ? rows : rows.map(row => ({ ...row, timestamp: undefined })))
      const { messages } = await loadTranscriptFile(file)
      const chain = buildConversationChain(messages, messages.get(selected.uuid)!)
      expect(chain.map(row => row.uuid)).toEqual([tools.uuid, a.uuid, b.uuid, selected.uuid])
      expect(normalizeMessagesForAPI(chain).at(-1)?.message.content).toEqual([result('a'), result('b'), result('c')])
      expect(messages.get(a.uuid)).toMatchObject(a)
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    })

    it.each(['both', 'head', 'tail'])('keeps the original chain for missing compact segment endpoints (%s)', async missing => {
      const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
      const prompt = user(null, 'before')
      const reply = answer(prompt.uuid)
      const boundary = crypto.randomUUID()
      const preservedSegment = missing === 'both' ? {} : {
        anchorUuid: boundary,
        ...(missing === 'head' ? { tailUuid: reply.uuid } : { headUuid: reply.uuid }),
      }
      const { file, bytes } = await fixture([
        prompt, reply,
        {
          parentUuid: null, uuid: boundary, type: 'system', subtype: 'compact_boundary',
          compactMetadata: { trigger: 'auto', preTokens: 1000, preservedSegment },
        },
      ])
      const { messages, leafUuids } = await loadTranscriptFile(file)
      expect(messages.get(reply.uuid)?.parentUuid).toBe(prompt.uuid)
      expect(leafUuids).toEqual(new Set([reply.uuid]))
      const log = await loadTranscriptFromFile(file)
      expect(log.leafUuid).toBe(reply.uuid)
      const resumed = await loadMessagesFromJsonlPath(file)
      for (const history of [log, resumed]) {
        expect(history.messages.map(row => row.uuid)).toEqual([prompt.uuid, reply.uuid])
      }
      expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    })

    it.each(['missing', 'pruned', 'self'])('keeps pre-compact history for a %s anchor', async kind => {
      const prompt = user(null, 'read')
      const reply = answer(prompt.uuid)
      const anchorUuid = kind === 'missing' ? crypto.randomUUID() : kind === 'pruned' ? prompt.uuid : reply.uuid
      const { file } = await fixture([
        prompt, reply,
        {
          parentUuid: null, uuid: crypto.randomUUID(), type: 'system', subtype: 'compact_boundary',
          compactMetadata: { preservedSegment: { headUuid: reply.uuid, tailUuid: reply.uuid, anchorUuid } },
        },
      ])
      const { messages } = await loadTranscriptFile(file)
      expect(buildConversationChain(messages, messages.get(reply.uuid)!).map(row => row.uuid)).toEqual([prompt.uuid, reply.uuid])
    })
  })

  it('terminates a cyclic chain of removed parents at the surviving boundary', async () => {
    const transcriptPath = path.join(tmpDir, 'cyclic-snip.jsonl')
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    const boundary = crypto.randomUUID()
    const leaf = crypto.randomUUID()
    const rows = [
      { type: 'user', uuid: first, parentUuid: second, message: { role: 'user', content: 'first' } },
      { type: 'user', uuid: second, parentUuid: first, message: { role: 'user', content: 'second' } },
      { type: 'system', uuid: boundary, parentUuid: second, snipMetadata: { removedUuids: [first, second] } },
      { type: 'user', uuid: leaf, parentUuid: boundary, message: { role: 'user', content: 'continue' } },
    ]
    const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    await fs.writeFile(transcriptPath, bytes)
    const { messages } = await loadTranscriptFile(transcriptPath)
    expect(messages.get(boundary)?.parentUuid).toBeNull()
    expect(buildConversationChain(messages, messages.get(leaf)!).map(m => m.uuid)).toEqual([boundary, leaf])
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(bytes)
  })

  const keptUuid = 'cccccccc-1111-4111-8111-cccccccccccc'
  const system = { type: 'system' }
  it.each([
    { kind: 'an object', row: system, root: keptUuid, removedUuids: { 0: keptUuid, length: 1 } },
    // A string was iterated character by character, matching short legacy IDs.
    { kind: 'a string', row: system, root: 'x', removedUuids: 'xyz' },
    { kind: 'a non-string element', row: system, root: keptUuid, removedUuids: [keptUuid, null] },
    { kind: 'a malformed UUID', row: system, root: keptUuid, removedUuids: [keptUuid, 'not-a-uuid'] },
    {
      kind: 'a user message extension',
      row: { type: 'user', message: { role: 'user', content: 'also keep' } },
      root: keptUuid,
      removedUuids: [keptUuid],
    },
  ])('ignores $kind in legacy JSONL removal data but replays a valid snip', async fixture => {
    const { root, removedUuids } = fixture
    const sessionId = crypto.randomUUID()
    const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`)
    const preserved = crypto.randomUUID()
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    const boundary = crypto.randomUUID()
    const leaf = crypto.randomUUID()
    const rows = [
      { type: 'user', uuid: root, parentUuid: null, message: { role: 'user', content: 'keep' } },
      { ...fixture.row, uuid: preserved, parentUuid: root, snipMetadata: { removedUuids } },
      { type: 'user', uuid: first, parentUuid: preserved, message: { role: 'user', content: 'remove A' } },
      { type: 'user', uuid: second, parentUuid: first, message: { role: 'user', content: 'remove B' } },
      {
        type: 'system', uuid: boundary, parentUuid: second, futureField: 'retained',
        snipMetadata: { removedUuids: [first, second], futureMetadata: 42 },
      },
      { type: 'user', uuid: leaf, parentUuid: boundary, message: { role: 'user', content: 'continue' } },
    ]
    const legacy = rows.map((row, index) => JSON.stringify({
      sessionId, cwd: tmpDir, userType: 'external', version: '1.0.0', isSidechain: false,
      timestamp: new Date(1_700_000_000_000 + index).toISOString(), ...row,
    })).join('\n') + '\n'
    await fs.writeFile(transcriptPath, legacy)

    const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
    const resumed = await loadMessagesFromJsonlPath(transcriptPath)
    expect(resumed.messages).toHaveLength(4)
    expect(resumed.messages).toMatchObject([
      { uuid: root },
      { uuid: preserved, snipMetadata: { removedUuids } },
      { uuid: boundary },
      { uuid: leaf },
    ])

    const { messages } = await loadTranscriptFile(transcriptPath)
    expect(messages.size).toBe(4)
    expect(messages.has(first)).toBe(false)
    expect(messages.has(second)).toBe(false)
    expect(messages.get(boundary)).toMatchObject({
      parentUuid: preserved, futureField: 'retained',
      snipMetadata: { removedUuids: [first, second], futureMetadata: 42 },
    })
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(legacy)
  })

  it('restores only editable queue items and records each operation in the session', async () => {
    const transcriptPath = getTranscriptPathForSession(getSessionId())
    resetCommandQueue()
    try {
      await recordTranscript([createUserMessage({ content: 'start queue' })])
      enqueue({ mode: 'task-notification', value: 'notification' })
      enqueue({ mode: 'prompt', value: 'hidden', isMeta: true })
      enqueue({ mode: 'prompt', value: 'draft' })

      const restored = popAllEditable('', 0)
      expect(restored).toEqual({ text: 'draft', cursorOffset: 5, images: [] })
      expect(popAllEditable('', 0)).toBeUndefined()
      expect(getCommandQueue().map(command => command.value)).toEqual(['notification', 'hidden'])
      expect(dequeue()?.value).toBe('notification')
      remove(getCommandQueue())
      await flushSessionStorage()

      const entries = (await fs.readFile(transcriptPath, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
        .filter(entry => entry.type === 'queue-operation')
      expect(entries.map(entry => [entry.operation, entry.content])).toEqual([
        ['enqueue', 'notification'],
        ['enqueue', 'hidden'],
        ['enqueue', 'draft'],
        ['popAll', 'draft'],
        ['dequeue', undefined],
        ['remove', undefined],
      ])
      for (const entry of entries) {
        expect(entry.sessionId).toBe(getSessionId())
        expect(new Date(entry.timestamp).toISOString()).toBe(entry.timestamp)
      }
    } finally {
      resetCommandQueue()
      await flushSessionStorage()
    }
  })

  it('does not advance the cursor for an empty queued item', async () => {
    resetCommandQueue()
    try {
      enqueue({ mode: 'prompt', value: '' })
      enqueue({ mode: 'bash', value: 'echo' })
      expect(popAllEditable('text', 1)).toEqual({ text: 'echo\ntext', cursorOffset: 6, images: [] })
    } finally {
      resetCommandQueue()
      await flushSessionStorage()
    }
  })

  it('drains writes that are queued by pending operations during flush', async () => {
    const transcriptPath = path.join(tmpDir, 'late-enqueue.jsonl')
    const entry: CustomTitleMessage = {
      type: 'custom-title',
      customTitle: 'late enqueue',
      sessionId: '11111111-1111-4111-8111-111111111111',
    }
    const writePromise = enqueueSessionEntryAfterPendingForTesting(
      transcriptPath,
      entry,
      10,
    )

    await flushSessionStorage()
    await writePromise

    const content = await fs.readFile(transcriptPath, 'utf-8')
    expect(content).toContain('"customTitle":"late enqueue"')
  })
})
