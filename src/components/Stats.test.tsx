import '../../preload.ts'
import { expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as tasks from '../hooks/useTasksV2.js'
import { createRoot, type Root } from '../ink/root.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as config from '../utils/config.js'
import * as clipboard from '../utils/screenshotClipboard.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import * as stats from '../utils/stats.js'
import { Stats } from './Stats.js'

async function withStats(run: (view: {
  stdin: PassThrough
  overview: string
  currentFrame: () => string
  nextFrame: (text: string) => Promise<string>
}) => Promise<void>) {
  const timestamp = '2026-01-15T12:00:00Z'
  const data = stats.processedStatsToClaudeCodeStats({
    sessionStats: [{ sessionId: 'review', duration: 60000, timestamp, messageCount: 2 }],
    dailyActivity: [{ date: '2026-01-15', sessionCount: 1, messageCount: 2, toolCallCount: 0 }],
    dailyModelTokens: [], modelUsage: {}, toolUsage: {}, skillUsage: {}, hourCounts: { 12: 1 },
    totalMessages: 2, totalSpeculationTimeSavedMs: 5000,
  }, new Date(timestamp))
  using aggregate = spyOn(stats, 'aggregateClaudeCodeStatsForRange').mockResolvedValue(data)
  using preferences = spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  using initial = spyOn(settings, 'getInitialSettings').mockReturnValue({})
  using todos = spyOn(tasks, 'useTasksV2').mockReturnValue(undefined)
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 48, isTTY: false })
  stdout.setEncoding('utf8')
  let latest = ''
  stdout.on('data', (text: string) => {
    if (text.includes('ctrl+s to copy')) latest = Bun.stripANSI(text)
  })
  function nextFrame(label: string) {
    const shown = Promise.withResolvers<string>()
    function observe(text: string) {
      const frame = Bun.stripANSI(text)
      if (frame.includes(label)) shown.resolve(frame)
    }
    stdout.on('data', observe)
    return withTimeout(shown.promise, 2000, 'No stats frame for ' + label)
      .finally(() => stdout.off('data', observe))
  }
  let app: Root | undefined
  try {
    app = await createRoot({ stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
    const shown = nextFrame('Current streak')
    app.render(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <Stats onClose={mock()} />
      </AppStoreContext.Provider>,
    )
    const overview = await shown
    await setImmediate()
    expect(aggregate).toHaveBeenCalledWith('all')
    await run({ stdin, overview, nextFrame, currentFrame: () => latest })
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      stdin.destroy()
      stdout.destroy()
    }
  }
}

test('stats overview and Ctrl+S export keep session totals without the private timing row', async () => {
  const copied = Promise.withResolvers<string>()
  using copy = spyOn(clipboard, 'copyAnsiToClipboard').mockImplementation(async text => {
    copied.resolve(Bun.stripANSI(text))
    return { success: true, message: 'copied' }
  })
  await withStats(async ({ stdin, overview }) => {
    stdin.write('\x13')
    const exported = await withTimeout(copied.promise, 2000, 'Ctrl+S did not request a copy')
    expect(exported).toContain('/stats')
    for (const text of [overview, exported]) {
      expect(text).toMatch(/Sessions:\s+1\b/)
      expect(text).toContain('Longest session:')
      expect(text).not.toContain('Speculation saved:')
    }
  })
})

test('only the latest Ctrl+S result owns the status and its two-second timeout', async () => {
  const old = Promise.withResolvers<Awaited<ReturnType<typeof clipboard.copyAnsiToClipboard>>>()
  using copy = spyOn(clipboard, 'copyAnsiToClipboard')
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ success: false, message: 'not available' })
    .mockResolvedValueOnce({ success: true, message: 'copied' })
    .mockRejectedValue(new Error('export failed'))
  try {
    await withStats(async ({ stdin, nextFrame, currentFrame }) => {
      vi.useFakeTimers()
      const copying = nextFrame('copying…')
      stdin.write('\x13')
      await copying
      const failed = nextFrame('copy failed')
      stdin.write('\x13')
      await failed
      expect(vi.getTimerCount()).toBe(1)
      old.resolve({ success: true, message: 'older copy' })
      await setImmediate()
      expect(currentFrame()).toContain('copy failed')
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(1000)
      const success = nextFrame('copied!')
      stdin.write('\x13')
      await success
      expect(copy).toHaveBeenCalledTimes(3)
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(1999)
      expect(vi.getTimerCount()).toBe(1)
      expect(currentFrame()).toContain('copied!')
      const cleared = nextFrame('ctrl+s to copy')
      vi.advanceTimersByTime(1)
      expect(await cleared).not.toContain('copied!')
      expect(vi.getTimerCount()).toBe(0)
      const final = nextFrame('copy failed')
      stdin.write('\x13')
      await final
      expect(vi.getTimerCount()).toBe(1)
    })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
