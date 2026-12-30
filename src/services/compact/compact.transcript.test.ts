import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import type { Message } from '../../types/message.js'

const mode = process.env.COMPACT_TRANSCRIPT_FIXTURE
if (!mode) {
  // Bun resolves KAIROS and the optional transcript module at load time.
  test.each(['off', 'placeholder', 'marked', 'incomplete', 'implemented', 'load-error'])('compaction transcript %s', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'compact-transcript-'))
    try {
      const project = join(home, 'project')
      mkdirSync(project)
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'off' ? [] : ['--feature=KAIROS']),
        'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: project,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          COMPACT_TRANSCRIPT_FIXTURE: scenario,
          ANTHROPIC_API_KEY: 'offline-transcript-fixture',
          CLAUDE_CODE_OVERRIDE_DATE: '2026-12-30',
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'compact-transcript')
    }
  }, 20_000)
} else {
  if (!process.env.HOME || process.cwd() !== realpathSync(join(process.env.HOME, 'project'))) {
    throw new Error('Expected an isolated compaction project')
  }
  if (feature('KAIROS') !== (mode !== 'off')) throw new Error('Unexpected KAIROS flag')
  const segment = mock((_messages: Message[]): void | Promise<void> => {})
  const flush = mock((_messages: Message[], _date: string) => {})
  const loadError = new Error('Optional transcript initialization failed')
  const failLoad = mock(() => { throw loadError })
  if (mode === 'load-error') {
    mock.module('../sessionTranscript/sessionTranscript.js', failLoad)
  } else if (mode !== 'placeholder') {
    mock.module('../sessionTranscript/sessionTranscript.js', () => ({
      ...(mode === 'marked' ? { __stubMissing: true } : {}),
      flushOnDateChange: flush,
      writeSessionTranscriptSegment: mode === 'incomplete' ? false : segment,
    }))
  }
  const state = await import('../../bootstrap/state.js')
  const { createToolUseContext } = await import('../../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const { createUserMessage, createAssistantMessage } = await import('../../utils/messages.js')
  const { normalizeUsage } = await import('../api/emptyUsage.js')
  const { asSystemPrompt } = await import('../../utils/systemPromptType.js')
  const { compactConversation, partialCompactConversation } = await import('./compact.js')
  const log = await import('../../utils/log.js')
  state.setIsInteractive(false)

  test('midnight announces once and can flush even without a segment writer', async () => {
    using errors = spyOn(log, 'logError')
    const { getDateChangeAttachments } = await import('../../utils/attachments.js')
    const { getLocalISODate } = await import('../../constants/common.js')
    const previousDate = state.getLastEmittedDate()
    const active = state.getKairosActive()
    const history = [createUserMessage({ content: 'Previous day' })]
    try {
      state.setKairosActive(true)
      state.setLastEmittedDate('2000-01-01')
      const today = getLocalISODate()
      expect(getDateChangeAttachments(history)).toEqual([{ type: 'date_change', newDate: today }])
      expect(getDateChangeAttachments(history)).toEqual([])
      await setImmediate()
      if (mode === 'implemented' || mode === 'incomplete') {
        expect(flush).toHaveBeenCalledTimes(1)
        expect(flush).toHaveBeenCalledWith(history, today)
      } else expect(flush).not.toHaveBeenCalled()
      expect(segment).not.toHaveBeenCalled()
      expect(errors.mock.calls).toEqual(mode === 'load-error' ? [[loadError]] : [])
    } finally {
      state.setLastEmittedDate(previousDate)
      state.setKairosActive(active)
    }
  })

  for (const kind of ['full', 'from', 'up_to'] as const) {
    const outcomes = mode === 'implemented' ? ['success', 'throw', 'reject'] : ['unavailable']
    test.each(outcomes)(`${kind} compaction preserves history, summary and hooks on writer %s`, async outcome => {
      const failure = new Error('transcript fixture failed')
      const priorLoads = failLoad.mock.calls.length
      segment.mockClear()
      if (outcome === 'throw') segment.mockImplementationOnce(() => { throw failure })
      if (outcome === 'reject') segment.mockImplementationOnce(() => Promise.reject(failure))
      using errors = spyOn(log, 'logError')
      using fallback = spyOn(await import('../api/claude.js'), 'queryModelWithStreaming').mockImplementation(() => {
        throw new Error('Unexpected provider fallback')
      })
      const usage = normalizeUsage({ input_tokens: 10, output_tokens: 3 })
      using summary = spyOn(await import('../../utils/forkedAgent.js'), 'runForkedAgent').mockResolvedValue({
        messages: [createAssistantMessage({ content: 'Saved context', usage })], totalUsage: usage,
      })
      using post = spyOn(await import('../../utils/hooks.js'), 'executePostCompactHooks')
      using metadata = spyOn(await import('../../utils/sessionStorage.js'), 'reAppendSessionMetadata')
      const context = createToolUseContext(getDefaultAppState())
      const statuses: Array<string | null> = []
      context.setSDKStatus = status => { statuses.push(status) }
      context.loadedNestedMemoryPaths = new Set(['fixture.md'])
      const messages = [createUserMessage({ content: 'Earlier' }), createUserMessage({ content: 'Later' })]
      const original = structuredClone(messages)
      const params = {
        systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
        toolUseContext: context,
        // The summary fork may have already dropped media after a 413.
        forkContextMessages: kind === 'full' ? [createUserMessage({ content: 'Text only' })] : messages,
      }
      const result = kind === 'full'
        ? await compactConversation(messages, context, params, true)
        : await partialCompactConversation(messages, 1, context, params, undefined, kind)
      await setImmediate()
      expect(summary).toHaveBeenCalledTimes(1)
      expect(fallback).not.toHaveBeenCalled()
      expect(metadata).toHaveBeenCalledTimes(1)
      expect(post).toHaveBeenCalledTimes(1)
      expect(post).toHaveBeenCalledWith({ trigger: 'manual', compactSummary: 'Saved context' }, context.abortController.signal)
      expect(statuses).toEqual(['compacting', null])
      expect(context.loadedNestedMemoryPaths.size).toBe(0)
      expect(result.boundaryMarker.subtype).toBe('compact_boundary')
      expect(result.summaryMessages[0]?.message.content).toContain('Saved context')
      if (kind === 'from') expect(result.messagesToKeep).toEqual(original.slice(0, 1))
      if (kind === 'up_to') expect(result.messagesToKeep).toEqual(original.slice(1))
      expect(messages).toEqual(original)
      expect(state.consumePostCompaction()).toBe(true)
      if (mode === 'implemented') {
        expect(segment).toHaveBeenCalledTimes(1)
        expect(segment.mock.invocationCallOrder[0]).toBeGreaterThan(metadata.mock.invocationCallOrder[0]!)
        expect(segment.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]!)
        if (kind === 'full') expect(segment).toHaveBeenCalledWith(original)
        if (kind === 'from') expect(segment).toHaveBeenCalledWith(original.slice(1))
        if (kind === 'up_to') expect(segment).toHaveBeenCalledWith(original.slice(0, 1))
      } else expect(segment).not.toHaveBeenCalled()
      // Bun may cache the failed module after the first midnight flush.
      const loadErrors = failLoad.mock.calls.slice(priorLoads).map((): [Error] => [loadError])
      expect(errors.mock.calls).toEqual(outcome === 'throw' || outcome === 'reject' ? [[failure]] : loadErrors)
    })
  }
}
