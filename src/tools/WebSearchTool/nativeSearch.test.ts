import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { ToolProgress, WebSearchProgress } from '../../Tool.js'

const originalEnvironment = { ...process.env }
const originalFetch = globalThis.fetch
const originalMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
let sandbox: string
let server: ReturnType<typeof Bun.serve>
let WebSearchTool: typeof import('./WebSearchTool.js').WebSearchTool
const requests: Array<{ model: string; tools?: Array<{ name: string; type?: string }> }> = []

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'deepseek-native-search-'))
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    NODE_ENV: 'production', CLAUDE_CODE_SIMPLE: '1', ANTHROPIC_API_KEY: 'offline-fixture-key',
    ANTHROPIC_MODEL: 'deepseek-flash', CLAUDE_CODE_MAX_RETRIES: '0',
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  }, originalEnvironment))
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    requests.push(await request.json())
    const events = [
      { type: 'message_start', message: { id: 'msg_search', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'web_search_tool_result', tool_use_id: 'search_fixture', content: [{ type: 'web_search_result', title: 'DeepSeek fixture', url: 'https://example.invalid/result', encrypted_content: 'fixture' }] } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  } })
  process.env.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic'
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const request = new Request(...args)
    const url = new URL(request.url)
    expect(url.origin + url.pathname).toBe('https://api.deepseek.com/anthropic/v1/messages')
    return originalFetch(new Request(`http://127.0.0.1:${server.port}/v1/messages`, request))
  }, { preconnect() { throw new Error('Unexpected preconnect during offline search') } })
  Object.assign(globalThis, { MACRO: { BUILD_TIME: '' } })
  ;({ WebSearchTool } = await import('./WebSearchTool.js'))
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
})

afterAll(async () => {
  server?.stop(true)
  globalThis.fetch = originalFetch
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  if (originalMacro) Object.defineProperty(globalThis, 'MACRO', originalMacro)
  else Reflect.deleteProperty(globalThis, 'MACRO')
  await rm(sandbox, { recursive: true, force: true })
})

test('DeepSeek Auto WebSearch calls the native search schema and returns its results', async () => {
  expect(WebSearchTool.isEnabled()).toBe(true)
  const { createToolUseContext, loadToolCaller } = await import('../../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const callTool = await loadToolCaller()
  const context = createToolUseContext(getDefaultAppState(), {
    mainLoopModel: 'deepseek-flash',
    tools: [WebSearchTool],
  })
  const progress: ToolProgress<WebSearchProgress>[] = []
  const result = await callTool(WebSearchTool, { query: 'fixture search' }, context, {
    onProgress: event => progress.push(event),
  })

  expect(requests).toHaveLength(1)
  expect(requests[0]?.model).toBe('deepseek-flash')
  expect(requests[0]?.tools).toContainEqual(expect.objectContaining({ type: 'web_search_20250305', name: 'web_search' }))
  expect(progress).toContainEqual({
    toolUseID: 'search_fixture',
    data: { type: 'search_results_received', query: 'fixture search', resultCount: 1 },
  })
  expect(result.data.results).toContainEqual({ tool_use_id: 'search_fixture', content: [{ title: 'DeepSeek fixture', url: 'https://example.invalid/result' }] })
})
