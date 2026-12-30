import { describe, expect, test } from 'bun:test'
import type { ApiClient } from '../../core/client'
import { phoneScreen } from '../test/phoneScreen'
import {
  categoryRows,
  contextSummary,
  fetchContextInspection,
  formatCacheHit,
  menuContextLine,
  parseContextInspection,
  parseSessionUsage,
  timingRows,
  usageRows,
  withRuntimeUsage,
  type ContextSnapshot,
} from './contextUsage'

const snapshot = (patch: Partial<ContextSnapshot> = {}): ContextSnapshot => ({
  used: 76_000,
  window: 200_000,
  categories: [],
  estimate: false,
  ...patch,
})

describe('parseContextInspection', () => {
  const live = {
    context: {
      totalTokens: 76_123,
      rawMaxTokens: 200_000,
      maxTokens: 167_000,
      model: ' claude-x ',
      categories: [
        { name: 'Messages', tokens: 50_000 },
        { name: 'Skills', tokens: 900, isDeferred: true },
        { name: 'Free space', tokens: 100_000 },
        { name: 'broken' },
      ],
    },
  }
  test('实时上下文：窗口取 rawMaxTokens，去掉延迟加载项和坏条目', () => {
    expect(parseContextInspection(live)).toEqual({
      used: 76_123,
      window: 200_000,
      categories: [
        { name: 'Messages', tokens: 50_000 },
        { name: 'Free space', tokens: 100_000 },
      ],
      model: 'claude-x',
      estimate: false,
    })
  })
  test('rawMaxTokens 缺失时退回 maxTokens', () => {
    expect(parseContextInspection({ context: { totalTokens: 10, maxTokens: 50 } })?.window).toBe(50)
  })
  test('只有 transcript 估算时标为 estimate；实时和估算同时有以实时为准', () => {
    expect(parseContextInspection({ contextEstimate: { totalTokens: 5, rawMaxTokens: 100 } })?.estimate).toBe(true)
    const both = parseContextInspection({ ...live, contextEstimate: { totalTokens: 1, rawMaxTokens: 1 } })
    expect(both).toMatchObject({ used: 76_123, estimate: false })
  })
  test('没有可用数据或数字非法返回 null', () => {
    expect(parseContextInspection(null)).toBeNull()
    expect(parseContextInspection({})).toBeNull()
    expect(parseContextInspection({ context: { totalTokens: 'many' } })).toBeNull()
    expect(parseContextInspection({ context: { totalTokens: -1 } })).toBeNull()
    expect(parseContextInspection({ context: { totalTokens: 10, rawMaxTokens: 0, maxTokens: 0 } })?.window).toBeUndefined()
  })
})

describe('parseSessionUsage', () => {
  test('unknown model prices never pass the fallback amount to the sheet', () => {
    const usage = { totalInputTokens: 5, totalOutputTokens: 7, costDisplay: '$9.99', hasUnknownModelCost: true }
    const stats = parseSessionUsage({ usage })
    expect(stats?.cost).toBeUndefined()
    expect(stats?.cacheHitRate).toBe(0)
    const runtimeUsage = { cost: { amount: 0, currency: 'CNY' } }
    expect(parseSessionUsage({ usage, runtimeUsage })?.cost).toBe('0 CNY')
  })

  test('the context sheet distinguishes unknown prices, estimated cost and reported zero', () => {
    phoneScreen(`
      const { ContextSheet } = require('./src/ui/chat/ContextSheet')
      const { parseSessionUsage } = require('./src/ui/chat/contextUsage')
      const usage = { totalInputTokens: 1, costDisplay: '$9.99', hasUnknownModelCost: true }
      const show = body => JSON.stringify(ContextSheet({
        visible: true, onClose() {}, summary: { source: null }, stats: parseSessionUsage(body),
      }))
      const unknown = show({ usage })
      assert.match(unknown, /报价未知/)
      assert.doesNotMatch(unknown, /9[.]99/)
      const mixed = show({ usage: { ...usage, models: [{ model: 'one' }, { model: 'two' }] } })
      assert.match(mixed, /含未知报价/)
      assert.doesNotMatch(mixed, /9[.]99/)
      const estimate = show({ usage: { ...usage, hasUnknownModelCost: false } })
      assert.match(estimate, /估算费用.*9[.]99/)
      const reported = show({ runtimeUsage: { cost: { amount: 0, currency: 'CNY' } }, usage })
      assert.match(reported, /会话费用.*0 CNY/)
      assert.doesNotMatch(reported, /估算费用|9[.]99/)
    `)
  })

  test('session cost provenance: the sheet keeps zero-token reports and mixed amounts verbatim', () => {
    phoneScreen(`
      const { ContextSheet } = require('./src/ui/chat/ContextSheet')
      const { parseSessionUsage } = require('./src/ui/chat/contextUsage')
      const show = usage => JSON.stringify(ContextSheet({
        visible: true, onClose() {}, summary: { source: null }, stats: parseSessionUsage({ usage }),
      }))
      const reported = show({ totalInputTokens: 0, totalOutputTokens: 0, costKind: 'reported', costDisplay: '0.000007 USD' })
      assert.match(reported, /会话费用（服务商回报）.*0[.]000007 USD/)
      assert.doesNotMatch(reported, /估算/)
      const mixed = show({ totalInputTokens: 1, costKind: 'mixed', costDisplay: '0.14 CAD + ~$0.0002' })
      assert.match(mixed, /费用含估算.*0[.]14 CAD [+] ~[$]0[.]0002/)
    `)
  })

  test('session cost provenance: the sheet withholds unpriced and ambiguous amounts but keeps known models', () => {
    phoneScreen(`
      const { ContextSheet } = require('./src/ui/chat/ContextSheet')
      const { parseSessionUsage } = require('./src/ui/chat/contextUsage')
      const stats = parseSessionUsage({ usage: {
        totalInputTokens: 4, hasUnknownModelCost: true, totalCostUSD: 99.99, costDisplay: '$99.99',
        models: [
          { model: 'legacy', costDisplay: '$88.88' },
          { model: 'unknown', costDisplay: 'n/a', costUSD: 11.1098 },
          { model: 'free', costKind: 'reported', costDisplay: '0 USD' },
          { model: 'priced', costKind: 'estimate', costDisplay: '$0.0002' },
        ],
      } })
      const sheet = JSON.stringify(ContextSheet({ visible: true, onClose() {}, summary: { source: null }, stats }))
      assert.match(sheet, /含未知报价/)
      assert.doesNotMatch(sheet, /99[.]99|88[.]88|11[.]1098|n[/]a/)
      assert.match(sheet, /free.*服务商回报费用.*0 USD/)
      assert.match(sheet, /priced.*估算.*[$]0[.]0002/)
    `)
  })

  test('session cost provenance: missing prices and empty estimates never become receipts', () => {
    for (const costDisplay of [undefined, ' ', ' N/A ']) {
      const usage = { totalInputTokens: 1, totalCostUSD: 7, costDisplay }
      expect(parseSessionUsage({ usage })).toEqual({ tokensPerSecond: null, cacheHitRate: 0 })
    }
    expect(parseSessionUsage({ usage: { costKind: 'estimate', costDisplay: '$0.0000' } })).toBeNull()
  })

  test.each([undefined, '  ', ' n/a ', ' N/A '])(
    'session cost provenance: hides unmarked model prices when the total is %p despite a clear flag',
    (costDisplay) => {
      const stats = parseSessionUsage({ usage: {
        source: 'transcript', totalInputTokens: 1, hasUnknownModelCost: false, costDisplay,
        models: [
          { model: 'legacy', costDisplay: '$88.88' },
          { model: 'unpriced', costKind: 'estimate', costDisplay: ' n/A ' },
          { model: 'free', costKind: 'reported', costDisplay: '0 CHF' },
          { model: 'priced', costKind: 'estimate', costDisplay: '$0.0002' },
          { model: 'mixed', costKind: 'mixed', costDisplay: '2 JPY + ~$0.0004' },
        ],
      } })
      expect(stats?.cost).toBeUndefined()
      expect(stats?.modelCosts).toEqual([
        { model: 'free', costKind: 'reported', cost: '0 CHF' },
        { model: 'priced', costKind: 'estimate', cost: '$0.0002' },
        { model: 'mixed', costKind: 'mixed', cost: '2 JPY + ~$0.0004' },
      ])
    }
  )

  test('session cost provenance: keeps unmarked historical estimates when the total is available', () => {
    const stats = parseSessionUsage({ usage: {
      source: 'transcript', totalInputTokens: 1, hasUnknownModelCost: false, costDisplay: '$0.0006',
      models: [{ model: 'one', costDisplay: '$0.0002' }, { model: 'two', costDisplay: '$0.0004' }],
    } })
    expect(stats).toMatchObject({
      costKind: 'estimate', cost: '$0.0006',
      modelCosts: [
        { model: 'one', costKind: 'estimate', cost: '$0.0002' },
        { model: 'two', costKind: 'estimate', cost: '$0.0004' },
      ],
    })
  })

  test('AGY inspections carry session counters and the original currency without invented cache or speed', () => {
    const runtimeUsage = {
      sessionUsage: { inputTokens: 19, outputTokens: 7 },
      cost: { amount: 0.014, currency: 'CAD' }, contextUsed: 20, contextSize: 80,
    }
    expect(parseSessionUsage({ runtimeUsage })).toEqual({
      sessionUsage: runtimeUsage.sessionUsage, cost: '0.014 CAD', costKind: 'reported', cacheHitRate: null, tokensPerSecond: null,
    })
    expect(parseSessionUsage({ runtimeUsage: { contextUsed: 20, contextSize: 80 } })).toBeNull()
    expect(parseSessionUsage({ runtimeUsage: { cost: { amount: -1, currency: 'CNY' } } })).toBeNull()
  })
  test('API duration stays the session-rate denominator and cumulative TTFT is not an average', () => {
    expect(parseSessionUsage({ usage: {
      totalOutputTokens: 100, totalAPIDuration: 5000, totalDecodeDuration: 1000, totalTtftDuration: 2500,
    } })).toMatchObject({ tokensPerSecond: 20, totalTtftMs: 2500 })
  })
  test('TTFT uses the measured request count, preserves real zero and ignores missing or corrupt denominators', () => {
    const usage = { totalTtftDuration: 1200, totalTtftCount: 3, lastTtftDuration: 0 }
    expect(parseSessionUsage({ usage })).toMatchObject({ latency: { count: 3, average: 400, last: 0 } })
    expect(parseSessionUsage({ usage: { ...usage, totalTtftDuration: 0 } })).toMatchObject({ latency: { average: 0 } })
    for (const totalTtftCount of [undefined, 0, -2, 1.2, '3']) {
      expect(parseSessionUsage({ usage: { ...usage, totalTtftCount, totalOutputTokens: 1 } })?.latency).toBeUndefined()
    }
  })
  test('速度按输出 token ÷ API 时长，命中率按提示侧计算', () => {
    const stats = parseSessionUsage({
      usage: {
        totalInputTokens: 100,
        totalOutputTokens: 600,
        totalCacheReadInputTokens: 300,
        totalCacheCreationInputTokens: 100,
        totalAPIDuration: 12_000,
        costDisplay: '$0.42',
      },
    })
    expect(stats).toEqual({ tokensPerSecond: 50, cacheHitRate: 0.6, cost: '$0.42', costKind: 'estimate' })
  })
  test('没有 API 时长不编速度；什么都没产生返回 null', () => {
    expect(parseSessionUsage({ usage: { totalInputTokens: 10, totalOutputTokens: 5 } })?.tokensPerSecond).toBeNull()
    expect(parseSessionUsage({ usage: { totalInputTokens: 0, totalOutputTokens: 0 } })).toBeNull()
    expect(parseSessionUsage({})).toBeNull()
  })
})

describe('fetchContextInspection', () => {
  const clientWith = (handler: (path: string) => unknown) =>
    ({
      get: async (path: string) => {
        const value = handler(path)
        if (value instanceof Error) throw value
        return value
      },
    }) as unknown as Pick<ApiClient, 'get'>

  test('两路请求各取各的，路径带会话 id 并转义', async () => {
    const paths: string[] = []
    const result = await fetchContextInspection(
      clientWith((path) => {
        paths.push(path)
        return path.includes('usageOnly')
          ? { usage: { totalInputTokens: 1, totalOutputTokens: 1 } }
          : { context: { totalTokens: 9, rawMaxTokens: 90 } }
      }),
      'a/b'
    )
    expect(paths.sort()).toEqual([
      '/api/sessions/a%2Fb/inspection?includeContext=0&usageOnly=1',
      '/api/sessions/a%2Fb/inspection?includeContext=1&contextOnly=1',
    ])
    expect(result.snapshot).toMatchObject({ used: 9, window: 90 })
    expect(result.stats).not.toBeNull()
    expect(result.failed).toBe(false)
  })
  test('session cost provenance: the API client distinguishes cold receipts from an empty CLI estimate', () => {
    phoneScreen(`
      const { ApiClient } = require('./src/core/client')
      const { ContextSheet, useContextInspection } = require('./src/ui/chat/ContextSheet')
      const host = { id: 'fixture', name: 'host', url: 'https://fixture.invalid', auth: 'remote' }
      const sessionId = 'cold'
      const page = screen(useContextInspection)
      let usage
      const client = new ApiClient(host, 'fixture', {
        fetch: async url => {
          const active = usage.source === 'current_process'
          const context = active ? { context: { totalTokens: 0 } } : { contextEstimate: { totalTokens: 20 } }
          const body = url.endsWith('usageOnly=1') ? { usage } : context
          return Response.json({ active, status: { sessionId }, ...body })
        },
      })
      const read = async fields => {
        usage = { source: 'transcript', totalInputTokens: 0, totalOutputTokens: 0, ...fields }
        const input = { client, sessionId, active: true, refreshKey: usage }
        page.render(input)
        await tick()
        const result = page.render(input)
        assert.equal(result.loading, false)
        assert.equal(result.failed, false)
        assert.equal(result.snapshot.estimate, usage.source === 'transcript')
        return result.stats
      }
      assert.deepEqual(await read({
        totalInputTokens: 1, hasUnknownModelCost: false, costDisplay: ' n/A ', totalCostUSD: 9,
        models: [{ model: 'legacy', costDisplay: '$9.00' }],
      }), { tokensPerSecond: null, cacheHitRate: 0 })
      const price = { costKind: 'reported', costDisplay: '0 JPY' }
      assert.deepEqual(await read({ ...price, models: [{ model: 'free', ...price }] }), {
        costKind: 'reported', cost: '0 JPY', tokensPerSecond: null, cacheHitRate: null,
      })
      const empty = { source: 'current_process', totalCostUSD: 0, costDisplay: '$0.0000', models: [] }
      assert.equal(await read(empty), null)
      assert.equal(await read({ ...empty, costKind: 'estimate' }), null)
      const stats = await read({
        hasUnknownModelCost: true, totalCostUSD: 3.14, costDisplay: 'n/a',
        models: [
          { model: 'legacy', costDisplay: '$3.14' },
          { model: 'free', ...price },
          { model: 'priced', costKind: 'estimate', costDisplay: '$0.0006' },
        ],
      })
      const sheet = JSON.stringify(ContextSheet({ visible: true, onClose() {}, summary: { source: null }, stats }))
      assert.match(sheet, /含未知报价.*free.*服务商回报费用.*0 JPY.*priced.*估算费用.*[$]0[.]0006/)
      assert.doesNotMatch(sheet, /legacy|3[.]14|n[/]a/)
      page.dispose()
    `)
  })
  test('one successful AGY inspection can recover both parts and drops a mismatched session', async () => {
    const runtimeUsage = { sessionUsage: { inputTokens: 11, outputTokens: 13 }, contextUsed: 0, contextSize: 100 }
    const result = await fetchContextInspection(clientWith(path => path.includes('usageOnly')
      ? { runtimeUsage, status: { sessionId: 's' } }
      : { status: { sessionId: 'other' }, context: { totalTokens: 99 }, runtimeUsage: { cost: { amount: 10, currency: 'USD' } } }
    ), 's')
    expect(result.snapshot).toMatchObject({ used: 0, window: 100 })
    expect(result.stats?.sessionUsage).toEqual(runtimeUsage.sessionUsage)
    expect(result.stats?.cost).toBeUndefined()
  })
  test('retains a reported zero when the matching context response only has window usage', async () => {
    const result = await fetchContextInspection(clientWith(path => ({
      status: { sessionId: 's' },
      runtimeUsage: path.includes('usageOnly')
        ? { cost: { amount: 0, currency: 'JPY' } }
        : { contextUsed: 20, contextSize: 100 },
    })), 's')
    expect(result.snapshot?.used).toBe(20)
    expect(result.stats).toMatchObject({ costKind: 'reported', cost: '0 JPY' })
  })
  test('一路失败不影响另一路；两路都失败才标 failed', async () => {
    const half = await fetchContextInspection(
      clientWith((path) => (path.includes('usageOnly') ? new Error('boom') : { context: { totalTokens: 3 } })),
      's'
    )
    expect(half.snapshot?.used).toBe(3)
    expect(half.stats).toBeNull()
    expect(half.failed).toBe(false)
    const none = await fetchContextInspection(clientWith(() => new Error('down')), 's')
    expect(none).toEqual({ snapshot: null, stats: null, failed: true })
  })
})

describe('contextSummary', () => {
  test('实时数据：已用 / 窗口（百分比），tone ok', () => {
    const summary = contextSummary({ snapshot: snapshot() })
    expect(summary).toMatchObject({
      source: 'live',
      percent: 38,
      percentLabel: '38%',
      headline: '已用 76k / 200k（38%）',
      menuLabel: '上下文 38%',
      tone: 'ok',
      approximate: false,
    })
    expect(summary.fill).toBeCloseTo(0.38)
    expect(summary.notice).toBeUndefined()
  })
  test('窗口未知：只显示已用 token，不显示百分比', () => {
    const summary = contextSummary({ snapshot: snapshot({ window: undefined }) })
    expect(summary).toMatchObject({ headline: '已用 76k', menuLabel: '上下文用量', tone: 'unknown', fill: 0 })
    expect(summary.percent).toBeUndefined()
    expect(summary.percentLabel).toBeUndefined()
  })
  test('快照没给窗口时用模型目录推出的窗口', () => {
    expect(contextSummary({ snapshot: snapshot({ window: undefined }), window: 100_000 }).percent).toBe(76)
  })
  test('tone 阈值：79 ok / 80 warn / 94 warn / 95 full', () => {
    const at = (percent: number) => contextSummary({ snapshot: snapshot({ used: percent * 1000, window: 100_000 }) })
    expect(at(79).tone).toBe('ok')
    expect(at(80).tone).toBe('warn')
    expect(at(94).tone).toBe('warn')
    expect(at(95).tone).toBe('full')
  })
  test('按四舍五入后的百分比判 tone，标签与颜色一致', () => {
    const summary = contextSummary({ snapshot: snapshot({ used: 79_600, window: 100_000 }) })
    expect(summary.percentLabel).toBe('80%')
    expect(summary.tone).toBe('warn')
  })
  test('警告文案带百分比，已满时换措辞', () => {
    expect(contextSummary({ snapshot: snapshot({ used: 85_000, window: 100_000 }) }).notice).toContain('85%')
    expect(contextSummary({ snapshot: snapshot({ used: 97_000, window: 100_000 }) }).notice).toContain('几乎已满')
  })
  test('超过窗口：百分比如实显示，进度条只填满，tone 为 full', () => {
    const summary = contextSummary({ snapshot: snapshot({ used: 250_000, window: 200_000 }) })
    expect(summary).toMatchObject({ percent: 125, tone: 'full', fill: 1, headline: '已用 250k / 200k（125%）' })
  })
  test('0 用量：0%，不报警；极小用量写 <1%', () => {
    expect(contextSummary({ snapshot: snapshot({ used: 0 }) })).toMatchObject({ percent: 0, percentLabel: '0%', tone: 'ok', fill: 0 })
    expect(contextSummary({ snapshot: snapshot({ used: 300 }) })).toMatchObject({ percentLabel: '<1%', headline: '已用 300 / 200k（<1%）' })
  })
  test('transcript 估算标为近似，仍然可以报警', () => {
    const summary = contextSummary({ snapshot: snapshot({ estimate: true, used: 90_000, window: 100_000 }) })
    expect(summary).toMatchObject({ source: 'estimate', approximate: true, tone: 'warn', menuLabel: '上下文约 90%' })
    expect(summary.headline).toBe('已用约 90k / 100k（90%）')
  })
  test('没有快照退回最近一轮 usage：近似、封顶 100%、永不报警', () => {
    const summary = contextSummary({
      usage: { input_tokens: 2000, output_tokens: 10, cache_read_tokens: 500_000, cache_creation_tokens: 1000 },
      window: 200_000,
    })
    expect(summary).toMatchObject({ source: 'turn', approximate: true, percent: 100, tone: 'ok', fill: 1 })
    expect(summary.notice).toBeUndefined()
    expect(summary.used).toBe(503_000)
  })
  test('快照优先于 usage', () => {
    const summary = contextSummary({
      snapshot: snapshot(),
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    expect(summary.source).toBe('live')
    expect(summary.used).toBe(76_000)
  })
  test('什么数据都没有：暂无数据，菜单只写“上下文用量”', () => {
    expect(contextSummary({})).toMatchObject({ source: null, headline: '暂无数据', menuLabel: '上下文用量', tone: 'unknown' })
    expect(contextSummary({ usage: { input_tokens: 0, output_tokens: 20 }, window: 1000 }).source).toBeNull()
  })
})

describe('menuContextLine', () => {
  test('模型名 · 上下文 N%', () => {
    expect(menuContextLine('DeepSeek V4', contextSummary({ snapshot: snapshot() }))).toBe('DeepSeek V4 · 上下文 38%')
  })
  test('模型名取不到时只有上下文', () => {
    expect(menuContextLine('  ', contextSummary({ snapshot: snapshot() }))).toBe('上下文 38%')
    expect(menuContextLine(undefined, contextSummary({}))).toBe('上下文用量')
  })
})

describe('usageRows', () => {
  test('decode rate excludes prefill and unavailable timing adds no zero metrics', () => {
    const timing = { duration_ms: 4200, duration_api_ms: 2000, ttft_ms: 500, decode_ms: 1500 }
    const usage = { input_tokens: 2, output_tokens: 60 }
    expect(timingRows(timing, usage).map(item => item.value)).toEqual(['500 ms', '40 tok/s'])
    expect(timingRows(undefined, usage)).toEqual([])
    expect(timingRows({ ...timing, ttft_ms: 0, decode_ms: 0 }, usage)).toEqual([])
  })
  test('live AGY pressure survives late inspections with matching persisted currency and totals', () => {
    const inspection = { snapshot: null, stats: null, failed: false, runtimeUsage: {
      contextUsed: 42, contextSize: 50, usageUpdatedAt: 1, cost: { amount: 0.08, currency: 'GBP' },
    } }
    const live = { contextUsed: 20, contextSize: 50, usageUpdatedAt: 2, sessionUsage: { inputTokens: 3200, outputTokens: 40 } }
    const view = withRuntimeUsage(inspection, live)
    expect(view.snapshot?.used).toBe(20)
    expect(view.stats).toMatchObject({ cost: '0.08 GBP', sessionUsage: live.sessionUsage })
    expect(withRuntimeUsage(inspection, { ...live, usageUpdatedAt: 0 }).snapshot?.used).toBe(42)
  })
  test('有哪个字段显示哪个，缓存字段没给就不列', () => {
    expect(usageRows({ input_tokens: 1200, output_tokens: 340 })).toEqual([
      { key: 'input', label: '输入', value: '1.2k' },
      { key: 'output', label: '输出', value: '340' },
    ])
    expect(
      usageRows({ input_tokens: 10, output_tokens: 20, cache_read_tokens: 30_000, cache_creation_tokens: 400 }).map((row) => row.key)
    ).toEqual(['input', 'output', 'cache_read', 'cache_creation'])
  })
  test('没有 usage 或字段非法返回空', () => {
    expect(usageRows(undefined)).toEqual([])
    expect(usageRows({ input_tokens: Number.NaN, output_tokens: -1 })).toEqual([])
  })
})

describe('categoryRows', () => {
  test('按占用排序，去掉占位项和 0，限制条数，名称有中文映射', () => {
    const rows = categoryRows(
      snapshot({
        categories: [
          { name: 'Skills', tokens: 2000 },
          { name: 'Messages', tokens: 50_000 },
          { name: 'Free space', tokens: 120_000 },
          { name: 'Autocompact buffer', tokens: 33_000 },
          { name: 'Zero', tokens: 0 },
          { name: 'Something new', tokens: 10 },
        ],
      })
    )
    expect(rows.map((row) => row.label)).toEqual(['对话消息', '技能', 'Something new'])
    expect(rows[0]).toMatchObject({ value: '50k' })
    expect(rows[0].fill).toBeCloseTo(0.25)
    expect(rows[2].fill).toBeGreaterThan(0)
  })
  test('窗口未知时占比相对总量；没有快照为空', () => {
    const rows = categoryRows(snapshot({ window: undefined, used: 100, categories: [{ name: 'Messages', tokens: 50 }] }))
    expect(rows[0].fill).toBe(0.5)
    expect(categoryRows(null)).toEqual([])
  })
  test('条数上限', () => {
    const categories = Array.from({ length: 10 }, (_, i) => ({ name: `c${i}`, tokens: i + 1 }))
    expect(categoryRows(snapshot({ categories }), 3)).toHaveLength(3)
  })
})

describe('formatCacheHit', () => {
  test('99.96% 不会被写成 100%', () => {
    expect(formatCacheHit(0.9996)).toBe('99.9%')
    expect(formatCacheHit(1)).toBe('100%')
    expect(formatCacheHit(0.6)).toBe('60%')
    expect(formatCacheHit(0)).toBe('0%')
    expect(formatCacheHit(Number.NaN)).toBe('0%')
  })
})
