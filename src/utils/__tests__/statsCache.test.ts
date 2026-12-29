import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
