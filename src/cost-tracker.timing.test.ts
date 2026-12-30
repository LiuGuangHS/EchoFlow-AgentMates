import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import {
  addToTotalGenerationDuration,
  getSessionId,
  resetCostState,
  resetTotalDurationStateAndCost_FOR_TESTS_ONLY,
} from './bootstrap/state.js'
import costCommand from './commands/cost/index.js'
import {
  addToTotalSessionCost,
  getSessionUsageSnapshot,
  restoreCostStateForSession,
  saveCurrentSessionCosts,
} from './cost-tracker.js'
import { normalizeUsage } from './services/api/emptyUsage.js'
import * as auth from './utils/auth.js'
import { getCurrentProjectConfig } from './utils/config.js'
import { calculateUSDCost } from './utils/modelCost.js'

// In test mode the current project is an in-memory fixture.
let previous: Record<string, unknown>
beforeEach(() => {
  expect(process.env.NODE_ENV).toBe('test')
  previous = { ...getCurrentProjectConfig() }
  resetCostState()
})

afterEach(() => {
  mock.restore()
  const config = getCurrentProjectConfig()
  for (const key of Object.keys(config)) Reflect.deleteProperty(config, key)
  Object.assign(config, previous)
  resetCostState()
})

async function runCost() {
  spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(false)
  const { call } = await costCommand.load()
  const result = await call('', {} as never)
  if (result.type !== 'text') throw new Error('Expected a text cost breakdown')
  return result.value
}

function recordUsage(model: string) {
  const usage = normalizeUsage({ input_tokens: 35, output_tokens: 7 })
  const cost = calculateUSDCost(model, usage)
  addToTotalSessionCost(cost, usage, model)
  return cost
}

function recordReceipt(model: string, amount: number, currency: string) {
  const usage = normalizeUsage({ input_tokens: 35, output_tokens: 7, cost: { amount, currency } })
  const cost = calculateUSDCost(model, usage)
  return addToTotalSessionCost(cost, usage, model)
}

test('/cost preserves reported costs over local estimates, zero and separate currencies on resume', async () => {
  expect(recordReceipt('claude-sonnet-4-6', 0.000007, 'USD')).toBe(0.000007)
  expect(recordReceipt('custom-model', 0, 'USD')).toBe(0)
  recordReceipt('custom-model', 0.1, 'CNY')
  recordReceipt('custom-model', 0.2, 'CNY')
  for (const stage of ['live', 'resumed']) {
    if (stage === 'resumed') {
      saveCurrentSessionCosts()
      resetCostState()
      expect(restoreCostStateForSession(getSessionId())).toBe(true)
    }
    const output = await runCost()
    expect(output.split('\n')[0]).toContain('0.000007 USD + 0.3 CNY')
    expect(output).toContain('0 USD + 0.3 CNY')
    expect(output).not.toMatch(/estimated|price unavailable|\$/i)
    expect(getSessionUsageSnapshot()).toMatchObject({
      costKind: 'reported', hasUnknownModelCost: false, costDisplay: '0.000007 USD + 0.3 CNY',
      models: [
        { model: 'claude-sonnet-4-6', costKind: 'reported', costDisplay: '0.000007 USD' },
        { model: 'custom-model', costKind: 'reported', costDisplay: '0 USD + 0.3 CNY' },
      ],
    })
  }
})

test('/cost keeps an unsafe currency subtotal unavailable across resume even with a valid USD budget', async () => {
  const model = 'claude-sonnet-4-6'
  recordReceipt(model, Number.MAX_SAFE_INTEGER, 'CAD')
  recordReceipt(model, 1, 'CAD')
  for (const stage of ['live', 'resumed']) {
    if (stage === 'resumed') {
      saveCurrentSessionCosts()
      resetCostState()
      expect(restoreCostStateForSession(getSessionId())).toBe(true)
      recordReceipt(model, 0, 'CAD')
    }
    expect(getSessionUsageSnapshot()).toMatchObject({
      costDisplay: 'n/a', hasUnknownModelCost: true, models: [{ costDisplay: 'n/a' }],
    })
    expect(await runCost()).not.toContain('CAD')
  }
})

test('/cost separates reported costs and estimates of the same model and preserves old settings', async () => {
  const model = 'claude-sonnet-4-6'
  recordUsage(model)
  saveCurrentSessionCosts()
  Object.assign(getCurrentProjectConfig().lastModelUsage![model]!, { fixture: { keep: true } })
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  recordReceipt(model, 1.2, 'CAD')
  recordUsage(model)
  saveCurrentSessionCosts()
  expect(getCurrentProjectConfig().lastModelUsage![model]).toMatchObject({ fixture: { keep: true } })
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot()).toMatchObject({
    hasUnknownModelCost: false, costKind: 'mixed', costDisplay: '1.2 CAD + ~$0.0004',
    models: [{ costKind: 'mixed', inputTokens: 105, outputTokens: 21, costDisplay: '1.2 CAD + ~$0.0004' }],
  })
  expect((await runCost()).split('\n')[0]).toContain('1.2 CAD + ~$0.0004')
})

test('reported costs cannot turn unknown earlier or later calls into a free session', async () => {
  for (const order of ['before', 'after']) {
    resetCostState()
    if (order === 'before') recordUsage('vendor-x')
    recordReceipt('vendor-x', 0, 'USD')
    if (order === 'after') recordUsage('vendor-x')
    saveCurrentSessionCosts()
    resetCostState()
    expect(restoreCostStateForSession(getSessionId())).toBe(true)
    expect(getSessionUsageSnapshot()).toMatchObject({
      hasUnknownModelCost: true, costDisplay: 'n/a', models: [{ costDisplay: 'n/a' }],
    })
    expect((await runCost()).split('\n')[0]).not.toMatch(/USD|\$/)
    recordReceipt('vendor-x', 0.3, 'CHF')
    saveCurrentSessionCosts()
    expect(getCurrentProjectConfig().lastModelUsage?.['vendor-x']).toMatchObject({
      costUnavailable: true, reportedCosts: { USD: 0, CHF: 0.3 },
    })
  }
})

test('/cost keeps unknown model tokens but never quotes the fallback used for budgeting', async () => {
  const budget = recordUsage('custom-provider-model')
  expect(budget).toBeGreaterThan(0)
  for (const stage of ['live', 'resumed']) {
    if (stage === 'resumed') {
      saveCurrentSessionCosts()
      resetCostState()
      expect(restoreCostStateForSession(getSessionId())).toBe(true)
    }
    const output = await runCost()
    expect(output).toContain('35 input, 7 output')
    expect(output).not.toContain('$')
    expect(getSessionUsageSnapshot()).toMatchObject({
      totalCostUSD: budget, costDisplay: 'n/a', hasUnknownModelCost: true,
      models: [{ model: 'custom-provider-model', costUSD: budget, costDisplay: 'n/a' }],
    })
  }
})

test('mixed sessions show only priced model estimates after a save and resume', async () => {
  recordUsage('us.anthropic.claude-sonnet-4-6-v1:0')
  recordUsage('claude-sonnet-4-6')
  recordUsage('third-party')
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  const output = await runCost()
  expect(output.split('\n')[0]).not.toContain('$')
  expect(output).toMatch(/claude-sonnet-4-6: +70 input, 14 output.*\$0\.0004.*estimated/i)
  expect(output.match(/\$/g)).toHaveLength(1)
  const snapshot = getSessionUsageSnapshot()
  expect(snapshot.hasUnknownModelCost).toBe(true)
  expect(snapshot.models.map(item => item.costDisplay)).toEqual(['$0.0002', '$0.0002', 'n/a'])
})

test('switching sessions replaces stale prices, models and unknown flags even for legacy totals', async () => {
  recordUsage('claude-sonnet-4-6')
  saveCurrentSessionCosts()
  recordUsage('unknown-model')
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect((await runCost()).split('\n')[0]).toMatch(/\$0\.0002.*estimated/i)
  expect(getSessionUsageSnapshot().hasUnknownModelCost).toBe(false)

  Object.assign(getCurrentProjectConfig(), {
    lastModelUsage: undefined, lastCost: 1.25,
    lastTotalInputTokens: undefined, lastTotalOutputTokens: undefined,
  })
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot()).toMatchObject({
    hasUnknownModelCost: true, models: [], totalCostUSD: 1.25, costDisplay: 'n/a',
  })
  recordUsage('claude-sonnet-4-6')
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect((await runCost()).split('\n')[0]).not.toContain('$')
  resetCostState()
  expect(await runCost()).toContain('$0.0000')
})

test('a legacy session with only aggregate counts retains its tokens across the next resume', async () => {
  Object.assign(getCurrentProjectConfig(), {
    lastSessionId: getSessionId(), lastCost: 0, lastModelUsage: undefined,
    lastTotalInputTokens: 72, lastTotalOutputTokens: 9,
    lastTotalCacheCreationInputTokens: 30, lastTotalCacheReadInputTokens: 25,
    lastTotalWebSearchRequests: 1,
  })
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(await runCost()).toContain('72 input, 9 output, 25 cache read, 30 cache write, 1 web search')
  recordUsage('claude-sonnet-4-6')
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot()).toMatchObject({
    totalInputTokens: 107, totalOutputTokens: 16, totalCacheCreationInputTokens: 30,
    totalCacheReadInputTokens: 25, totalWebSearchRequests: 1, hasUnknownModelCost: true,
  })
})

test('a model with missing historical cost never reports a free session', async () => {
  Object.assign(getCurrentProjectConfig(), {
    lastSessionId: getSessionId(), lastCost: undefined,
    lastModelUsage: { 'claude-sonnet-4-6': { inputTokens: 23, outputTokens: 14 } },
  })
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  const output = await runCost()
  expect(output).toContain('23 input, 14 output, 0 cache read, 0 cache write')
  expect(output).not.toMatch(/NaN|\$/)
  expect(getSessionUsageSnapshot().costDisplay).toBe('n/a')
  recordUsage('claude-sonnet-4-6')
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(await runCost()).not.toContain('$')
})

test('unpriced IDs stay separate from a priced model with a similar name across resumes', async () => {
  recordUsage('claude-opus-5')
  recordUsage('lab-claude-opus-5-custom')
  recordUsage('claude-opus-5-99')
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  const output = await runCost()
  expect(output).toContain('lab-claude-opus-5-custom:  35 input')
  expect(output).toContain('claude-opus-5-99:  35 input')
  expect(output.match(/\$/g)).toHaveLength(1)
  expect(getSessionUsageSnapshot().hasUnknownModelCost).toBe(true)
})

test('custom model IDs are counted independently of built-in object names', async () => {
  for (const name of ['constructor', '__proto__']) {
    expect(recordUsage(name)).toBeGreaterThan(0)
  }
  saveCurrentSessionCosts()
  resetCostState()
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot().totalInputTokens).toBe(70)
  const output = await runCost()
  expect(output.match(/35 input, 7 output/g)).toHaveLength(2)
  expect(output).not.toContain('$')
})

const empty = { totalDecodeDuration: 0, totalTtftDuration: 0, totalTtftCount: 0, lastTtftDuration: null }

test('round trips request totals and a zero last wait, keeping the older aggregate and project extensions', () => {
  Object.assign(getCurrentProjectConfig(), { extension: { persist: true } })
  expect(getSessionUsageSnapshot()).toMatchObject(empty)
  addToTotalGenerationDuration(321, 62)
  addToTotalGenerationDuration(129, 0)
  const expected = { totalDecodeDuration: 450, totalTtftDuration: 62, totalTtftCount: 2, lastTtftDuration: 0 }
  expect(getSessionUsageSnapshot()).toMatchObject(expected)
  saveCurrentSessionCosts()
  expect(getCurrentProjectConfig()).toMatchObject({
    lastTtftDuration: 62, lastTtftCount: 2, lastRequestTtftDuration: 0, extension: { persist: true },
  })
  resetCostState()
  expect(restoreCostStateForSession('another-session')).toBe(false)
  expect(getSessionUsageSnapshot()).toMatchObject(empty)
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot()).toMatchObject(expected)
  addToTotalGenerationDuration(8, 11)
  expect(getSessionUsageSnapshot()).toMatchObject({
    totalDecodeDuration: 458, totalTtftDuration: 73, totalTtftCount: 3, lastTtftDuration: 11,
  })
  resetTotalDurationStateAndCost_FOR_TESTS_ONLY()
  expect(getSessionUsageSnapshot()).toMatchObject(empty)
})

test('an older total without a count remains readable and never skews the first measured average', () => {
  Object.assign(getCurrentProjectConfig(), {
    lastSessionId: getSessionId(), lastTtftDuration: 900, lastDecodeDuration: 600,
    lastTtftCount: undefined, lastRequestTtftDuration: undefined,
  })
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  expect(getSessionUsageSnapshot()).toMatchObject({ ...empty, totalTtftDuration: 900, totalDecodeDuration: 600 })
  addToTotalGenerationDuration(70, 19)
  expect(getSessionUsageSnapshot()).toMatchObject({
    totalDecodeDuration: 670, totalTtftDuration: 19, totalTtftCount: 1, lastTtftDuration: 19,
  })
})

test('broken statistics cannot introduce invalid counts, decode spans or latest waits', () => {
  Object.assign(getCurrentProjectConfig(), {
    lastSessionId: getSessionId(), lastTtftDuration: -88, lastDecodeDuration: NaN,
    lastTtftCount: 1.5, lastRequestTtftDuration: -4,
  })
  expect(restoreCostStateForSession(getSessionId())).toBe(true)
  addToTotalGenerationDuration(-1, Infinity)
  expect(getSessionUsageSnapshot()).toMatchObject(empty)
})
