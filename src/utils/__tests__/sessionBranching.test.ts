import { describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import { mkdtemp, open, readFile, readdir, rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { switchSession } from '../../bootstrap/state.js'
import { asSessionId } from '../../types/ids.js'
import type { SerializedMessage } from '../../types/logs.js'
import { parseJSONL } from '../json.js'
import { createAssistantMessage } from '../messages.js'
import { createSessionBranch, deriveFirstPrompt, getUniqueForkName, SessionBranchingError } from '../sessionBranching.js'
import { loadTranscriptFromFile } from '../sessionStorage.js'
import { parseSessionIdentifier } from '../sessionUrl.js'
import { validateUuid } from '../uuid.js'

function messageId(row: { uuid: string }): string {
  return row.uuid
}

function message(uuid: string, parentUuid: string | null, type = 'user') {
  return { type, uuid, parentUuid, message: { role: type, content: uuid } }
}

async function withTranscript(
  rows: object[],
  run: (source: { sourceSessionId: string; sourceTranscriptPath: string; sourceWorkDir: string }) => Promise<void>,
) {
  const cwd = await mkdtemp(join(tmpdir(), 'branch-history-'))
  const sourceSessionId = crypto.randomUUID()
  const sourceTranscriptPath = join(cwd, sourceSessionId + '.jsonl')
  try {
    const transcript = rows.map((row, index) => JSON.stringify({
      cwd, sessionId: sourceSessionId, isSidechain: false,
      timestamp: new Date(1_700_000_000_000 + index).toISOString(), ...row,
    }) + '\n').join('')
    await writeFile(sourceTranscriptPath, transcript)
    await run({ sourceSessionId, sourceTranscriptPath, sourceWorkDir: cwd })
    expect(await readFile(sourceTranscriptPath, 'utf8')).toBe(transcript)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function trackReads(path: string) {
  const file = await open(path, 'r')
  const prototype = Object.getPrototypeOf(file) as {
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  }
  await file.close()
  const whole = spyOn(fs, 'readFile')
  const ranges = spyOn(prototype, 'read')
  return {
    whole,
    rangeBytes: () => ranges.mock.calls.reduce((total, call) => total + call[2], 0),
    largestRead: () => ranges.mock.calls.reduce((largest, call) => Math.max(largest, call[2]), 0),
    restore() {
      ranges.mockRestore()
      whole.mockRestore()
    },
  }
}

describe('sessionBranching', () => {
  const coldResume = 'resumes a mixed CLI fork by path and ID in a fresh process'
  it(coldResume, async () => {
    if (process.env.SESSION_BRANCH_RESUME_ID) {
      const forkId = validateUuid(process.env.SESSION_BRANCH_RESUME_ID)
      if (!forkId) throw new Error('Expected a valid fork session ID')
      const { loadConversationForResume } = await import('../conversationRecovery.js')
      const parsed = parseSessionIdentifier(join(process.cwd(), forkId + '.jsonl'))!
      const byPath = await loadConversationForResume(parsed.sessionId, parsed.jsonlFile!)
      switchSession(asSessionId(forkId), process.cwd())
      const byId = await loadConversationForResume(forkId, undefined)
      for (const restored of [byPath, byId]) {
        expect(restored?.sessionId).toBe(forkId)
        expect(restored?.messages.map(messageId)).toEqual(['root', 'leaf'])
        expect(restored?.mode).toBe('normal')
      }
      return
    }

    const parentId = crypto.randomUUID()
    await withTranscript([
      { ...message('root', null), sessionId: parentId },
      { ...createAssistantMessage({ content: 'reply' }), uuid: 'leaf', parentUuid: 'root' },
      { type: 'mode', mode: 'coordinator' },
      { type: 'mode', mode: 'normal' },
      { type: 'mode', mode: 'coordinator', sessionId: parentId },
    ], async source => {
      const fork = await createSessionBranch(source)
      const before = await readFile(fork.forkPath, 'utf8')
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', 'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), '-t', coldResume, import.meta.path,
      ], {
        cwd: source.sourceWorkDir,
        env: createSandboxedTestEnvironment(source.sourceWorkDir, {
          SESSION_BRANCH_RESUME_ID: fork.sessionId,
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
      expect(await readFile(fork.forkPath, 'utf8')).toBe(before)
    })
  }, 20_000)

  for (const targetMessageId of [undefined, 'target']) {
    const kind = targetMessageId ? 'selected' : 'ordinary'
    it.each([
      { modes: [], expected: undefined },
      { modes: ['normal', 'coordinator'], expected: 'coordinator' },
      { modes: ['coordinator', 'future-mode'], expected: undefined },
    ] as const)(`copies only owned mode records into ${kind} forks %j`, async ({ modes, expected }) => {
      const { loadMessagesFromJsonlPath } = await import('../conversationRecovery.js')
      await withTranscript([
        { ...message('legacy', null), sessionId: undefined, permissionMode: 'plan' },
        ...modes.map(mode => ({ type: 'mode', mode, extension: 'keep' })),
        { type: 'mode', mode: 'normal', sessionId: crypto.randomUUID() },
        { type: 'mode', mode: 'normal', isSidechain: true },
        { type: 'mode', mode: 'normal', sessionId: undefined },
        message('target', 'legacy', 'assistant'),
        ...(targetMessageId ? [{ type: 'mode', mode: 'normal' }] : []),
      ], async source => {
        const fork = await createSessionBranch({ ...source, targetMessageId })
        const rows = parseJSONL<Record<string, unknown>>(await readFile(fork.forkPath))
        const saved = rows.filter(row => row.type === 'mode')
        expect(saved.map(row => [row.sessionId, row.mode, row.extension]))
          .toEqual(modes.map(mode => [fork.sessionId, mode, 'keep']))
        const restored = await loadMessagesFromJsonlPath(fork.forkPath)
        expect(restored.sessionId).toBe(fork.sessionId)
        expect(restored.messages.map(messageId)).toEqual(['legacy', 'target'])
        expect(restored.mode).toBe(expected)
      })
    })
  }

  it('keeps the latest leaf for CLI forks and the original record for an earlier explicit target', async () => {
    const root = message('root', null)
    await withTranscript([
      root, message('target', 'root', 'assistant'),
      { ...root, message: { role: 'user', content: 'later version' } },
      message('latest', 'root', 'assistant'),
    ], async source => {
      const latest = await createSessionBranch(source)
      expect(latest.serializedMessages.map(messageId)).toEqual(['root', 'latest'])
      const selected = await createSessionBranch({ ...source, targetMessageId: 'target' })
      expect(selected.serializedMessages[0]).toMatchObject({ message: root.message })
    })
  })

  for (const anchorUuid of ['boundary', 'summary']) {
    it('restores an earlier segment anchored at the ' + anchorUuid + ' before a later compact', async () => {
      const boundary = {
        type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null,
        compactMetadata: { preservedSegment: { headUuid: 'kept', tailUuid: 'reply', anchorUuid } },
      }
      await withTranscript([
        message('old', null), message('kept', 'old'),
        { ...message('reply', 'kept', 'assistant'), message: {
          role: 'assistant', content: 'reply', usage: { input_tokens: 190000, output_tokens: 100 },
        } },
        boundary, { ...message('summary', 'boundary'), isCompactSummary: true },
        message('target', 'summary', 'assistant'),
        { ...boundary, uuid: 'future', compactMetadata: {} }, message('new summary', 'future'),
      ], async source => {
        const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
        const log = await loadTranscriptFromFile(child.forkPath)
        expect(log.messages.map(messageId)).toEqual(anchorUuid === 'boundary'
          ? ['boundary', 'kept', 'reply', 'summary', 'target']
          : ['boundary', 'summary', 'kept', 'reply', 'target'])
        expect(log.messages.find(row => messageId(row) === 'reply')).toMatchObject({
          message: { usage: { input_tokens: 0, output_tokens: 0 } },
        })
        const nested = await createSessionBranch({
          sourceSessionId: child.sessionId,
          sourceTranscriptPath: child.forkPath,
          targetMessageId: 'kept',
        })
        const earlier = await loadTranscriptFromFile(nested.forkPath)
        expect(earlier.messages.map(messageId)).toEqual(anchorUuid === 'boundary'
          ? ['boundary', 'kept']
          : ['boundary', 'summary', 'kept'])
        expect(await readFile(nested.forkPath, 'utf8')).not.toContain('"tailUuid":"reply"')
      })
    })
  }

  it('keeps the completed summary but drops splice references beyond a cut at the summary itself', async () => {
    await withTranscript([
      message('old', null), message('kept', 'old'),
      {
        type: 'system', uuid: 'boundary', subtype: 'compact_boundary', parentUuid: null,
        compactMetadata: { trigger: 'auto', preservedSegment: { headUuid: 'kept', tailUuid: 'kept', anchorUuid: 'summary' } },
      },
      { ...message('summary', 'boundary'), isCompactSummary: true }, message('more', 'kept'),
    ], async source => {
      const fork = await createSessionBranch({ ...source, targetMessageId: 'summary' })
      const log = await loadTranscriptFromFile(fork.forkPath)
      expect(log.messages.map(messageId)).toEqual(['boundary', 'summary'])
      const [boundary] = log.messages
      expect(boundary).toMatchObject({ compactMetadata: { trigger: 'auto' } })
      expect(boundary).not.toHaveProperty('compactMetadata.preservedSegment')
    })
  })

  it('applies only snips completed at the target and bridges consecutive legacy progress records', async () => {
    const removed = crypto.randomUUID()
    const kept = crypto.randomUUID()
    const snip = (uuid: string, parentUuid: string, removedUuids: string[]) => ({
      type: 'system', uuid, parentUuid, snipMetadata: { removedUuids },
    })
    await withTranscript([
      message('root', null), message(removed, 'root'), message(kept, removed),
      snip('before', kept, [removed]),
      { type: 'progress', uuid: 'p1', parentUuid: 'before' },
      { type: 'progress', uuid: 'p2', parentUuid: 'p1' },
      message('target', 'p2', 'assistant'), snip('later', 'target', [kept]),
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', kept, 'before', 'target'])
    })
  })

  it('does not recover a sibling through a tool group removed by a completed snip', async () => {
    const removed = crypto.randomUUID()
    const assistant = (uuid: string, parentUuid: string) => ({
      ...message(uuid, parentUuid, 'assistant'), message: { role: 'assistant', id: 'group', content: uuid },
    })
    await withTranscript([
      message('root', null), assistant(removed, 'root'), assistant('sibling', removed),
      { type: 'system', uuid: 'before', parentUuid: removed, snipMetadata: { removedUuids: [removed] } },
      message('target', 'before'),
    ], async source => {
      const original = await loadTranscriptFromFile(source.sourceTranscriptPath)
      expect(original.messages.map(messageId)).toEqual(['root', 'before', 'target'])
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', 'before', 'target'])
    })
  })

  it.each(['system', 'user'])('ignores invalid snip metadata on a %s row in both resume and branch', async type => {
    const kept = crypto.randomUUID()
    const removedUuids = type === 'system' ? [kept, 'not-a-uuid'] : [kept]
    await withTranscript([
      message(kept, null),
      { ...message('before', kept, type), snipMetadata: { removedUuids } },
      message('target', 'before', 'assistant'),
    ], async source => {
      const original = await loadTranscriptFromFile(source.sourceTranscriptPath)
      expect(original.messages.map(messageId)).toEqual([kept, 'before', 'target'])
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual([kept, 'before', 'target'])
    })
  })

  it('recovers parallel tools and only the replacements recorded for their results at the cutoff', async () => {
    const tool = (uuid: string, parentUuid: string) => ({
      type: 'assistant', uuid, parentUuid,
      message: { role: 'assistant', id: 'parallel', content: [{ type: 'tool_use', id: uuid }] },
    })
    const result = (toolId: string) => ({
      type: 'user', uuid: 'result-' + toolId, parentUuid: toolId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: toolId }] },
    })
    const replacement = { kind: 'tool-result' as const, toolUseId: 'a', replacement: 'preview' }
    await withTranscript([
      message('root', null), tool('a', 'root'), tool('b', 'a'), result('b'), result('a'),
      { type: 'content-replacement', replacements: [replacement] },
      tool('future', 'b'), result('future'),
      { type: 'content-replacement', replacements: [{ ...replacement, replacement: 'later' }] },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'result-a' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', 'a', 'b', 'result-b', 'result-a'])
      expect(log.contentReplacements).toEqual([replacement])
    })
  })

  it.each([false, true])('keeps interleaved tool blocks across an explicit fork (compacted=%p)', async compacted => {
    const call = (id: string) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: id } })
    const result = (id: string, parentUuid: string) => ({
      type: 'user', uuid: 'result-' + id, parentUuid,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: id }] },
    })
    const first = {
      type: 'assistant', uuid: 'first', parentUuid: 'root',
      message: { role: 'assistant', id: 'stream', content: [call('a'), call('c')] },
    }
    const second = {
      type: 'assistant', uuid: 'second', parentUuid: 'result-a',
      message: { role: 'assistant', id: 'stream', content: [call('b')], usage: { input_tokens: 180000 } },
    }
    const boundary = {
      type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null,
      compactMetadata: { preservedSegment: { headUuid: 'first', tailUuid: 'result-c', anchorUuid: 'summary' } },
    }
    await withTranscript([
      message('root', null), first,
      { type: 'progress', uuid: 'progress', parentUuid: 'first' },
      result('a', 'progress'),
      { ...second, uuid: 'retry', requestId: 'unrelated' },
      second, result('b', 'second'), result('c', 'first'),
      ...(compacted ? [boundary, message('summary', 'boundary')] : []),
      message('target', compacted ? 'summary' : 'result-c', 'assistant'),
      message('future', 'target'),
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const expected = [
        ...(compacted ? ['boundary', 'summary'] : ['root']),
        'first', 'second', 'result-a', 'result-b', 'result-c', 'target',
      ]
      expect(child.serializedMessages.map(messageId)).toEqual(expected)
      const reopened = await loadTranscriptFromFile(child.forkPath)
      expect(reopened.messages.map(messageId)).toEqual(expected)
      expect(reopened.messages.find(row => messageId(row) === 'second')).toMatchObject({
        message: { usage: { input_tokens: compacted ? 0 : 180000 } },
      })
    })
  })

  it('keeps an unrelated root with a reused provider message id out of parallel recovery', async () => {
    const reply = (uuid: string, parentUuid: string) => ({
      ...message(uuid, parentUuid, 'assistant'),
      message: { role: 'assistant', id: 'reused', content: uuid },
    })
    await withTranscript([
      message('other', null), reply('other-reply', 'other'),
      message('root', null), reply('answer', 'root'), message('target', 'answer'),
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', 'answer', 'target'])
    })
  })

  it('preserves the selected snapshots and session settings without inheriting later launch metadata', async () => {
    const snapshot = { type: 'file-history-snapshot', messageId: 'root', snapshot: { messageId: 'root' } }
    const attribution = { type: 'attribution-snapshot', messageId: 'root', fileStates: {} }
    await withTranscript([
      { type: 'mode', mode: 'plan' }, snapshot, attribution,
      message('root', null), message('target', 'root', 'assistant'),
      { type: 'session-meta', workDir: '/future', runtimeModelId: 'future' },
      { type: 'mode', mode: 'future' }, { type: 'pr-link', prNumber: 999 },
      { ...snapshot, isSnapshotUpdate: true, version: 'future' }, { ...attribution, surface: 'future' },
      { type: 'worktree-state', worktreeSession: { worktreeName: 'future' } },
    ], async source => {
      const child = await createSessionBranch({
        ...source, targetMessageId: 'target', sourceWorkDir: '/future',
        sourceRepository: { branch: 'future' },
        sourceWorktreeSession: { worktreeName: 'future', worktreePath: '/future', originalCwd: '/future', sessionId: source.sourceSessionId },
      })
      const text = await readFile(child.forkPath, 'utf8')
      expect(text).not.toContain('future')
      expect(text).not.toContain('pr-link')
      expect(child.workDir).toBe(source.sourceWorkDir)
      const log = await loadTranscriptFromFile(child.forkPath)
      expect<Array<{ messageId: string }> | undefined>(log.fileHistorySnapshots).toEqual([snapshot.snapshot])
      expect(log.attributionSnapshots).toMatchObject([attribution])
      expect(text).toContain('"mode":"plan"')
      const nested = await createSessionBranch({
        sourceSessionId: child.sessionId, sourceTranscriptPath: child.forkPath, targetMessageId: 'root',
      })
      const reopened = await loadTranscriptFromFile(nested.forkPath)
      expect<Array<{ messageId: string }> | undefined>(reopened.fileHistorySnapshots).toEqual([snapshot.snapshot])
      expect(reopened.attributionSnapshots).toMatchObject([attribution])
    })
  })

  it('preserves the order of settings and tool replacements for a second historical fork', async () => {
    const change = { kind: 'tool-result' as const, toolUseId: 'read', replacement: 'preview' }
    await withTranscript([
      { type: 'session-meta', runtimeModelId: 'first' },
      message('root', null),
      { type: 'assistant', uuid: 'call', parentUuid: 'root',
        message: { role: 'assistant', id: 'request', content: [{ type: 'tool_use', id: 'read' }] } },
      { type: 'user', uuid: 'result', parentUuid: 'call',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: 'data' }] } },
      { type: 'content-replacement', replacements: [change] },
      message('answer', 'result', 'assistant'),
      { type: 'session-meta', runtimeModelId: 'later' }, message('end', 'answer'),
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'end' })
      const earlier = await createSessionBranch({
        sourceSessionId: child.sessionId, sourceTranscriptPath: child.forkPath, targetMessageId: 'answer',
      })
      const text = await readFile(earlier.forkPath, 'utf8')
      expect(text).toContain('"runtimeModelId":"first"')
      expect(text).not.toContain('"runtimeModelId":"later"')
      expect((await loadTranscriptFromFile(earlier.forkPath)).contentReplacements).toEqual([change])
    })
  })

  it('keeps a worktree exit and rejects a broken retained segment before creating any file', async () => {
    await withTranscript([
      { type: 'worktree-state', worktreeSession: { worktreeName: 'old', worktreePath: '/old' } },
      { type: 'worktree-state', worktreeSession: null },
      message('first', null),
      { type: 'system', uuid: 'boundary', subtype: 'compact_boundary', parentUuid: null,
        compactMetadata: { preservedSegment: { headUuid: 'first', tailUuid: 'missing', anchorUuid: 'boundary' } } },
      message('last', 'boundary'),
    ], async source => {
      await expect(createSessionBranch({ ...source, targetMessageId: 'last' }))
        .rejects.toMatchObject({ code: 'INVALID_TARGET' })
      expect(await readdir(source.sourceWorkDir)).toEqual([source.sourceSessionId + '.jsonl'])
      const earlier = await createSessionBranch({ ...source, targetMessageId: 'first' })
      const log = await loadTranscriptFromFile(earlier.forkPath)
      expect(log.worktreeSession).toBeNull()
    })
  })

  it('keeps the earlier directory when branching again before a legacy worktree entry', async () => {
    await withTranscript([
      { ...message('start', null), cwd: '/repo' },
      { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' } },
      { ...message('inside', 'start', 'assistant'), cwd: '/tree' },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'inside' })
      expect(child.workDir).toBe('/tree')
      const earlier = await createSessionBranch({
        sourceSessionId: child.sessionId, sourceTranscriptPath: child.forkPath, targetMessageId: 'start',
      })
      expect(earlier.workDir).toBe('/repo')
      expect(await readFile(earlier.forkPath, 'utf8')).not.toContain('/tree')
    })
  })

  it('keeps an explicit caller directory for old internal branches without a recorded cwd', async () => {
    await withTranscript([
      { ...message('old', null), cwd: undefined },
      { ...message('selected', 'old', 'assistant'), cwd: undefined },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'selected' })
      expect(child.workDir).toBe(source.sourceWorkDir)
      const saved = (await readFile(child.forkPath, 'utf8')).trim().split('\n').map(row => JSON.parse(row))
      expect(saved).toContainEqual(expect.objectContaining({ type: 'session-meta', workDir: source.sourceWorkDir }))
      expect((await createSessionBranch(source)).workDir).toBe(source.sourceWorkDir)
    })
  })

  it('keeps a known launch directory for an internal worktree fork that has not moved into the checkout', async () => {
    const tree = { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' }
    await withTranscript([
      { type: 'session-meta', workDir: '/repo', repository: { worktree: true, repoRoot: '/repo' } },
      { type: 'worktree-state', worktreeSession: tree },
      { ...message('selected', null), cwd: '/repo' },
    ], async source => {
      const child = await createSessionBranch({
        ...source, targetMessageId: 'selected', sourceWorkDir: '/repo',
        sourceWorktreeSession: { ...tree, sessionId: source.sourceSessionId },
      })
      expect(child.workDir).toBe('/repo')
      expect((await loadTranscriptFromFile(child.forkPath)).worktreeSession).toMatchObject({ worktreePath: '/tree' })
    })
  })

  it('does not carry a compacted checkout cwd past its exit when the target has no directory', async () => {
    await withTranscript([
      { ...message('old', null), cwd: '/tree/nested' },
      { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, logicalParentUuid: 'old', cwd: undefined },
      { ...message('summary', 'boundary'), cwd: '/tree/nested', isCompactSummary: true },
      { type: 'worktree-state', worktreeSession: null },
      { ...message('selected', 'summary', 'assistant'), cwd: undefined },
      { type: 'session-meta', workDir: '/future' },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'selected', sourceWorkDir: '/future' })
      expect(child.workDir).toBe('/repo')
      expect((await loadTranscriptFromFile(child.forkPath)).worktreeSession).toBeNull()
    })
  })

  it('uses the recorded return subdirectory after a legacy worktree exit', async () => {
    await withTranscript([
      { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' } },
      { ...message('inside', null), cwd: '/tree' },
      { type: 'worktree-state', worktreeSession: null },
      { ...message('outside', 'inside'), cwd: '/repo/app' },
      { ...message('selected', 'outside', 'assistant'), cwd: undefined },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'selected' })
      expect(child.workDir).toBe('/repo/app')
      expect((await loadTranscriptFromFile(child.forkPath)).worktreeSession).toBeNull()
    })
  })

  it('does not infer a compacted directory from a turn already removed by a snip', async () => {
    const removed = crypto.randomUUID()
    await withTranscript([
      { ...message(removed, null), cwd: '/discarded' },
      { type: 'system', uuid: 'snip', parentUuid: removed, cwd: undefined, snipMetadata: { removedUuids: [removed] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, logicalParentUuid: 'snip', cwd: undefined },
      { ...message('summary', 'boundary'), isCompactSummary: true, cwd: undefined },
    ], async ({ sourceSessionId, sourceTranscriptPath, sourceWorkDir }) => {
      await expect(createSessionBranch({ sourceSessionId, sourceTranscriptPath, targetMessageId: 'summary' }))
        .rejects.toMatchObject({ code: 'INVALID_TARGET' })
      expect(await readdir(sourceWorkDir)).toEqual([sourceSessionId + '.jsonl'])
    })
  })

  it('rejects an explicit cut without any usable directory before creating a file', async () => {
    await withTranscript([
      { ...message('selected', null), cwd: undefined },
      { type: 'session-meta', workDir: '/future' },
    ], async source => {
      await expect(createSessionBranch({ ...source, targetMessageId: 'selected', sourceWorkDir: '/future' }))
        .rejects.toMatchObject({ code: 'INVALID_TARGET' })
      expect(await readdir(source.sourceWorkDir)).toEqual([source.sourceSessionId + '.jsonl'])
    })
  })

  it('keeps the explicit project when a normal cwd changes after leaving a worktree', async () => {
    await withTranscript([
      { type: 'session-meta', workDir: '/repo/pkg' },
      { ...message('start', null), cwd: '/repo/pkg' },
      { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' } },
      { type: 'session-meta', workDir: '/tree' },
      { ...message('inside', 'start', 'assistant'), cwd: '/tree' },
      { type: 'worktree-state', worktreeSession: null },
      { ...message('outside', 'inside'), cwd: '/repo/pkg' },
      { ...message('selected', 'outside', 'assistant'), cwd: '/repo/pkg/src' },
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'selected' })
      expect(child.workDir).toBe('/repo/pkg')
      expect((await loadTranscriptFromFile(child.forkPath)).worktreeSession).toBeNull()
    })
  })

  it('reopens a default CLI fork outside the worktree after an explicit exit', async () => {
    await withTranscript([
      { type: 'session-meta', workDir: '/repo' },
      { ...message('start', null), cwd: '/repo' },
      { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: '/tree', originalCwd: '/repo' } },
      { type: 'session-meta', workDir: '/tree' },
      { ...message('inside', 'start', 'assistant'), cwd: '/tree' },
      { type: 'worktree-state', worktreeSession: null },
      { ...message('outside', 'inside'), cwd: '/repo' },
    ], async source => {
      const child = await createSessionBranch({ ...source, sourceWorkDir: '/repo' })
      const reopened = await loadTranscriptFromFile(child.forkPath)
      expect(reopened.worktreeSession).toBeNull()
      expect(child.workDir).toBe('/repo')
      expect(reopened.messages.map(messageId)).toEqual(['start', 'inside', 'outside'])
    })
  })

  it('rejects a later external binding even when selecting an earlier CLI message', async () => {
    await withTranscript([
      message('target', null),
      { type: 'session-meta', executionBinding: { schemaVersion: 1, driverId: 'antigravity-acp' } },
    ], async source => {
      await expect(createSessionBranch({ ...source, targetMessageId: 'target' }))
        .rejects.toMatchObject({ code: 'UNSUPPORTED_BINDING' })
      expect(await readdir(source.sourceWorkDir)).toEqual([source.sourceSessionId + '.jsonl'])
    })
  })

  it('reads the source once and only recent title bytes from large siblings for an early fork', async () => {
    const title = (customTitle: string) => ({ type: 'custom-title', customTitle })
    const large = { type: 'user', uuid: 'large', parentUuid: 'target', message: { role: 'user', content: 'x'.repeat(1024 * 1024) } }
    await withTranscript([
      message('root', null), { ...message('target', 'root', 'assistant'), extension: { keep: '中文' } },
      large, title('root (Branch)'),
    ], async source => {
      const peer = join(source.sourceWorkDir, 'sibling.jsonl')
      const body = JSON.stringify(large) + '\n' + JSON.stringify(title('root (Branch 2)')) + '\n'
      await writeFile(peer, body)
      const sourceBytes = (await fs.stat(source.sourceTranscriptPath)).size
      const reads = await trackReads(peer)
      try {
        const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
        expect(child.title).toBe('root (Branch 3)')
        expect(child.serializedMessages.map(messageId)).toEqual(['root', 'target'])
        expect(child.serializedMessages.at(-1)).toMatchObject({ extension: { keep: '中文' } })
        const fullBytes = reads.whole.mock.calls.reduce((total, [path]) =>
          total + (path === peer ? Buffer.byteLength(body) : path === source.sourceTranscriptPath ? sourceBytes : 0), 0)
        expect(fullBytes + reads.rangeBytes()).toBeLessThanOrEqual(sourceBytes + 64 * 1024)
      } finally {
        reads.restore()
      }
    })
  })

  it('bounds early fork reads across long records and preserves the full selected payload', async () => {
    const content = '文'.repeat(400_000)
    const selected = { ...message('target', null), message: { role: 'user', content }, extra: { keep: true } }
    const later = { ...message('later', 'target'), message: { role: 'user', content } }
    await withTranscript([
      selected, later, { type: 'session-meta', runtimeModelId: 'future' },
      { type: 'custom-title', customTitle: 'long (Branch)' },
    ], async source => {
      const sibling = join(source.sourceWorkDir, 'middle.jsonl')
      await writeFile(sibling, JSON.stringify(later) + '\n' +
        JSON.stringify({ type: 'custom-title', customTitle: 'long (Branch 2)' }) + '\n' + JSON.stringify(later))
      const reads = await trackReads(sibling)
      try {
        const child = await createSessionBranch({ ...source, targetMessageId: 'target', title: 'long' })
        expect(child.title).toBe('long (Branch 3)')
        expect(child.serializedMessages).toHaveLength(1)
        expect(child.serializedMessages[0]).toMatchObject({ message: { content }, extra: { keep: true } })
        expect(reads.whole).not.toHaveBeenCalled()
        expect(reads.largestRead()).toBeLessThanOrEqual(1024 * 1024)
        expect(reads.rangeBytes()).toBeGreaterThan(4 * 1024 * 1024)
      } finally {
        reads.restore()
      }
    })
  })

  it('keeps checking late bindings without treating a later replacement as adjacent', async () => {
    const result = {
      type: 'user', uuid: 'target', parentUuid: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: 'body' }] },
    }
    const future = {
      type: 'content-replacement',
      replacements: [{ kind: 'tool-result', toolUseId: 'read', replacement: 'later' }],
    }
    await withTranscript([
      result, message('unrelated', 'target', 'assistant'), future,
      { ...message('large', 'unrelated'), message: { role: 'user', content: 'x'.repeat(512 * 1024) } },
    ], async source => {
      const fork = () => createSessionBranch({ ...source, targetMessageId: 'target' })
      const child = await fork()
      expect(child.contentReplacementRecords).toEqual([])
      expect(await readFile(child.forkPath, 'utf8')).not.toContain('later')
      const length = (await fs.stat(source.sourceTranscriptPath)).size
      try {
        await fs.appendFile(source.sourceTranscriptPath, JSON.stringify({
          type: 'session-meta', executionBinding: { schemaVersion: 2, driverId: 'future' },
        }) + '\n')
        await expect(fork()).rejects.toMatchObject({ code: 'UNSUPPORTED_BINDING' })
        expect(await readdir(source.sourceWorkDir)).toHaveLength(2)
      } finally {
        await fs.truncate(source.sourceTranscriptPath, length)
      }
    })
  })

  it('reuses verified middle and missing titles, invalidating rewrites and explicit clears', async () => {
    const line = (customTitle: string) => JSON.stringify({ type: 'custom-title', customTitle }) + '\n'
    const body = JSON.stringify({ type: 'user', message: { content: '长'.repeat(32_768) } }) + '\n'
    await withTranscript([message('root', null)], async source => {
      const named = join(source.sourceWorkDir, 'legacy.jsonl')
      const other = join(source.sourceWorkDir, 'automatic.jsonl')
      await writeFile(named, body + line(' task (Branch) ') + body)
      await writeFile(other, body + JSON.stringify({ type: 'ai-title', aiTitle: 'task (Branch 2)' }) + '\n' + body)
      const name = () => getUniqueForkName('task', source.sourceWorkDir)
      expect(await name()).toBe('task (Branch 2)')
      const reads = await trackReads(named)
      try {
        expect(await name()).toBe('task (Branch 2)')
        expect(reads.whole).not.toHaveBeenCalled()
        expect(reads.rangeBytes()).toBeLessThan(64 * 1024)
      } finally {
        reads.restore()
      }
      const replacement = join(source.sourceWorkDir, 'replacement.tmp')
      await writeFile(replacement, body + line(' other(Branch) ') + body)
      await rename(replacement, named)
      expect(await name()).toBe('task (Branch)')
      await fs.appendFile(other, line('task (Branch)'))
      expect(await name()).toBe('task (Branch 2)')
      await fs.appendFile(other, line('') + body)
      expect(await name()).toBe('task (Branch)')
    })
  })

  it('removes a partially written fork and allows the same target to be retried', async () => {
    await withTranscript([message('target', null)], async source => {
      const file = await open(source.sourceTranscriptPath, 'r')
      const prototype: FileHandle = Object.getPrototypeOf(file)
      await file.close()
      let visible: string[] = []
      const write = spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle) {
        await this.write('partial')
        visible = (await readdir(source.sourceWorkDir)).filter(name => name.endsWith('.jsonl'))
        throw new Error('fixture write failure')
      })
      const fork = () => createSessionBranch({ ...source, targetMessageId: 'target' })
      try {
        await expect(fork()).rejects.toThrow('fixture write failure')
        expect(visible).toEqual([source.sourceSessionId + '.jsonl'])
        expect(await readdir(source.sourceWorkDir)).toEqual([source.sourceSessionId + '.jsonl'])
      } finally {
        write.mockRestore()
      }
      const child = await fork()
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['target'])
    })
  })

  it('does not publish a stale branch when a rewind replaces the source while writing', async () => {
    await withTranscript([message('root', null), message('target', 'root')], async source => {
      const file = await open(source.sourceTranscriptPath, 'r')
      const prototype: FileHandle = Object.getPrototypeOf(file)
      const original = prototype.writeFile
      await file.close()
      const before = await readFile(source.sourceTranscriptPath)
      const rewound = before.subarray(0, before.indexOf(10) + 1)
      const replacement = join(source.sourceWorkDir, 'rewound.tmp')
      await writeFile(replacement, rewound)
      const write = spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle, data, options) {
        await original.call(this, data, options)
        await rename(replacement, source.sourceTranscriptPath)
      })
      try {
        await expect(createSessionBranch({ ...source, targetMessageId: 'target' }))
          .rejects.toMatchObject({ code: 'SOURCE_CHANGED' })
        expect(await readdir(source.sourceWorkDir)).toEqual([source.sourceSessionId + '.jsonl'])
        expect(await readFile(source.sourceTranscriptPath)).toEqual(rewound)
      } finally {
        write.mockRestore()
        await writeFile(source.sourceTranscriptPath, before)
      }
    })
  })

  it('gives CLI forks an independent native session and refuses external or future bindings before writing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'session-branch-'))
    const sourceSessionId = crypto.randomUUID()
    const sourceTranscriptPath = join(cwd, sourceSessionId + '.jsonl')
    const turn = {
      type: 'user', sessionId: sourceSessionId, uuid: crypto.randomUUID(), parentUuid: null,
      timestamp: new Date().toISOString(), cwd, isSidechain: false, message: { role: 'user', content: 'Fork me' },
    }
    const cli = {
      schemaVersion: 1, driverId: 'legacy-echoflow-runtime', engineId: 'echoflow-agent', installationId: 'bundled',
      nativeSessionId: sourceSessionId, cwd, extension: { keep: true },
    }
    const fork = () => createSessionBranch({ sourceSessionId, sourceTranscriptPath })
    const seed = async (executionBinding: object) => {
      const meta = { type: 'session-meta', workDir: cwd, executionBinding }
      const text = JSON.stringify(meta) + '\n' + JSON.stringify(turn) + '\n'
      await writeFile(sourceTranscriptPath, text)
      return text
    }
    try {
      for (const binding of [{ ...cli, schemaVersion: 2 }, {
        ...cli, driverId: 'antigravity-acp', engineId: 'antigravity', installationId: 'system-agy',
      }]) {
        const before = await seed(binding)
        await expect(fork()).rejects.toMatchObject({ code: 'UNSUPPORTED_BINDING' })
        expect(await readdir(cwd)).toEqual([sourceSessionId + '.jsonl'])
        expect(await readFile(sourceTranscriptPath, 'utf8')).toBe(before)
      }
      const before = await seed(cli)
      const child = await fork()
      const records = (await readFile(child.forkPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(child.sessionId).not.toBe(sourceSessionId)
      expect(records.find(entry => entry.type === 'session-meta').executionBinding).toEqual({ ...cli, nativeSessionId: child.sessionId })
      expect(await readFile(sourceTranscriptPath, 'utf8')).toBe(before)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('derives a compact branch title from multiline user text', () => {
    const message = {
      type: 'user',
      uuid: crypto.randomUUID(),
      timestamp: '2026-01-01T00:00:00.000Z',
      sessionId: crypto.randomUUID(),
      cwd: tmpdir(),
      userType: 'external',
      version: '1.0.0',
      message: {
        role: 'user',
        content: '  first line\n\nsecond    line  ',
      },
    } satisfies SerializedMessage

    expect(deriveFirstPrompt(message)).toBe('first line second line')
  })

  it('keeps branching errors identifiable by code', () => {
    const error = new SessionBranchingError(
      'INVALID_TARGET',
      'targetMessageId must reference a main conversation message',
    )

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('SessionBranchingError')
    expect(error.code).toBe('INVALID_TARGET')
  })
})
