import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

let configDir: string
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalSimpleMode = process.env.CLAUDE_CODE_SIMPLE

describe('analyzeContextUsage', () => {
  beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'agentmates-analyze-context-'))
    process.env.CLAUDE_CONFIG_DIR = configDir
    process.env.CLAUDE_CODE_SIMPLE = '1'
  })

  afterAll(async () => {
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    if (originalSimpleMode === undefined) {
      delete process.env.CLAUDE_CODE_SIMPLE
    } else {
      process.env.CLAUDE_CODE_SIMPLE = originalSimpleMode
    }
    await rm(configDir, { recursive: true, force: true })
  })

  test('analyzes attachment messages for the context status view', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')

    const result = await analyzeContextUsage(
      [
        {
          type: 'attachment',
          attachment: {
            type: 'directory',
            path: configDir,
            content: '',
            displayPath: relative(process.cwd(), configDir),
          },
          uuid: '00000000-0000-4000-8000-000000001022',
          timestamp: '2026-07-17T00:00:00.000Z',
        },
      ],
      'claude-sonnet-4-20250514',
      async () => ({ mode: 'default' }),
      [],
      { activeAgents: [], allAgents: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      { estimateOnly: true },
    )

    expect(result.messageBreakdown?.attachmentTokens).toBeGreaterThan(0)
    expect(result.messageBreakdown?.attachmentsByType).toEqual([
      { name: 'directory', tokens: expect.any(Number) },
    ])
  })

  test('keeps OpenAI encrypted reasoning aligned with canonical provider usage', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')
    const responseId = 'msg_openai_reasoning'
    const zeroUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
    const messages = [
      {
        type: 'assistant',
        message: {
          id: responseId,
          role: 'assistant',
          model: 'gpt-5.6-terra',
          content: [
            {
              type: 'redacted_thinking',
              data: `cc-haha:openai-reasoning:v1:${JSON.stringify({
                id: 'rs_test',
                summary: [],
                encrypted_content: 'x'.repeat(400_000),
              })}`,
            },
          ],
          usage: zeroUsage,
        },
      },
      {
        type: 'assistant',
        message: {
          id: responseId,
          role: 'assistant',
          model: 'gpt-5.6-terra',
          content: [{ type: 'text', text: 'done' }],
          usage: {
            input_tokens: 8_000,
            output_tokens: 1_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 292_000,
          },
        },
      },
    ] as never

    const result = await analyzeContextUsage(
      messages,
      'gpt-5.6-terra',
      async () => ({ mode: 'default' }),
      [],
      { activeAgents: [], allAgents: [] },
      undefined,
      undefined,
      undefined,
      messages,
      { estimateOnly: true },
    )

    expect(result.totalTokens).toBe(301_000)
    expect(result.percentage).toBe(85)

    const usedCategories = result.categories.filter(category =>
      !category.isDeferred &&
      category.name !== 'Autocompact buffer' &&
      category.name !== 'Compact buffer' &&
      category.name !== 'Free space')
    expect(usedCategories.reduce((sum, category) => sum + category.tokens, 0))
      .toBe(result.totalTokens)

    const reserved = result.categories.find(category =>
      category.name === 'Autocompact buffer' ||
      category.name === 'Compact buffer')?.tokens ?? 0
    const free = result.categories.find(category =>
      category.name === 'Free space')?.tokens ?? 0
    expect(result.totalTokens + reserved + free).toBe(result.rawMaxTokens)
  })

  test('reports the same saved percentage as the trigger after reload and model switches', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')
    const { shouldAutoCompact } = await import('../services/compact/autoCompact.js')
    const { resetSettingsCache } = await import('./settings/settingsCache.js')
    const { MODEL_CONTEXT_WINDOWS_ENV_KEY } = await import('./model/modelContextWindows.js')
    const override = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'
    const original = new Map([override, MODEL_CONTEXT_WINDOWS_ENV_KEY].map(key => [key, process.env[key]] as const))
    const settingsPath = join(configDir, 'settings.json')
    async function inspect(model: string) {
      const result = await analyzeContextUsage(
        [], model, async () => ({ mode: 'default' }), [],
        { activeAgents: [], allAgents: [] }, undefined, undefined, undefined, undefined,
        { estimateOnly: true },
      )
      return result.autoCompactThreshold
    }
    try {
      process.env[MODEL_CONTEXT_WINDOWS_ENV_KEY] = JSON.stringify({ 'custom-16k': 16_000, 'custom-32k': 32_000 })
      delete process.env[override]
      await writeFile(settingsPath, JSON.stringify({ autoCompactPercent: 50 }))
      resetSettingsCache()
      expect(await inspect('custom-16k')).toBe(6_000)
      expect(await shouldAutoCompact([], 'custom-16k', undefined, 0, 5_999)).toBe(false)
      expect(await shouldAutoCompact([], 'custom-16k', undefined, 0, 6_000)).toBe(true)
      expect(await inspect('custom-32k')).toBe(12_000)
      resetSettingsCache()
      expect(await inspect('custom-16k')).toBe(6_000)
      process.env[override] = '25.5'
      expect(await inspect('custom-16k')).toBe(3_060)
      process.env[override] = '25junk'
      expect(await inspect('custom-16k')).toBe(6_000)
      await writeFile(settingsPath, JSON.stringify({ autoCompactPercent: -1 }))
      resetSettingsCache()
      expect(await inspect('custom-16k')).toBe(8_000)
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(settingsPath, { force: true })
      resetSettingsCache()
    }
  })

  test('reports the window capped by the provider fallback window, like compaction does', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')
    const originalAutoCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    const run = () => analyzeContextUsage(
      [],
      'deepseek-v4-flash',
      async () => ({ mode: 'default' }),
      [],
      { activeAgents: [], allAgents: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      { estimateOnly: true },
    )

    try {
      delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      expect((await run()).rawMaxTokens).toBe(1_000_000)

      process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '200000'
      expect((await run()).rawMaxTokens).toBe(200_000)
    } finally {
      if (originalAutoCompactWindow === undefined) {
        delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      } else {
        process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = originalAutoCompactWindow
      }
    }
  })
})
