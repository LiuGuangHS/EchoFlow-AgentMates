import { expect, expectTypeOf, test } from 'bun:test'
import { parseSessionInfoFromLite } from '../../utils/listSessionsImpl.js'
import {
  EXIT_REASONS,
  HOOK_EVENTS,
  type ExitReason,
  type HookEvent,
  type ListSessionsOptions,
  type ModelUsage,
  type SDKSessionInfo,
} from '../agentSdkTypes.js'
import {
  ExitReasonSchema,
  HookEventSchema,
  SDKResultErrorSchema,
  SDKResultSuccessSchema,
  SDKSessionInfoSchema,
} from './coreSchemas.js'

test('public hook events and exit reasons are accepted by the SDK validators', () => {
  const events: readonly HookEvent[] = HOOK_EVENTS
  const reasons: readonly ExitReason[] = EXIT_REASONS
  expect(events).toContain('SessionEnd')
  expect(reasons).toContain('logout')
  expect(HookEventSchema().options).toEqual([...events])
  expect(ExitReasonSchema().options).toEqual([...reasons])
  expect(HookEventSchema().safeParse('unknown-hook').success).toBe(false)
  expect(ExitReasonSchema().safeParse('unknown-exit').success).toBe(false)
})

test('SDK session metadata preserves fields extracted from a local transcript', () => {
  const options: ListSessionsOptions = { dir: '/fixture', includeWorktrees: false }
  const head = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'Describe this project' },
    timestamp: '2026-01-02T03:04:05.000Z',
    gitBranch: 'main',
    cwd: options.dir,
  })
  const tail = [
    head,
    JSON.stringify({ type: 'custom-title', customTitle: 'Project notes' }),
    JSON.stringify({ type: 'tag', tag: 'notes' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { tag: 'v2' } }] } }),
  ].join('\n')
  const session: SDKSessionInfo | null = parseSessionInfoFromLite('00000000-0000-4000-8000-000000000001', {
    head, tail, mtime: 1767323046000, size: Buffer.byteLength(tail),
  })
  expect(session).toMatchObject({
    summary: 'Project notes',
    tag: 'notes',
    firstPrompt: 'Describe this project',
    gitBranch: 'main',
    cwd: options.dir,
    createdAt: Date.parse('2026-01-02T03:04:05.000Z'),
  })
  expect(SDKSessionInfoSchema().parse(session)).toEqual(session)
  expect(SDKSessionInfoSchema().safeParse({ ...session, sessionId: undefined }).success).toBe(false)
})

test('SDK results preserve per-model usage and cost on success and failure', () => {
  const usage: ModelUsage = {
    inputTokens: 12,
    outputTokens: 5,
    cacheReadInputTokens: 3,
    cacheCreationInputTokens: 2,
    webSearchRequests: 1,
    costUSD: 0.012,
    contextWindow: 200000,
    maxOutputTokens: 8192,
  }
  for (const result of [SDKResultSuccessSchema(), SDKResultErrorSchema()]) {
    const schema = result.shape.modelUsage
    const parsed = schema.parse({ fixture: usage })
    expectTypeOf(parsed).toEqualTypeOf<Record<string, ModelUsage>>()
    expect(parsed).toEqual({ fixture: usage })
    expect(schema.safeParse({ fixture: { ...usage, costUSD: '0.012' } }).success).toBe(false)
  }
})
