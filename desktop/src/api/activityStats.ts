import { api } from './client'
import { connectionSignal } from './connectionLifetime'

export type ActivityStatsRange = '7d' | '30d' | 'all'
export type ActivityStatsSource = 'all' | 'claude' | 'antigravity'

export type RollingStats = {
  source: ActivityStatsSource
  generatedAt: string
  windowHours: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  turnCount: number
  sessionCount: number
  byModel: Record<string, number>
}

export type DailyActivity = {
  date: string
  messageCount: number
  sessionCount: number
  toolCallCount: number
}

export type DailyModelTokens = {
  date: string
  tokensByModel: Record<string, number>
}

export type StreakInfo = {
  currentStreak: number
  longestStreak: number
  currentStreakStart: string | null
  longestStreakStart: string | null
  longestStreakEnd: string | null
}

export type SessionStats = {
  sessionId: string
  duration: number
  messageCount: number
  timestamp: string
}

export type ModelUsage = {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  webSearchRequests?: number
  /** Legacy estimate or USD budget. Receipts and their estimate portion take precedence for display. */
  costUSD?: number
  reportedCosts?: Record<string, number>
  estimatedCostUSD?: number
  costUnavailable?: boolean
}

export type ActivityStats = {
  totalSessions: number
  totalMessages: number
  totalDays: number
  activeDays: number
  streaks: StreakInfo
  dailyActivity: DailyActivity[]
  dailyModelTokens: DailyModelTokens[]
  longestSession: SessionStats | null
  modelUsage: Record<string, ModelUsage>
  /** At least one request lacks a price. The same model may still have explicit receipts. */
  unpricedModels?: string[]
  toolUsage: Record<string, number>
  skillUsage: Record<string, number>
  firstSessionDate: string | null
  lastSessionDate: string | null
  peakActivityDay: string | null
  peakActivityHour: number | null
  totalSpeculationTimeSavedMs: number
}

export type ActivityStatsApiResponse = {
  stats: ActivityStats
  source?: ActivityStatsSource
  range: ActivityStatsRange
  generatedAt: string
}

export type ActivityStatsResponse = ActivityStats & {
  source?: ActivityStatsSource
  range: ActivityStatsRange
  generatedAt: string
}

export const activityStatsApi = {
  getRolling(source: ActivityStatsSource, signal?: AbortSignal): Promise<RollingStats> {
    return api.get<RollingStats>(`/api/activity-stats/rolling?source=${source}`, { signal, timeout: 120_000 })
  },

  async getStats(
    range: ActivityStatsRange = 'all',
    source: ActivityStatsSource = 'all',
    signal = connectionSignal(),
  ): Promise<ActivityStatsResponse> {
    const suffix = range === 'all' ? '' : `/${range}`
    const query = source === 'all' ? '' : `?source=${source}`
    const response = await api.get<ActivityStatsApiResponse>(`/api/activity-stats${suffix}${query}`, {
      timeout: 120_000, signal,
    })
    return {
      ...response.stats,
      source: response.source ?? 'all',
      range: response.range ?? 'all',
      generatedAt: response.generatedAt,
    }
  },
}
