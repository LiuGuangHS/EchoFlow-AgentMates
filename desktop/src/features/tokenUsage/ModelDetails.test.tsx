import { cleanup, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActivityStats } from '../../api/activityStats'
import { api } from '../../api/client'
import { translate, type Locale } from '../../i18n'
import { ActivitySettings } from '../../pages/ActivitySettings'
import { useSettingsStore } from '../../stores/settingsStore'

const originalLocale = useSettingsStore.getState().locale

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState({ locale: originalLocale })
})

async function openActivity(modelUsage: ActivityStats['modelUsage'], unpricedModels: string[] = [], locale: Locale = 'en') {
  const stats: ActivityStats = {
    totalSessions: 1, totalMessages: 1, totalDays: 1, activeDays: 1,
    streaks: { currentStreak: 1, longestStreak: 1, currentStreakStart: null, longestStreakStart: null, longestStreakEnd: null },
    dailyActivity: [], dailyModelTokens: [], longestSession: null, modelUsage, unpricedModels,
    toolUsage: {}, skillUsage: {}, firstSessionDate: null, lastSessionDate: null,
    peakActivityDay: null, peakActivityHour: null, totalSpeculationTimeSavedMs: 0,
  }
  vi.spyOn(api, 'get').mockImplementation(async (path) => {
    if (path === '/api/desktop-ui/preferences/profile') return { profile: { displayName: 'Ada' } }
    if (path === '/api/activity-stats') return { stats, range: 'all', generatedAt: '2026-10-17T12:00:00Z' }
    throw new Error(`Unexpected activity request: ${path}`)
  })
  useSettingsStore.setState({ locale })
  render(<ActivitySettings browserMode />)
  return within(await screen.findByRole('table', { name: translate(locale, 'settings.activity.modelUsage') }))
}

describe('activity cost provenance', () => {
  it('keeps receipt-only models, including zero, without inventing token shares', async () => {
    const table = await openActivity({
      'fee-only': { costUSD: 4.56, reportedCosts: { USD: 0.000007 } },
      free: { costUSD: 0, reportedCosts: { CAD: 0 } },
      idle: { costUSD: 0 },
    })
    expect(table.getByRole('columnheader', { name: 'Cost' })).toBeVisible()
    expect(table.getByRole('row', { name: /Fee Only/ })).toHaveTextContent(/0%.*0\.000007 USD/)
    const free = table.getByRole('row', { name: /Free/ })
    expect(free).toHaveTextContent('Provider-reported cost')
    expect(free).toHaveTextContent('0 CAD')
    expect(table.queryByText('Idle')).not.toBeInTheDocument()
    expect(table.queryByText(/Estimated cost|\$4\.56|\$0\.00/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share image' })).toBeEnabled()
  })

  it('separates old estimates, mixed charges and partial receipts from unpriced budgets', async () => {
    const table = await openActivity({
      legacy: { inputTokens: 4, costUSD: 2.5 },
      mixed: { inputTokens: 3, costUSD: 99.99, reportedCosts: { CAD: 0.14 }, estimatedCostUSD: 0.0002 },
      partial: { outputTokens: 2, costUSD: 88.88, reportedCosts: { EUR: 1.5 } },
      unknown: { inputTokens: 1, costUSD: 77.77, costUnavailable: true },
    }, ['partial'])
    const legacy = table.getByRole('row', { name: /Legacy/ })
    expect(legacy).toHaveTextContent('Estimated cost')
    expect(legacy).toHaveTextContent('$2.50')
    const mixed = table.getByRole('row', { name: /Mixed/ })
    expect(mixed).toHaveTextContent('0.14 CAD + ~$0.0002')
    expect(mixed).toHaveTextContent('Cost including estimates')
    const partial = table.getByRole('row', { name: /Partial/ })
    expect(partial).toHaveTextContent('1.5 EUR')
    expect(partial).toHaveTextContent('Partial cost')
    expect(table.getByRole('row', { name: /Unknown/ })).toHaveTextContent('—')
    expect(screen.getByRole('table')).not.toHaveTextContent(/99\.99|88\.88|77\.77/)
    expect(screen.getByText('Excludes 1 unpriced models')).toBeVisible()
  })

  it.each(['zh', 'zh-TW', 'jp', 'kr'] as const)('localizes the sources and a partial zero receipt in %s', async (locale) => {
    const table = await openActivity({
      free: { reportedCosts: { CAD: 0 }, costUnavailable: true },
      mixed: { reportedCosts: { JPY: 2 }, estimatedCostUSD: 0.25 },
    }, [], locale)
    expect(table.getByRole('columnheader', { name: translate(locale, 'settings.activity.cost') })).toBeVisible()
    const free = table.getByRole('row', { name: /Free/ })
    expect(free).toHaveTextContent('0 CAD')
    expect(free).toHaveTextContent(translate(locale, 'slash.inspector.usage.reportedCost'))
    expect(free).toHaveTextContent(translate(locale, 'settings.activity.partialCost'))
    expect(table.getByRole('row', { name: /Mixed/ })).toHaveTextContent(translate(locale, 'slash.inspector.usage.mixedCost'))
  })

  it('keeps the estimate column and distinguishes zero estimates from missing prices', async () => {
    const table = await openActivity({
      legacy: { inputTokens: 3, costUSD: 0 },
      explicit: { inputTokens: 2, costUSD: 44, estimatedCostUSD: 0 },
      missing: { inputTokens: 1 },
    })
    expect(table.getByRole('columnheader', { name: 'Estimated cost' })).toBeVisible()
    expect(table.getByRole('row', { name: /Legacy/ })).toHaveTextContent('$0.00')
    expect(table.getByRole('row', { name: /Explicit/ })).toHaveTextContent('$0.00')
    expect(table.getByRole('row', { name: /Missing/ })).toHaveTextContent('—')
    expect(screen.getByText('Excludes 1 unpriced models')).toBeVisible()
  })

  it('folds old and new prices by currency and counts the actual unpriced models in Other', async () => {
    const table = await openActivity({
      a: { inputTokens: 100, costUSD: 1 }, b: { inputTokens: 90, costUSD: 1 },
      c: { inputTokens: 80, costUSD: 1 }, d: { inputTokens: 70, costUSD: 1 },
      old: { inputTokens: 6, costUSD: 2.5 },
      first: { inputTokens: 5, costUSD: 55.55, reportedCosts: { USD: 0.1, JPY: 2 } },
      second: { inputTokens: 4, costUSD: 0.2, reportedCosts: { USD: 0.2 } },
      missing: { inputTokens: 3, costUSD: 66.66, costUnavailable: true },
      unlisted: { inputTokens: 2, costUSD: 77.77 },
    }, ['unlisted'])
    const other = table.getByRole('row', { name: /Other models/ })
    expect(other).toHaveTextContent('0.3 USD + 2 JPY + ~$2.50')
    expect(other).toHaveTextContent('Partial cost')
    expect(screen.getByText('Excludes 2 unpriced models')).toBeVisible()
  })
})
