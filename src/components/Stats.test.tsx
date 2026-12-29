import '../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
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

test('stats overview and Ctrl+S export keep session totals without the private timing row', async () => {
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
  const copied = Promise.withResolvers<string>()
  using copy = spyOn(clipboard, 'copyAnsiToClipboard').mockImplementation(async text => {
    copied.resolve(Bun.stripANSI(text))
    return { success: true, message: 'copied' }
  })
  const shown = Promise.withResolvers<string>()
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 48, isTTY: false })
  stdout.setEncoding('utf8')
  stdout.on('data', (text: string) => {
    if (text.includes('Current streak')) shown.resolve(Bun.stripANSI(text))
  })
  using timers = spyOn(globalThis, 'setTimeout')
  let app: Root | undefined
  try {
    app = await createRoot({ stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
    app.render(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <Stats onClose={mock()} />
      </AppStoreContext.Provider>,
    )
    const overview = await withTimeout(shown.promise, 2000, 'No stats overview')
    await setImmediate()
    stdin.write('\x13')
    const exported = await withTimeout(copied.promise, 2000, 'Ctrl+S did not request a copy')
    expect(aggregate).toHaveBeenCalledWith('all')
    expect(exported).toContain('/stats')
    for (const text of [overview, exported]) {
      expect(text).toMatch(/Sessions:\s+1\b/)
      expect(text).toContain('Longest session:')
      expect(text).not.toContain('Speculation saved:')
    }
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      stdin.destroy()
      stdout.destroy()
      for (const [i, [, delay]] of timers.mock.calls.entries()) {
        const timer = timers.mock.results[i]
        if (delay === 2000 && timer?.type === 'return') clearTimeout(timer.value)
      }
    }
  }
})
