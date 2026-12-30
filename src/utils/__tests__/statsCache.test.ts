import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateClaudeCodeStatsForRange } from '../stats.js'
import { isAntigravityWrapper, usageReports } from '../usageAccounting.js'
import { getStatsCachePath, getYesterdayDateString, loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } from '../statsCache.js'

let directory: string
let previous: string | undefined

beforeEach(async () => {
  previous = process.env.CLAUDE_CONFIG_DIR
  directory = await mkdtemp(join(tmpdir(), 'stats-cache-upgrade-'))
  process.env.CLAUDE_CONFIG_DIR = directory
})

afterEach(async () => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previous
  await rm(directory, { recursive: true, force: true })
})

test('reported cost corrects a v11 estimate across midnight without losing cached history or replaying tokens', async () => {
  const date = getYesterdayDateString()
  const older = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10)
  const project = join(directory, 'projects', 'fixture')
  const path = join(project, 'live.jsonl')
  const model = 'claude-sonnet-4'
  const block = (uuid: string, timestamp: string, usage: object) => JSON.stringify({
    type: 'assistant', uuid, timestamp, requestId: 'req',
    message: { id: 'reply', role: 'assistant', model, content: [], usage },
  }) + '\n'
  await mkdir(project, { recursive: true })
  const timestamp = date + 'T12:00:00Z'
  const first = block('start', timestamp, { output_tokens: 1_000, cost_usd: 0.25 })
  await writeFile(path, first)
  await utimes(path, new Date(timestamp), new Date(timestamp))
  // The earlier session has been removed. Its 2,000 tokens and $0.03 estimate survive only in v11.
  const days = [older, date]
  const dailyModelTokens = days.map(day => ({ date: day, tokensByModel: { [model]: day === older ? 2_000 : 1_000 } }))
  await writeFile(getStatsCachePath(), JSON.stringify({
    ...await loadStatsCache(), version: 11, lastComputedDate: date, extension: 'keep',
    totalSessions: 2, totalMessages: 2, dailyModelTokens,
    dailyActivity: days.map(date => ({ date, sessionCount: 1, messageCount: 1, toolCallCount: 0 })),
    modelUsage: { [model]: {
      inputTokens: 0, outputTokens: 3_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      webSearchRequests: 0, costUSD: 0.045, contextWindow: 0, maxOutputTokens: 0,
    } },
  }))
  async function check(reported: Record<string, number>, usd: number) {
    const stats = await aggregateClaudeCodeStatsForRange('all')
    const usage = stats.modelUsage[model]!
    expect(usage.reportedCosts).toEqual(reported)
    expect(usage.estimatedCostUSD).toBeCloseTo(0.03, 10)
    expect(usage.costUSD).toBeCloseTo(usd, 10)
    expect(usage.outputTokens).toBe(3_000)
    expect(stats.dailyModelTokens).toEqual(dailyModelTokens)
    expect(stats.totalSessions).toBe(2)
    expect(JSON.parse(await readFile(getStatsCachePath(), 'utf8')).extension).toBe('keep')
  }
  await check({ USD: 0.25 }, 0.28)
  const cache = JSON.parse(await readFile(getStatsCachePath(), 'utf8'))
  const family = Object.keys(cache.receiptCoverage)[0]!
  cache.receiptCoverage[family][model].reportedCosts.USD = -1
  await writeFile(getStatsCachePath(), JSON.stringify(cache))
  await check({ USD: 0.25 }, 0.28)
  cache.receiptCoverage[family][model].reportedCosts = {}
  await writeFile(getStatsCachePath(), JSON.stringify(cache))
  await check({ USD: 0.25 }, 0.28)
  await rm(path)
  await check({ USD: 0.25 }, 0.28)
  await writeFile(path, first)
  const now = new Date().toISOString()
  const correction = { cost: { amount: 0, currency: 'CAD' } }
  await appendFile(path, block('late', now, correction) + block('duplicate', now, correction))
  await check({ CAD: 0 }, 0.03)
  await check({ CAD: 0 }, 0.03)
})

test('a late zero receipt moves just its unpriced cached tokens to the newly identified model', async () => {
  const date = getYesterdayDateString()
  const project = join(directory, 'projects', 'fixture')
  const path = join(project, 'late.jsonl')
  const model = 'claude-sonnet-4'
  const block = (requestId: string, usage: object, name?: string) => JSON.stringify({
    type: 'assistant', uuid: requestId + (name ?? ''), requestId,
    timestamp: name ? new Date().toISOString() : date + 'T12:00:00Z',
    message: { id: 'reply', role: 'assistant', model: name, content: [], usage },
  }) + '\n'
  await mkdir(project, { recursive: true })
  await writeFile(path,
    block('pending', { output_tokens: 11, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 }) +
    block('other', { output_tokens: 3 }))
  const initial = await aggregateClaudeCodeStatsForRange('all')
  expect(initial.modelUsage.unknown?.outputTokens).toBe(14)
  const saved = await readFile(getStatsCachePath(), 'utf8')
  await appendFile(path, block('pending', { cost: 0, currency: 'XYZ' }, model))
  for (const range of ['7d', 'all', 'all'] as const) {
    const stats = await aggregateClaudeCodeStatsForRange(range)
    expect(stats.modelUsage[model], range).toMatchObject({
      outputTokens: 11, cacheReadInputTokens: 10, cacheCreationInputTokens: 5,
      reportedCosts: { XYZ: 0 }, costUSD: 0,
    })
    expect(stats.modelUsage.unknown).toMatchObject({ outputTokens: 3, cacheReadInputTokens: 0 })
    expect(stats.unpricedModels).toEqual(['unknown'])
    expect(stats.dailyModelTokens).toEqual([{ date, tokensByModel: { [model]: 26, unknown: 3 } }])
  }
  expect(await readFile(getStatsCachePath(), 'utf8')).toBe(saved)
})

test('a legacy v11 cache recovers the final model and a zero receipt already present in its prefix', async () => {
  const date = getYesterdayDateString()
  const project = join(directory, 'projects', 'legacy')
  const path = join(project, 'old.jsonl')
  const timestamp = date + 'T10:00:00Z'
  const model = 'claude-sonnet-4'
  const usage = { input_tokens: 12, cache_read_input_tokens: 7, cost_usd: 0 }
  const block = (uuid: string, name?: string) => JSON.stringify({
    type: 'assistant', uuid, requestId: 'req', timestamp,
    message: { id: 'reply', role: 'assistant', model: name, content: [], usage },
  }) + '\n'
  await mkdir(project, { recursive: true })
  await writeFile(path, block('first') + block('identified', model))
  await utimes(path, new Date(timestamp), new Date(timestamp))
  // Before receipts were tracked the second block added no counters.
  await writeFile(getStatsCachePath(), JSON.stringify({
    ...await loadStatsCache(), version: 11, lastComputedDate: date,
    dailyActivity: [{ date, sessionCount: 1, messageCount: 2, toolCallCount: 0 }],
    dailyModelTokens: [{ date, tokensByModel: { unknown: 19 } }],
    modelUsage: { unknown: {
      inputTokens: 12, outputTokens: 0, cacheReadInputTokens: 7, cacheCreationInputTokens: 0,
      webSearchRequests: 0, costUSD: 0, contextWindow: 0, maxOutputTokens: 0,
    } },
  }))
  for (const stage of ['discovery', 'reopen']) {
    const stats = await aggregateClaudeCodeStatsForRange('all')
    expect(stats.modelUsage[model], stage).toMatchObject({
      inputTokens: 12, cacheReadInputTokens: 7, reportedCosts: { USD: 0 }, costUSD: 0,
    })
    expect(stats.modelUsage.unknown).toBeUndefined()
    expect(stats.dailyModelTokens).toEqual([{ date, tokensByModel: { [model]: 19 } }])
  }
})

test('an unsafe non-USD total stays unavailable when separate cached receipts are combined', async () => {
  const project = join(directory, 'projects', 'totals')
  await mkdir(project, { recursive: true })
  const model = 'claude-sonnet-4'
  for (const [id, amount] of [['paid', Number.MAX_SAFE_INTEGER], ['retry', 1]] as const) {
    const entry = {
      type: 'assistant', uuid: id, requestId: id, timestamp: getYesterdayDateString() + 'T12:00:00Z',
      message: { id: 'reply', role: 'assistant', model, content: [], usage: {
        input_tokens: 5, cost: { currency: 'CAD', amount },
      } },
    }
    await writeFile(join(project, id + '.jsonl'), JSON.stringify(entry) + '\n')
  }
  for (const range of ['7d', 'all', 'all'] as const) {
    const stats = await aggregateClaudeCodeStatsForRange(range)
    expect(stats.modelUsage[model], range).toMatchObject({ inputTokens: 10, costUnavailable: true })
    expect(stats.unpricedModels).toEqual([model])
  }
})

test('recomputes v8 parent and worker copies once and preserves cache extensions', async () => {
  const date = getYesterdayDateString()
  const project = join(directory, 'projects', 'fixture')
  const workers = join(project, 'parent', 'subagents')
  await mkdir(workers, { recursive: true })
  const entry = JSON.stringify({
    type: 'assistant', uuid: 'block', requestId: 'req', timestamp: date + 'T12:00:00.000Z',
    message: { id: 'reply', role: 'assistant', model: 'fixture', content: [], usage: { output_tokens: 7 } },
  }) + '\n'
  await writeFile(join(project, 'parent.jsonl'), entry)
  await writeFile(join(workers, 'agent-worker.jsonl'), entry)
  const extension = { future: { nested: ['keep'] } }
  const old = {
    ...await loadStatsCache(), version: 8, lastComputedDate: date, extension,
    totalSessions: 1, totalMessages: 1,
    dailyActivity: [{ date, sessionCount: 1, messageCount: 1, toolCallCount: 0, extension }],
    dailyModelTokens: [{ date, tokensByModel: { fixture: 14 }, extension }],
    modelUsage: { fixture: { outputTokens: 14, extension } },
  }
  await writeFile(getStatsCachePath(), JSON.stringify(old))
  for (const attempt of ['rebuild', 'reopen']) {
    const stats = await aggregateClaudeCodeStatsForRange('all')
    expect(stats.modelUsage.fixture?.outputTokens, attempt).toBe(7)
    expect(JSON.parse(await readFile(getStatsCachePath(), 'utf8'))).toMatchObject({
      version: STATS_CACHE_VERSION, extension,
      dailyActivity: [{ date, extension }],
      dailyModelTokens: [{ date, tokensByModel: { fixture: 7 }, extension }],
      modelUsage: { fixture: { outputTokens: 7, extension } },
    })
  }
})

test('rebuilds old Fable estimates from unmodified history and reopens with the same cost', async () => {
  const date = getYesterdayDateString()
  const project = join(directory, 'projects', 'fixture')
  const model = 'claude-fable-5-2'
  const file = join(project, 'session.jsonl')
  await mkdir(project, { recursive: true })
  const entry = JSON.stringify({
    type: 'assistant', uuid: 'block', requestId: 'req', timestamp: date + 'T12:00:00.000Z',
    message: { id: 'reply', role: 'assistant', model, content: [], usage: { output_tokens: 500, speed: 'fast' } },
  }) + '\n'
  await writeFile(file, entry)
  await writeFile(getStatsCachePath(), JSON.stringify({
    ...await loadStatsCache(), version: 9, lastComputedDate: date, extra: 'preserved',
    modelUsage: {
      [model]: {
        inputTokens: 0, outputTokens: 500, costUSD: 0.025, cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0, webSearchRequests: 0, contextWindow: 0, maxOutputTokens: 0,
      },
    },
  }))
  for (const phase of ['upgrade', 'reopen']) {
    const stats = await aggregateClaudeCodeStatsForRange('all')
    expect(stats.modelUsage[model]?.costUSD, phase).toBeCloseTo(0.04, 10)
    expect(await readFile(file, 'utf8')).toBe(entry)
    expect(JSON.parse(await readFile(getStatsCachePath(), 'utf8'))).toMatchObject({ version: STATS_CACHE_VERSION, extra: 'preserved' })
  }
})

test('rebuilds v10 usage when the provider total was hidden by empty cache buckets', async () => {
  const date = getYesterdayDateString()
  const project = join(directory, 'projects', 'fixture')
  await mkdir(project, { recursive: true })
  const model = 'claude-sonnet-4-6'
  const usage = {
    input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  }
  const blocks = ['thinking', 'answer'].map(uuid => JSON.stringify({
    type: 'assistant', uuid, timestamp: date + 'T12:00:00Z', requestId: 'one',
    message: { id: 'reply', role: 'assistant', model, usage, content: [{ type: 'text', text: uuid }] },
  })).join('\n') + '\n'
  const file = join(project, 'cache-write.jsonl')
  await writeFile(file, blocks)
  await writeFile(getStatsCachePath(), JSON.stringify({
    ...await loadStatsCache(), version: 10, lastComputedDate: date, extension: 'keep',
    dailyModelTokens: [{ date, tokensByModel: { [model]: 120 } }],
  }))
  for (const phase of ['upgrade', 'reopen']) {
    const stats = await aggregateClaudeCodeStatsForRange('all')
    expect(stats.dailyModelTokens[0]?.tokensByModel[model], phase).toBe(420)
    expect(stats.modelUsage[model]?.cacheCreationInputTokens).toBe(300)
    expect(stats.modelUsage[model]?.costUSD).toBeCloseTo(0.001725, 10)
    expect(JSON.parse(await readFile(getStatsCachePath(), 'utf8'))).toMatchObject({
      version: STATS_CACHE_VERSION, extension: 'keep',
    })
  }
  expect(await readFile(file, 'utf8')).toBe(blocks)
})

for (const [total, short, long, expected] of [
  [300, 0, 0, 300], [300, 100, 0, 300], [300, 100, 200, 300], [300, 200, 200, 300],
  [undefined, 100, 200, 300], [0, 100, 200, 300], [-1, 100, 200, 300], [0, Number.MAX_SAFE_INTEGER, 1, 0],
] as const) {
  test(`reconciles cache total ${total} with duration buckets ${short} and ${long} once`, () => {
    const usage = {
      cache_creation_input_tokens: total,
      cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
    }
    const reports = usageReports('parent', {
      ...usage, iterations: [{ ...usage, type: 'advisor_message', model: 'advisor' }],
    })
    expect(reports.map(report => report.tokens.cacheCreationInputTokens)).toEqual([expected, expected])
  })
}

test('does not overwrite a future cache even if it arrived after the read', async () => {
  const cache = await loadStatsCache()
  const original = JSON.stringify({ ...cache, version: cache.version + 1, extension: 'future' }, null, 2)
  await writeFile(getStatsCachePath(), original)
  await saveStatsCache(cache)
  expect(await readFile(getStatsCachePath(), 'utf8')).toBe(original)
  await saveStatsCache(await loadStatsCache())
  expect(await readFile(getStatsCachePath(), 'utf8')).toBe(original)
})

test('rebuilds damaged daily rows without losing well-formed extensions', async () => {
  const empty = await loadStatsCache()
  const date = getYesterdayDateString()
  const activity = { date, sessionCount: 1, messageCount: 2, toolCallCount: 0 }
  const broken = {
    ...empty, lastComputedDate: date, extra: { retained: true },
    dailyActivity: [null, { ...activity, comment: 'retained' }],
    dailyModelTokens: [{ date, tokensByModel: { old: -4 } }],
  }
  await writeFile(getStatsCachePath(), JSON.stringify(broken))
  expect((await loadStatsCache()).lastComputedDate).toBeNull()
  await saveStatsCache({ ...empty, lastComputedDate: date, dailyActivity: [activity] })
  expect(JSON.parse(await readFile(getStatsCachePath(), 'utf8'))).toMatchObject({
    extra: broken.extra, dailyActivity: [{ ...activity, comment: 'retained' }], dailyModelTokens: [],
  })
})

test.each([
  { modelUsage: { opus: null } },
  { modelUsage: { opus: { inputTokens: '7' } } },
  { hourCounts: { 12: '3' } },
  { hourCounts: { 24: 1 } },
  { toolUsage: { Edit: -1 } },
  { skillUsage: [] },
])('rejects damaged cached counters %j before aggregation', async damaged => {
  const cache = { ...await loadStatsCache(), lastComputedDate: getYesterdayDateString(), ...damaged }
  await writeFile(getStatsCachePath(), JSON.stringify(cache))
  expect((await loadStatsCache()).lastComputedDate).toBeNull()
})

test('keeps independent counters when malformed usage precedes a valid cumulative block', () => {
  const invalid = JSON.parse('{"input_tokens":-10,"output_tokens":"99","cache_read_input_tokens":1e400,"cache_creation":{"ephemeral_5m_input_tokens":5,"ephemeral_1h_input_tokens":-1},"speed":false}')
  expect(usageReports('m', invalid)[0]).toEqual({
    model: 'm', speed: undefined, suffix: '',
    tokens: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 5, webSearchRequests: 0 },
  })
})

test('requires explicit Antigravity provenance to omit an ACP wrapper', () => {
  const native = { type: 'session-meta', runtimeProviderId: 'antigravity-acp' }
  expect(isAntigravityWrapper([native, { type: 'user' }])).toBe(true)
  expect(isAntigravityWrapper([{ type: 'session-meta', runtimeModelId: 'gemini-4-neon' }])).toBe(false)
  expect(isAntigravityWrapper([native, { type: 'session-meta', runtimeProviderId: null }])).toBe(false)
})
