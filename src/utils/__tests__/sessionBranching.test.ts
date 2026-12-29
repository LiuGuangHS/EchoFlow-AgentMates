import { describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, open, readFile, readdir, rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SerializedMessage } from '../../types/logs.js'
import { createSessionBranch, deriveFirstPrompt, SessionBranchingError } from '../sessionBranching.js'
import { loadTranscriptFromFile } from '../sessionStorage.js'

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

describe('sessionBranching', () => {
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
    const snip = (uuid: string, parentUuid: string, removedUuids: string[]) => ({
      type: 'system', uuid, parentUuid, snipMetadata: { removedUuids },
    })
    await withTranscript([
      message('root', null), message('removed', 'root'), message('kept', 'removed'),
      snip('before', 'kept', ['removed']),
      { type: 'progress', uuid: 'p1', parentUuid: 'before' },
      { type: 'progress', uuid: 'p2', parentUuid: 'p1' },
      message('target', 'p2', 'assistant'), snip('later', 'target', ['kept']),
    ], async source => {
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', 'kept', 'before', 'target'])
    })
  })

  it('does not recover a sibling through a tool group removed by a completed snip', async () => {
    const assistant = (uuid: string, parentUuid: string) => ({
      ...message(uuid, parentUuid, 'assistant'), message: { role: 'assistant', id: 'group', content: uuid },
    })
    await withTranscript([
      message('root', null), assistant('removed', 'root'), assistant('sibling', 'removed'),
      { type: 'system', uuid: 'before', parentUuid: 'removed', snipMetadata: { removedUuids: ['removed'] } },
      message('target', 'before'),
    ], async source => {
      const original = await loadTranscriptFromFile(source.sourceTranscriptPath)
      expect(original.messages.map(messageId)).toEqual(['root', 'before', 'target'])
      const child = await createSessionBranch({ ...source, targetMessageId: 'target' })
      const log = await loadTranscriptFromFile(child.forkPath)
      expect(log.messages.map(messageId)).toEqual(['root', 'before', 'target'])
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
