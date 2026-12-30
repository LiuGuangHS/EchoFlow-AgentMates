import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import chalk from 'chalk'
import {
  addToTotalCostState,
  addToTotalLinesChanged,
  getCostCounter,
  getLastTtftDuration,
  getModelUsage,
  getSdkBetas,
  getSessionId,
  getTokenCounter,
  getTotalAPIDuration,
  getTotalAPIDurationWithoutRetries,
  getTotalCacheCreationInputTokens,
  getTotalCacheReadInputTokens,
  getTotalCostUSD,
  getTotalDecodeDuration,
  getTotalDuration,
  getTotalInputTokens,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalOutputTokens,
  getTotalTtftCount,
  getTotalTtftDuration,
  getTotalToolDuration,
  getTotalWebSearchRequests,
  getUsageForModel,
  hasUnknownModelCost,
  resetCostState,
  resetStateForTests,
  setCostStateForRestore,
  setHasUnknownModelCost,
} from './bootstrap/state.js'
import type { ModelUsage } from './entrypoints/agentSdkTypes.js'
import { cacheCreationTokens, reportedCost, usageCount, validCostAmount } from './services/api/emptyUsage.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './services/analytics/index.js'
import { getAdvisorUsage } from './utils/advisor.js'
import {
  getCurrentProjectConfig,
  type ProjectConfig,
  saveCurrentProjectConfig,
} from './utils/config.js'
import {
  getEffectiveModelContextWindow,
  getModelMaxOutputTokens,
} from './utils/context.js'
import { isFastModeEnabled } from './utils/fastMode.js'
import { formatDuration, formatNumber } from './utils/format.js'
import type { FpsMetrics } from './utils/fpsTracker.js'
import {
  addCosts,
  calculateUSDCost,
  type CostDisplay,
  type CostTotals,
  displayCosts,
  formatCost,
  getPricingModelName,
  knownModelCosts,
  validReportedCosts,
} from './utils/modelCost.js'
export {
  getTotalCostUSD as getTotalCost,
  getTotalDuration,
  getTotalAPIDuration,
  getTotalAPIDurationWithoutRetries,
  addToTotalLinesChanged,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalInputTokens,
  getTotalOutputTokens,
  getTotalCacheReadInputTokens,
  getTotalCacheCreationInputTokens,
  getTotalWebSearchRequests,
  formatCost,
  hasUnknownModelCost,
  resetStateForTests,
  resetCostState,
  setHasUnknownModelCost,
  getModelUsage,
  getUsageForModel,
}

export type SessionUsageSnapshot = CostDisplay & {
  totalCostUSD: number
  hasUnknownModelCost: boolean
  totalAPIDuration: number
  // Time the model spent emitting tokens, excluding prefill and tool execution. Zero when
  // no streamed response reported a decode span (non-streaming fallback, aborted turn).
  totalDecodeDuration: number
  totalTtftDuration: number
  totalTtftCount: number
  lastTtftDuration: number | null
  totalDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadInputTokens: number
  totalCacheCreationInputTokens: number
  totalWebSearchRequests: number
  models: Array<CostDisplay & {
    model: string
    displayName: string
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
    webSearchRequests: number
    costUSD: number
    contextWindow: number
    maxOutputTokens: number
  }>
}

type StoredCostState = {
  totalCostUSD: number
  hasUnknownModelCost: boolean
  totalAPIDuration: number
  totalAPIDurationWithoutRetries: number
  totalDecodeDuration: number
  totalTtftDuration: number
  totalTtftCount: number
  lastTtftDuration: number | null
  totalToolDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  lastDuration: number | undefined
  modelUsage: { [modelName: string]: ModelUsage } | undefined
}

function hasUsage(usage: ModelUsage): boolean {
  return usage.inputTokens > 0 || usage.outputTokens > 0 ||
    usage.cacheReadInputTokens > 0 || usage.cacheCreationInputTokens > 0 ||
    usage.webSearchRequests > 0
}

function restoreCosts(model: string, usage: CostTotals): CostTotals {
  const { reportedCosts, estimatedCostUSD } = usage
  const costUSD = validCostAmount(usage.costUSD) ? usage.costUSD : 0
  const unavailable = usage.costUnavailable || !validCostAmount(usage.costUSD)
  if (reportedCosts === undefined) {
    return !unavailable && knownModelCosts(getPricingModelName(model)) ? { costUSD } : { costUSD, costUnavailable: true }
  }
  if (!validReportedCosts(reportedCosts) ||
      (estimatedCostUSD !== undefined && !validCostAmount(estimatedCostUSD))) {
    return { costUSD, costUnavailable: true }
  }
  return { costUSD, reportedCosts: { ...reportedCosts }, estimatedCostUSD, ...(unavailable && { costUnavailable: true }) }
}

function restoreModelUsage(config: ProjectConfig): Record<string, ModelUsage> {
  const models: Record<string, ModelUsage> = Object.create(null)
  for (const [model, usage] of Object.entries(config.lastModelUsage ?? {})) {
    if (!usage || typeof usage !== 'object') continue
    models[model] = {
      inputTokens: usageCount(usage.inputTokens),
      outputTokens: usageCount(usage.outputTokens),
      cacheReadInputTokens: usageCount(usage.cacheReadInputTokens),
      cacheCreationInputTokens: usageCount(usage.cacheCreationInputTokens),
      webSearchRequests: usageCount(usage.webSearchRequests),
      ...restoreCosts(model, usage),
      contextWindow: getEffectiveModelContextWindow(model, getSdkBetas()),
      maxOutputTokens: getModelMaxOutputTokens(model).default,
    }
  }

  // Older sessions stored only the counters. Keep them separate from any
  // model selected after resume, without inferring a price from that selection.
  if (Object.keys(models).length === 0) {
    const legacy = {
      inputTokens: usageCount(config.lastTotalInputTokens),
      outputTokens: usageCount(config.lastTotalOutputTokens),
      cacheReadInputTokens: usageCount(config.lastTotalCacheReadInputTokens),
      cacheCreationInputTokens: usageCount(config.lastTotalCacheCreationInputTokens),
      webSearchRequests: usageCount(config.lastTotalWebSearchRequests),
      costUSD: 0,
      costUnavailable: true,
      contextWindow: 0,
      maxOutputTokens: 0,
    }
    if (hasUsage(legacy)) models.unknown = legacy
  }
  return models
}

/**
 * Gets stored cost state from project config for a specific session.
 * Returns the cost data if the session ID matches, or undefined otherwise.
 * Use this to read costs BEFORE overwriting the config with saveCurrentSessionCosts().
 */
export function getStoredSessionCosts(
  sessionId: string,
): StoredCostState | undefined {
  const projectConfig = getCurrentProjectConfig()

  // Only return costs if this is the same session that was last saved
  if (projectConfig.lastSessionId !== sessionId) {
    return undefined
  }

  const modelUsage = restoreModelUsage(projectConfig)
  const savedCost = projectConfig.lastCost ?? 0
  const validCost = validCostAmount(savedCost)
  const totalCostUSD = validCost ? savedCost : 0
  let pricedTotal = 0
  let unknown = !validCost
  for (const usage of Object.values(modelUsage)) {
    if (usage.costUnavailable) unknown = true
    pricedTotal += usage.costUSD
  }
  // A legacy balance can outlive its missing breakdown across multiple saves.
  // Allow floating point roundoff when the same requests were grouped by model.
  const incomplete = Math.abs(totalCostUSD - pricedTotal) > 1e-9 * Math.max(1, pricedTotal)
  return {
    totalCostUSD,
    hasUnknownModelCost: unknown || incomplete,
    totalAPIDuration: projectConfig.lastAPIDuration ?? 0,
    totalAPIDurationWithoutRetries:
      projectConfig.lastAPIDurationWithoutRetries ?? 0,
    totalDecodeDuration: projectConfig.lastDecodeDuration ?? 0,
    totalTtftDuration: projectConfig.lastTtftDuration ?? 0,
    totalTtftCount: projectConfig.lastTtftDuration == null ? 0 : projectConfig.lastTtftCount ?? 0,
    lastTtftDuration: projectConfig.lastRequestTtftDuration ?? null,
    totalToolDuration: projectConfig.lastToolDuration ?? 0,
    totalLinesAdded: projectConfig.lastLinesAdded ?? 0,
    totalLinesRemoved: projectConfig.lastLinesRemoved ?? 0,
    lastDuration: projectConfig.lastDuration,
    modelUsage,
  }
}

/**
 * Restores cost state from project config when resuming a session.
 * Only restores if the session ID matches the last saved session.
 * @returns true if cost state was restored, false otherwise
 */
export function restoreCostStateForSession(sessionId: string): boolean {
  const data = getStoredSessionCosts(sessionId)
  if (!data) {
    return false
  }
  setCostStateForRestore(data)
  return true
}

/**
 * Saves the current session's costs to project config.
 * Call this before switching sessions to avoid losing accumulated costs.
 */
export function saveCurrentSessionCosts(fpsMetrics?: FpsMetrics): void {
  saveCurrentProjectConfig(current => ({
    ...current,
    lastCost: getTotalCostUSD(),
    lastAPIDuration: getTotalAPIDuration(),
    lastAPIDurationWithoutRetries: getTotalAPIDurationWithoutRetries(),
    lastDecodeDuration: getTotalDecodeDuration(),
    lastTtftDuration: getTotalTtftDuration(),
    lastTtftCount: getTotalTtftCount(),
    lastRequestTtftDuration: getLastTtftDuration(),
    lastToolDuration: getTotalToolDuration(),
    lastDuration: getTotalDuration(),
    lastLinesAdded: getTotalLinesAdded(),
    lastLinesRemoved: getTotalLinesRemoved(),
    lastTotalInputTokens: getTotalInputTokens(),
    lastTotalOutputTokens: getTotalOutputTokens(),
    lastTotalCacheCreationInputTokens: getTotalCacheCreationInputTokens(),
    lastTotalCacheReadInputTokens: getTotalCacheReadInputTokens(),
    lastTotalWebSearchRequests: getTotalWebSearchRequests(),
    lastFpsAverage: fpsMetrics?.averageFps,
    lastFpsLow1Pct: fpsMetrics?.low1PctFps,
    lastModelUsage: Object.fromEntries(
      Object.entries(getModelUsage()).map(([model, usage]) => [
        model,
        {
          ...(current.lastSessionId === getSessionId() && current.lastModelUsage?.[model]),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          webSearchRequests: usage.webSearchRequests,
          costUSD: usage.costUSD,
          costUnavailable: usage.costUnavailable,
          reportedCosts: usage.reportedCosts && { ...usage.reportedCosts },
          estimatedCostUSD: usage.estimatedCostUSD,
        },
      ]),
    ),
    lastSessionId: getSessionId(),
  }))
}

function sessionCosts(): CostDisplay {
  const totals: CostTotals = { costUSD: 0, costUnavailable: hasUnknownModelCost() }
  for (const usage of Object.values(getModelUsage())) addCosts(totals, usage)
  return displayCosts({ ...totals, costUSD: getTotalCostUSD() })
}

function formatModelUsage(): string {
  const modelUsageMap = getModelUsage()
  if (Object.keys(modelUsageMap).length === 0) {
    return 'Usage:                 0 input, 0 output, 0 cache read, 0 cache write'
  }

  // Accumulate usage by short name
  const usageByShortName: Record<string, ModelUsage> = Object.create(null)
  for (const [model, usage] of Object.entries(modelUsageMap)) {
    const shortName = getPricingModelName(model)
    if (!usageByShortName[shortName]) {
      usageByShortName[shortName] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        contextWindow: 0,
        maxOutputTokens: 0,
      }
    }
    const accumulated = usageByShortName[shortName]
    accumulated.inputTokens += usage.inputTokens
    accumulated.outputTokens += usage.outputTokens
    accumulated.cacheReadInputTokens += usage.cacheReadInputTokens
    accumulated.cacheCreationInputTokens += usage.cacheCreationInputTokens
    accumulated.webSearchRequests += usage.webSearchRequests
    addCosts(accumulated, usage)
  }

  let result = 'Usage by model:'
  for (const [shortName, usage] of Object.entries(usageByShortName)) {
    const { costDisplay, costKind } = displayCosts(usage)
    const price = costKind ? `${costDisplay} ${costLabel(costKind)}` : 'price unavailable'
    const usageString =
      `  ${formatNumber(usage.inputTokens)} input, ` +
      `${formatNumber(usage.outputTokens)} output, ` +
      `${formatNumber(usage.cacheReadInputTokens)} cache read, ` +
      `${formatNumber(usage.cacheCreationInputTokens)} cache write` +
      (usage.webSearchRequests > 0
        ? `, ${formatNumber(usage.webSearchRequests)} web search`
        : '') +
      ` (${price})`
    result += `\n` + `${shortName}:`.padStart(21) + usageString
  }
  return result
}

function costLabel(kind: NonNullable<CostDisplay['costKind']>): string {
  if (kind === 'reported') return 'provider reported'
  return kind === 'mixed' ? 'includes estimates' : 'estimated'
}

export function formatTotalCost(): string {
  const costs = sessionCosts()
  const label = costs.costKind ? costLabel(costs.costKind) : 'price unavailable'
  const costDisplay = costs.costDisplay + (Object.keys(getModelUsage()).length || !costs.costKind ? ` (${label})` : '')

  const modelUsageDisplay = formatModelUsage()

  return chalk.dim(
    `Total cost:            ${costDisplay}\n` +
      `Total duration (API):  ${formatDuration(getTotalAPIDuration())}
Total duration (wall): ${formatDuration(getTotalDuration())}
Total code changes:    ${getTotalLinesAdded()} ${getTotalLinesAdded() === 1 ? 'line' : 'lines'} added, ${getTotalLinesRemoved()} ${getTotalLinesRemoved() === 1 ? 'line' : 'lines'} removed
${modelUsageDisplay}`,
  )
}

export function getSessionUsageSnapshot(): SessionUsageSnapshot {
  const costs = sessionCosts()
  return {
    totalCostUSD: getTotalCostUSD(),
    ...costs,
    hasUnknownModelCost: costs.costKind === undefined,
    totalAPIDuration: getTotalAPIDuration(),
    totalDecodeDuration: getTotalDecodeDuration(),
    totalTtftDuration: getTotalTtftDuration(),
    totalTtftCount: getTotalTtftCount(),
    lastTtftDuration: getLastTtftDuration(),
    totalDuration: getTotalDuration(),
    totalLinesAdded: getTotalLinesAdded(),
    totalLinesRemoved: getTotalLinesRemoved(),
    totalInputTokens: getTotalInputTokens(),
    totalOutputTokens: getTotalOutputTokens(),
    totalCacheReadInputTokens: getTotalCacheReadInputTokens(),
    totalCacheCreationInputTokens: getTotalCacheCreationInputTokens(),
    totalWebSearchRequests: getTotalWebSearchRequests(),
    models: Object.entries(getModelUsage()).map(([model, usage]) => {
      const displayName = getPricingModelName(model)
      return {
        model,
        displayName,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadInputTokens: usage.cacheReadInputTokens,
        cacheCreationInputTokens: usage.cacheCreationInputTokens,
        webSearchRequests: usage.webSearchRequests,
        costUSD: usage.costUSD,
        ...displayCosts(usage),
        contextWindow: usage.contextWindow,
        maxOutputTokens: usage.maxOutputTokens,
      }
    }),
  }
}

function addToTotalModelUsage(
  cost: number,
  usage: Usage,
  model: string,
): ModelUsage {
  const modelUsage = getUsageForModel(model) ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 0,
    maxOutputTokens: 0,
  }

  modelUsage.inputTokens += usage.input_tokens
  modelUsage.outputTokens += usage.output_tokens
  modelUsage.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0
  modelUsage.cacheCreationInputTokens += cacheCreationTokens(usage)
  modelUsage.webSearchRequests +=
    usage.server_tool_use?.web_search_requests ?? 0
  const receipt = reportedCost(usage)
  if (receipt) {
    addCosts(modelUsage, { costUSD: cost, reportedCosts: { [receipt.currency]: receipt.amount } })
  } else {
    addCosts(modelUsage, { costUSD: cost, costUnavailable: !knownModelCosts(getPricingModelName(model)) })
  }
  modelUsage.contextWindow = getEffectiveModelContextWindow(model, getSdkBetas())
  modelUsage.maxOutputTokens = getModelMaxOutputTokens(model).default
  return modelUsage
}

export function addToTotalSessionCost(
  cost: number,
  usage: Usage,
  model: string,
): number {
  const modelUsage = addToTotalModelUsage(cost, usage, model)
  if (modelUsage.costUnavailable || !validCostAmount(modelUsage.costUSD)) setHasUnknownModelCost()
  addToTotalCostState(cost, modelUsage, model)

  const attrs =
    isFastModeEnabled() && usage.speed === 'fast'
      ? { model, speed: 'fast' }
      : { model }

  getCostCounter()?.add(cost, attrs)
  getTokenCounter()?.add(usage.input_tokens, { ...attrs, type: 'input' })
  getTokenCounter()?.add(usage.output_tokens, { ...attrs, type: 'output' })
  getTokenCounter()?.add(usage.cache_read_input_tokens ?? 0, {
    ...attrs,
    type: 'cacheRead',
  })
  getTokenCounter()?.add(cacheCreationTokens(usage), {
    ...attrs,
    type: 'cacheCreation',
  })

  let totalCost = cost
  for (const advisorUsage of getAdvisorUsage(usage)) {
    const advisorCost = calculateUSDCost(advisorUsage.model, advisorUsage)
    logEvent('tengu_advisor_tool_token_usage', {
      advisor_model:
        advisorUsage.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      input_tokens: advisorUsage.input_tokens,
      output_tokens: advisorUsage.output_tokens,
      cache_read_input_tokens: advisorUsage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: cacheCreationTokens(advisorUsage),
      cost_usd_micros: Math.round(advisorCost * 1_000_000),
    })
    totalCost += addToTotalSessionCost(
      advisorCost,
      advisorUsage,
      advisorUsage.model,
    )
  }
  return totalCost
}
