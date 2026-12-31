import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { Message } from '../types/message.js'

const mode = process.env.ATTACHMENTS_DATE_CHANGE_FIXTURE
const today = '2026-12-30'
const yesterday = '2026-12-29'

if (!mode) {
  // Bun resolves the flag and the optional transcript module at import time.
  test.each(['off', 'placeholder', 'marked', 'incomplete', 'implemented', 'load-error'])('midnight attachments with KAIROS %s', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'attachments-date-change-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'off' ? [] : ['--feature=KAIROS']),
        'test', '--isolate', '--max-concurrency=1', '--timeout=20000', '--preload', join(import.meta.dir, '../../preload.ts'),
        import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          ATTACHMENTS_DATE_CHANGE_FIXTURE: scenario,
          CLAUDE_CODE_OVERRIDE_DATE: today,
          ANTHROPIC_API_KEY: 'offline-date-fixture',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'attachments-date-change')
    }
  }, 20_000)
} else {
  if (!process.env.HOME || process.cwd() !== realpathSync(process.env.HOME) ||
      process.env.CLAUDE_CONFIG_DIR !== join(process.env.HOME, '.claude')) {
    throw new Error('Expected an isolated date change fixture')
  }
  if (feature('KAIROS') !== (mode !== 'off')) throw new Error('Unexpected KAIROS flag')
  const flush = mock((_messages: Message[], _date: string): void | Promise<void> => {})
  const loadError = new Error('Optional daily history failed to initialize')
  const load = mock(() => {
    if (mode === 'load-error') throw loadError
    return {
      ...(mode === 'marked' && { __stubMissing: true }),
      flushOnDateChange: mode === 'incomplete' ? undefined : flush,
    }
  })
  if (mode !== 'placeholder') mock.module('../services/sessionTranscript/sessionTranscript.js', load)

  const state = await import('../bootstrap/state.js')
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createUserMessage } = await import('./messages.js')
  const { getAttachments, getDateChangeAttachments } = await import('./attachments.js')
  const log = await import('./log.js')
  const messages = [createUserMessage({ content: 'Previous day' })]
  const change = { type: 'date_change', newDate: today } as const
  const active = state.getKairosActive()
  const previousDate = state.getLastEmittedDate()
  afterEach(() => {
    flush.mockClear()
    state.setKairosActive(active)
    state.setLastEmittedDate(previousDate)
  })

  test('first turn, inactive assistant and absent history skip the transcript flush', () => {
    state.setKairosActive(true)
    state.setLastEmittedDate(null)
    expect(getDateChangeAttachments(messages)).toEqual([])
    expect(state.getLastEmittedDate()).toBe(today)
    state.setLastEmittedDate(yesterday)
    expect(getDateChangeAttachments(undefined)).toEqual([change])
    state.setKairosActive(false)
    state.setLastEmittedDate(yesterday)
    expect(getDateChangeAttachments(messages)).toEqual([change])
    expect(flush).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })

  test('the active assistant delivers the date exactly once and flushes only when available', async () => {
    using errors = spyOn(log, 'logError')
    state.setKairosActive(true)
    state.setLastEmittedDate(yesterday)
    const context = createToolUseContext(getDefaultAppState())
    const original = structuredClone(messages)
    const first = await getAttachments(null, context, null, [
      { mode: 'task-notification', value: 'Queued result', isMeta: true },
    ], messages)
    expect(first.filter(a => a.type === 'date_change')).toEqual([change])
    expect(first.filter(a => a.type === 'queued_command')).toMatchObject([
      { prompt: 'Queued result', commandMode: 'task-notification', isMeta: true },
    ])
    const next = await getAttachments(null, context, null, [], messages)
    expect(next.filter(a => a.type === 'date_change')).toEqual([])
    expect(messages).toEqual(original)
    expect(state.getLastEmittedDate()).toBe(today)
    expect(flush).toHaveBeenCalledTimes(mode === 'implemented' ? 1 : 0)
    if (mode === 'implemented') expect(flush).toHaveBeenCalledWith(messages, today)
    expect(load).toHaveBeenCalledTimes(mode === 'off' || mode === 'placeholder' ? 0 : 1)
    if (mode === 'load-error') {
      expect(errors.mock.calls).toEqual([[loadError]])
    } else {
      expect(errors).not.toHaveBeenCalled()
    }
  })

  if (mode === 'implemented') {
    test('attachment collection completes while the daily writer is still pending', async () => {
      const pending = Promise.withResolvers<void>()
      flush.mockImplementationOnce(() => pending.promise)
      state.setKairosActive(true)
      state.setLastEmittedDate(yesterday)
      try {
        const context = createToolUseContext(getDefaultAppState())
        const result = await getAttachments(null, context, null, [], messages)
        expect(result.filter(a => a.type === 'date_change')).toEqual([change])
        expect(getDateChangeAttachments(messages)).toEqual([])
        expect(flush).toHaveBeenCalledTimes(1)
      } finally {
        pending.resolve()
      }
    })

    test.each(['throw', 'reject'])('a transcript %s preserves the synchronous date announcement', async kind => {
      using errors = spyOn(log, 'logError')
      const failure = new Error('fixture flush failed')
      flush.mockImplementationOnce(() => {
        if (kind === 'throw') throw failure
        return Promise.reject(failure)
      })
      state.setKairosActive(true)
      state.setLastEmittedDate(yesterday)
      expect(getDateChangeAttachments(messages)).toEqual([change])
      expect(getDateChangeAttachments(messages)).toEqual([])
      await setImmediate()
      expect(flush).toHaveBeenCalledTimes(1)
      expect(errors).toHaveBeenCalledWith(failure)
    })
  }
}
