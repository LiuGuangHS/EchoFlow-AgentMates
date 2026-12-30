import type { ProfileStats } from '../src/core/profile'
import type { HistoryEntry } from '../src/core/types'

type ActivitySource = 'all' | 'claude' | 'antigravity'
const windowDays = { '7d': 7, '30d': 30, all: 90 }

/** Memory-only personal page data for browser/phone smoke, never user transcripts. */
export function profileFixture(
  hostName: string,
  today = new Date(),
  range: keyof typeof windowDays = 'all',
  source: ActivitySource = 'all',
) {
  // The existing history contains only Claude transcripts. No native planner sessions are seeded.
  const history = Array.from({ length: source === 'antigravity' ? 0 : windowDays.all }, (_, index) => {
    const date = new Date(today)
    date.setUTCDate(today.getUTCDate() - windowDays.all + 1 + index)
    const tokensByModel: Record<string, number> = index % 6 === 0 ? {} : {
      'claude-opus-5-5': (index % 7 + 1) * 38_000_000,
      'claude-sonnet-5-5': (index % 5 + 1) * 14_000_000,
    }
    return { date: date.toISOString().slice(0, 10), tokensByModel }
  })
  const longestSession = { sessionId: 'fixture-chat', duration: 11.5 * 3600000, messageCount: 2731, timestamp: today.toISOString() }

  // Allocate the legacy totals once, before slicing, so overlapping days match across ranges.
  const activeDays = history.filter(day => Object.keys(day.tokensByModel).length > 0).length
  let ordinal = 0
  const share = (total: number) => Math.floor(total / activeDays) + Number(ordinal < total % activeDays)
  const dailyActivity = history.map(({ date, tokensByModel }, index) => {
    if (!Object.keys(tokensByModel).length) return { date, sessionCount: 0, messageCount: 0, toolCallCount: 0 }
    const sessionCount = share(246)
    let messageCount = share(4200 - longestSession.messageCount)
    if (index === history.length - 1) messageCount += longestSession.messageCount
    ordinal++
    return { date, sessionCount, messageCount, toolCallCount: 20 }
  }).slice(-windowDays[range])
  const dailyModelTokens = history.slice(-windowDays[range])
  const modelUsage: ProfileStats['modelUsage'] = {}
  for (const { tokensByModel } of dailyModelTokens) {
    for (const [id, total] of Object.entries(tokensByModel)) {
      const model = modelUsage[id] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
      model.inputTokens! += total * 0.03
      model.outputTokens! += total * 0.01
      model.cacheReadInputTokens! += total * 0.95
      model.cacheCreationInputTokens! += total * 0.01
    }
  }
  // Every supported nonempty window ends with the same five active days.
  const streak = dailyActivity.length ? 5 : 0
  return {
    profile: { displayName: '程序员 · Fixture', subtitle: `${hostName} 的使用记录`, avatarDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAiklEQVR4nL3VwQmAMAyF4azm1Rm8OIMDuJIDuIcXj95cwkKgaG3SlxCF/1b4DiFt6Ty2kEg529f5nQ2qEjpXQk1C4qipLFPP6RYpSibuSVY0BCqKFQrpM0aglAjhM/oRQvbIAIE9oG4crH0DZcsNlQsZALHlgyqXNgZKOSDxhfQp4pttItq/CEhwF6Z8OzgcLLeZAAAAAElFTkSuQmCC' },
    stats: {
      totalSessions: dailyActivity.reduce((sum, day) => sum + day.sessionCount, 0),
      totalMessages: dailyActivity.reduce((sum, day) => sum + day.messageCount, 0),
      totalDays: dailyActivity.length,
      activeDays: dailyActivity.filter(day => day.sessionCount > 0).length,
      streaks: { currentStreak: streak, longestStreak: streak, currentStreakStart: null, longestStreakStart: null, longestStreakEnd: null },
      longestSession: history.length ? longestSession : null,
      dailyModelTokens, modelUsage, dailyActivity,
      unpricedModels: [], toolUsage: {}, skillUsage: {},
      firstSessionDate: dailyActivity[0]?.date ?? null, lastSessionDate: dailyActivity.at(-1)?.date ?? null,
      peakActivityDay: null, peakActivityHour: null, totalSpeculationTimeSavedMs: 0,
    },
    range, source, generatedAt: today.toISOString(),
  }
}

export type FixtureReceipts = WeakMap<HistoryEntry, { input_tokens: number; output_tokens: number }>

/** Daily snapshots have no turn timestamps. Only the fixture's message_complete receipts qualify. */
export function rollingFixture(
  source: ActivitySource,
  sessions: Iterable<{ messages: HistoryEntry[] }>,
  receipts: FixtureReceipts,
  now = Date.now(),
) {
  const windowHours = 5
  const start = now - windowHours * 3600_000
  const byModel: Record<string, number> = Object.create(null)
  const stats = {
    source, windowHours, generatedAt: new Date(now).toISOString(),
    totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    turnCount: 0, sessionCount: 0, byModel,
  }
  if (source === 'antigravity') return stats
  for (const session of sessions) {
    const before = stats.turnCount
    for (const reply of session.messages) {
      const usage = receipts.get(reply)
      if (!usage) continue
      const time = Date.parse(reply.timestamp)
      if (time <= start || time > now) continue
      const model = reply.model || 'unknown'
      const total = usage.input_tokens + usage.output_tokens
      stats.inputTokens += usage.input_tokens
      stats.outputTokens += usage.output_tokens
      stats.totalTokens += total
      stats.turnCount++
      byModel[model] = (byModel[model] ?? 0) + total
    }
    if (stats.turnCount > before) stats.sessionCount++
  }
  return stats
}
