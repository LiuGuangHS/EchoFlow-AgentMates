import type { z } from 'zod/v4'
import type { ModelUsageSchema } from '../entrypoints/sdk/coreSchemas.js'
import {
  cacheCreationTokens,
  reportedCost,
  usageCount as count,
  validCostAmount,
  validUsageCount,
  type ReportedCost,
} from '../services/api/emptyUsage.js'
import {
  getPromptLengthCosts,
  knownModelCosts,
  normalizePricingModelId,
  validReportedCosts,
  type CostTotals,
  type ModelCosts,
} from './modelCost.js'

/**
 * Shared token-accounting rules for activity stats.
 *
 * Two independent code paths compute these stats — the local index reducer and the direct
 * transcript scan in `stats.ts` — and a parity test pins them to identical output. Rules that
 * decide what counts (deduplication, validity, working time, dollars) therefore live here rather
 * than being implemented twice and drifting apart.
 *
 * ## Cost estimation
 *
 * Live and indexed usage share the same model rates. The indexer uses the pure
 * lookup without resolving local aliases, logging each request, or assigning
 * the default model's budget rate to a request whose price is unknown.
 */

export type ModelUsage = z.infer<ReturnType<typeof ModelUsageSchema>>

export type PricedTokens = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  webSearchRequests?: number
}

export type TranscriptUsage = {
  cost?: unknown
  cost_usd?: unknown
  currency?: unknown
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: {
    ephemeral_5m_input_tokens?: number
    ephemeral_1h_input_tokens?: number
  }
  server_tool_use?: {
    web_search_requests?: number
  }
  speed?: string
  iterations?: unknown
}

export { validUsageCount }

function pricedTokens(usage: TranscriptUsage): PricedTokens & { cost?: ReportedCost } {
  const cost = reportedCost(usage)
  return {
    ...(cost && { cost }),
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    cacheReadInputTokens: count(usage.cache_read_input_tokens),
    cacheCreationInputTokens: cacheCreationTokens(usage),
    webSearchRequests: count(usage.server_tool_use?.web_search_requests),
  }
}

// Advisor messages are separate calls. Other iterations are already included in the parent.
export function usageReports(model: string, usage: TranscriptUsage) {
  const reports = [{
    model: typeof model === 'string' && model ? model : 'unknown',
    speed: typeof usage.speed === 'string' ? usage.speed : undefined,
    tokens: pricedTokens(usage), suffix: '',
  }]
  if (!Array.isArray(usage.iterations)) return reports
  for (const iteration of usage.iterations) {
    if (!iteration || iteration.type !== 'advisor_message' || typeof iteration.model !== 'string' || !iteration.model) continue
    reports.push({
      model: iteration.model,
      speed: typeof iteration.speed === 'string' ? iteration.speed : undefined,
      tokens: pricedTokens(iteration),
      suffix: '\0advisor:' + (reports.length - 1),
    })
  }
  return reports
}

/** Unknown models contribute usage but no estimate to activity totals. */
export function resolveModelCosts(model: string, speed?: string): ModelCosts | null {
  return knownModelCosts(normalizePricingModelId(model), speed) ?? null
}

/**
 * Longest silence between two messages still counted as one continuous stretch of work. Beyond
 * this the user has stepped away and come back — a resumed session, not a long-running task.
 * Without this bound "task length" is really a calendar span: a session picked up the next
 * morning reports the whole night as time on task.
 */
export const ACTIVE_SESSION_GAP_MS = 30 * 60 * 1000

/** Identity fields a transcript line carries for validity checks and deduplication. */
export type UsageRecordIdentity = {
  version?: unknown
  sessionId?: unknown
  requestId?: unknown
  messageId?: unknown
  forkedFrom?: unknown
}

export type TranscriptUsageSource = 'unknown' | 'antigravity' | 'transcript'

/** Only a pure ACP mirror can be replaced by Antigravity's native planner usage. */
export function transcriptUsageSource(previous: TranscriptUsageSource, entry: unknown): TranscriptUsageSource {
  if (previous === 'transcript' || !entry || typeof entry !== 'object') return previous
  const record = entry as Record<string, unknown>
  if (record.type !== 'session-meta') return previous
  const binding = record.executionBinding as { driverId?: unknown } | undefined
  if (typeof binding?.driverId === 'string') {
    return binding.driverId === 'antigravity-acp' ? 'antigravity' : 'transcript'
  }
  if (record.runtimeProviderId === 'antigravity-acp') return 'antigravity'
  if (record.runtimeProviderId === null || typeof record.runtimeProviderId === 'string') return 'transcript'
  return previous
}

export function isAntigravityWrapper(entries: readonly unknown[]): boolean {
  let source: TranscriptUsageSource = 'unknown'
  for (const entry of entries) {
    source = transcriptUsageSource(source, entry)
    if (source === 'transcript') return false
  }
  return source === 'antigravity'
}

/** One accumulator per main transcript. Usage and timing can arrive on different blocks. */
export function createTranscriptTimingAccumulator() {
  const totals = {
    totalAPIDuration: 0,
    totalDecodeDuration: 0,
    totalTtftDuration: 0,
    totalTtftCount: 0,
    lastTtftDuration: null as number | null,
  }
  const measured = new Map<string, { api?: true; decode?: true; ttft?: true }>()

  function add(entry: unknown): void {
    if (!entry || typeof entry !== 'object') return
    const record = entry as Record<string, unknown>
    const requestId = typeof record.requestId === 'string' && record.requestId
    if (record.type !== 'assistant' &&
        !(record.type === 'system' && record.subtype === 'api_metrics' && requestId)) return
    const { durationMs, decodeMs, ttftMs } = record
    if (durationMs === undefined && decodeMs === undefined && ttftMs === undefined) return
    if (record.isSidechain || record.isApiErrorMessage || record.error !== undefined) return
    const messageId = (record.message as { id?: unknown } | undefined)?.id
    if (!isBillableUsageRecord({ ...record, messageId })) return

    const key = requestId ? 'r:' + requestId : usageRecordKey({ messageId })
    const seen = (key && measured.get(key)) || {}
    if (!seen.api && validUsageCount(durationMs)) {
      totals.totalAPIDuration += durationMs
      seen.api = true
    }
    if (!seen.decode && validUsageCount(decodeMs)) {
      totals.totalDecodeDuration += decodeMs
      seen.decode = true
    }
    if (!seen.ttft && validUsageCount(ttftMs)) {
      totals.totalTtftDuration += ttftMs
      totals.totalTtftCount++
      totals.lastTtftDuration = ttftMs
      seen.ttft = true
    }
    if (key) measured.set(key, seen)
  }

  return { add, snapshot: () => ({ ...totals }) }
}

/** `1.0.24`, `2.3.4-beta` — anything else marks a log written by something that isn't Claude Code. */
function isSemverPrefix(value: string): boolean {
  return /^\d+\.\d+\.\d/.test(value)
}

/**
 * Whether a line's `usage` should be counted at all. Mirrors ccusage's validity rules: a `version`
 * that isn't semver-ish means a foreign log format, and an id that is present but empty means a
 * malformed line. Deliberately does not reject an empty `model` the way ccusage does — AgentMates
 * files those under `unknown` and still shows their tokens.
 *
 * Only gates token accounting; the entry still counts toward messages and tool calls, which are
 * activity signals rather than billing ones.
 */
export function isBillableUsageRecord(identity: UsageRecordIdentity): boolean {
  if (isForkInheritedUsageRecord(identity)) return false
  if (typeof identity.version === 'string' && !isSemverPrefix(identity.version)) return false
  for (const value of [identity.sessionId, identity.requestId, identity.messageId]) {
    if (typeof value === 'string' && value.length === 0) return false
  }
  return true
}

/**
 * Conversation branches copy the selected prefix into a new transcript so the fork keeps its
 * context. Those lines retain their original usage and carry this provenance marker; the API calls
 * belong to the source session and must not be attributed to the fork a second time.
 */
export function isForkInheritedUsageRecord(record: { forkedFrom?: unknown }): boolean {
  const forkedFrom = record.forkedFrom
  if (!forkedFrom || typeof forkedFrom !== 'object') return false
  const source = forkedFrom as { sessionId?: unknown; messageUuid?: unknown }
  return (
    typeof source.sessionId === 'string' &&
    source.sessionId.length > 0 &&
    typeof source.messageUuid === 'string' &&
    source.messageUuid.length > 0
  )
}

/**
 * Deduplication key for one usage record, or `null` when the line carries no message id to key on
 * (those are always counted, matching ccusage).
 *
 * Claude Code writes one JSONL line per content block of an assistant message — a reply with
 * thinking, text and 12 tool_use blocks is 14 lines — and every one repeats the same complete
 * `usage` object. Counting each line once per block inflated real transcripts by 2.2x.
 */
export function usageRecordKey(
  identity: UsageRecordIdentity,
  suffix = '',
): string | null {
  const messageId = identity.messageId
  if (typeof messageId !== 'string' || !messageId) return null
  const requestId = typeof identity.requestId === 'string' ? identity.requestId : ''
  return `${messageId}\0${requestId}${suffix}`
}

/**
 * What one reply's content-block lines add to a ledger of already-counted usage.
 *
 * The lines of one reply do not necessarily agree: the first block can be written with an
 * all-zero or partial `usage` (output_tokens still 0) and a later line carries the final numbers.
 * Keeping "the first line wins" therefore recorded some replies as ~0 output tokens. Instead each
 * field keeps the largest value any line reported, and a line only contributes what exceeds what
 * was already counted. Identical repeats add nothing; a late-arriving final line adds the rest.
 *
 * `previous` is what had been counted before this line (null for a first sighting) and `total` is
 * the reply's running figure, so tiered pricing can be applied to the whole reply and billed as
 * `cost(total) - cost(previous)` instead of pricing each fragment as a tiny prompt.
 */
type RequestUsage = Required<PricedTokens> & {
  cost?: ReportedCost
  model?: string
  speed?: string
  receipt?: { source: string; time: number }
}

export type UsageIncrement = {
  previous: RequestUsage | null
  total: RequestUsage
  delta: Required<PricedTokens>
  isEmpty: boolean
}

export type UsageLedger = Map<string, RequestUsage>

// Missing request ids still deduplicate blocks inside one file, but do not establish
// that an agent copied the same API request from another transcript.
export function sharedUsageKey(identity: UsageRecordIdentity, suffix = ''): string | null {
  if (typeof identity.requestId !== 'string' || !identity.requestId) return null
  return usageRecordKey(identity, suffix)
}

/** The final cost of one request, in the original unit. No budget fallback or conversion. */
export function requestCosts(model: string, tokens: UsageIncrement['total'], speed?: string): CostTotals {
  if (tokens.cost) {
    const { amount, currency } = tokens.cost
    return { costUSD: currency === 'USD' ? amount : 0, reportedCosts: { [currency]: amount } }
  }
  const costUSD = estimateCostUSD(model, tokens, speed ?? tokens.speed)
  return costUSD === null ? { costUSD: 0, costUnavailable: true } : { costUSD }
}

export function usageIncrementCost(model: string, increment: UsageIncrement, speed?: string): number {
  const { previous, total } = increment
  return requestCosts(model, total, speed).costUSD -
    (previous ? requestCosts(model, previous, previous.speed ?? speed).costUSD : 0)
}

// Daily projections and v11 caches retain their token estimates. Only the
// part covered by final provider receipts is replaced at the range boundary.
export function usageIncrementEstimate(model: string, { total, previous }: UsageIncrement): number {
  return (estimateCostUSD(model, total, total.speed) ?? 0) -
    (previous ? estimateCostUSD(model, previous, previous.speed) ?? 0 : 0)
}

export type ReceiptCoverage = Record<string, {
  reportedCosts: Record<string, number>
  estimateUSD: number
  units: number
}>

export function usageUnits(tokens: PricedTokens): number {
  return tokens.inputTokens + tokens.outputTokens + tokens.cacheReadInputTokens +
    tokens.cacheCreationInputTokens + (tokens.webSearchRequests ?? 0)
}

// A ledger replaces its snapshot on each block. Follow that identity so
// unrelated transcripts reusing an ID, and unkeyed legacy rows, stay distinct.
export function createReceiptCoverage() {
  const baseline = new WeakMap<RequestUsage, RequestUsage>()
  const paid = new Map<RequestUsage, RequestUsage | undefined>()
  function observe({ previous, total }: UsageIncrement, inRange: boolean) {
    if (!inRange && (!previous || baseline.get(previous) === previous)) {
      baseline.set(total, total)
      return
    }
    const before = previous ? baseline.get(previous) : undefined
    if (before) baseline.set(total, before)
    if (!total.cost) return
    if (previous) paid.delete(previous)
    paid.set(total, before)
  }

  function finish(): ReceiptCoverage | undefined {
    if (!paid.size) return
    const result: ReceiptCoverage = Object.create(null)
    for (const [total, before] of paid) {
      const model = total.model ?? 'unknown'
      const { amount, currency } = total.cost!
      const covered: ReceiptCoverage[string] = result[model] ??= { reportedCosts: {}, estimateUSD: 0, units: 0 }
      // An unchanged receipt from before a bounded range is already accounted
      // for. Further token updates on that request still have no extra charge.
      if (before?.cost?.currency !== currency || before?.cost?.amount !== amount) {
        covered.reportedCosts[currency] = (covered.reportedCosts[currency] ?? 0) + amount
      }
      covered.estimateUSD += (estimateCostUSD(model, total, total.speed) ?? 0) -
        (before ? estimateCostUSD(model, before, before.speed) ?? 0 : 0)
      covered.units += usageUnits(total) - (before ? usageUnits(before) : 0)
    }
    paid.clear()
    return result
  }
  return { observe, finish }
}

export function applyReceiptCoverage(models: Record<string, ModelUsage>, families: Iterable<ReceiptCoverage>): void {
  const coveredUnits = new Map<string, number>()
  for (const family of families) {
    for (const [model, covered] of Object.entries(family)) {
      const usage = models[model]
      if (!Object.hasOwn(models, model) || !usage) continue
      coveredUnits.set(model, (coveredUnits.get(model) ?? 0) + covered.units)
      usage.costUSD -= covered.estimateUSD
      for (const [currency, amount] of Object.entries(covered.reportedCosts)) {
        const amounts: Record<string, number> = usage.reportedCosts ??= {}
        amounts[currency] = (amounts[currency] ?? 0) + amount
      }
    }
  }
  for (const [model, units] of coveredUnits) {
    const usage = models[model]!
    const estimate = units >= usageUnits(usage) ? 0 : Math.max(0, usage.costUSD)
    if (usage.reportedCosts && estimate > 0) usage.estimatedCostUSD = estimate
    usage.costUSD = estimate + (usage.reportedCosts?.USD ?? 0)
    if (!validCostAmount(usage.costUSD) || (usage.reportedCosts && !validReportedCosts(usage.reportedCosts))) {
      usage.costUnavailable = true
    } else if (!resolveModelCosts(model)) {
      if (units < usageUnits(usage)) usage.costUnavailable = true
      else if (!usage.reportedCosts) usage.costUnavailable = false
    }
  }
  // A receipt-only placeholder can acquire a model from a later block.
  const unknown = models.unknown
  if (coveredUnits.size && unknown && !unknown.reportedCosts && !usageUnits(unknown)) delete models.unknown
}

function withWebSearch(tokens: PricedTokens): Required<PricedTokens> {
  return { ...tokens, webSearchRequests: tokens.webSearchRequests ?? 0 }
}

export function claimUsageIncrement(
  ledger: UsageLedger,
  key: string | null,
  current: PricedTokens & { cost?: ReportedCost },
  report?: { model: string; speed?: string },
  receipt?: { source: string; time: number },
): UsageIncrement {
  const next = withWebSearch(current)
  const previous = key === null ? undefined : ledger.get(key)
  const total: RequestUsage = previous
    ? {
        inputTokens: Math.max(previous.inputTokens, next.inputTokens),
        outputTokens: Math.max(previous.outputTokens, next.outputTokens),
        cacheReadInputTokens: Math.max(previous.cacheReadInputTokens, next.cacheReadInputTokens),
        cacheCreationInputTokens: Math.max(
          previous.cacheCreationInputTokens,
          next.cacheCreationInputTokens,
        ),
        webSearchRequests: Math.max(previous.webSearchRequests, next.webSearchRequests),
      }
    : next
  // A usage-only tail can correct the bill even when no counter increases.
  // Keep the complete last receipt, including zero, and the original model.
  // A worker can contain an older copy of a parent's receipt. Within one
  // transcript append order wins, across copies prefer the newer timestamp.
  const copied = receipt && previous?.receipt && receipt.source !== previous.receipt.source &&
    receipt.time <= previous.receipt.time
  const cost = copied ? previous?.cost : current.cost ?? previous?.cost
  if (cost) total.cost = cost
  if (receipt || previous?.receipt) total.receipt = copied ? previous?.receipt : receipt ?? previous?.receipt
  if (report) {
    total.model = previous?.model && previous.model !== 'unknown' ? previous.model : report.model
    total.speed = report.speed ?? previous?.speed
  }
  const base = previous ?? withWebSearch({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  })
  const delta: Required<PricedTokens> = {
    inputTokens: total.inputTokens - base.inputTokens,
    outputTokens: total.outputTokens - base.outputTokens,
    cacheReadInputTokens: total.cacheReadInputTokens - base.cacheReadInputTokens,
    cacheCreationInputTokens: total.cacheCreationInputTokens - base.cacheCreationInputTokens,
    webSearchRequests: total.webSearchRequests - base.webSearchRequests,
  }
  const isEmpty =
    cost?.currency === previous?.cost?.currency &&
    cost?.amount === previous?.cost?.amount &&
    delta.inputTokens === 0 &&
    delta.outputTokens === 0 &&
    delta.cacheReadInputTokens === 0 &&
    delta.cacheCreationInputTokens === 0 &&
    delta.webSearchRequests === 0
  // The index coalesces identical blocks. Repeats must not advance the
  // receipt timestamp relative to a correction in a different transcript.
  if (isEmpty && previous?.receipt) total.receipt = previous.receipt
  if (key !== null) ledger.set(key, total)
  return { previous: previous ?? null, total, delta, isEmpty }
}

/**
 * Time actually worked between two consecutive messages, or 0 when the gap is a break rather than
 * a stretch of work. Non-positive gaps (out-of-order timestamps) contribute nothing.
 */
export function activeGapMs(previousMs: number | null, currentMs: number): number {
  if (previousMs === null) return 0
  const gap = currentMs - previousMs
  return gap > 0 && gap <= ACTIVE_SESSION_GAP_MS ? gap : 0
}

/**
 * Estimated dollars for one usage record, or `null` when the model can't be priced. Callers must
 * treat `null` as "exclude from the cost total", never as zero — a zero would quietly understate
 * spend for anyone running mostly third-party models.
 */
export function estimateCostUSD(
  model: string,
  tokens: PricedTokens,
  speed?: string,
): number | null {
  const tierCosts = resolveModelCosts(model, speed)
  if (!tierCosts) return null
  const costs = getPromptLengthCosts(
    tierCosts,
    tokens.inputTokens + tokens.cacheReadInputTokens + tokens.cacheCreationInputTokens,
  )
  return (
    (tokens.inputTokens / 1_000_000) * costs.inputTokens +
    (tokens.outputTokens / 1_000_000) * costs.outputTokens +
    (tokens.cacheReadInputTokens / 1_000_000) * costs.promptCacheReadTokens +
    (tokens.cacheCreationInputTokens / 1_000_000) * costs.promptCacheWriteTokens +
    (tokens.webSearchRequests ?? 0) * costs.webSearchRequests
  )
}
