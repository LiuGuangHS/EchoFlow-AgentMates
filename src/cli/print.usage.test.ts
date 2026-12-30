import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'

const model = 'claude-sonnet-4-5'
const initial = {
  input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 11, cache_creation_input_tokens: 8,
  cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 5 },
}
const tail = { output_tokens: 9, output_tokens_details: { thinking_tokens: 4 } }
const header = {
  id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [],
  stop_reason: null, stop_sequence: null, usage: initial,
}
const answer = { type: 'text', text: 'fixture-answer' }

function streamReply(stops: number, splitOnly: boolean, reported: boolean) {
  const events = [
    { type: 'message_start', message: splitOnly
      ? { ...header, usage: { ...initial, cache_creation_input_tokens: undefined } }
      : header },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_delta', delta: {}, usage: tail },
    ...(reported ? [
      { type: 'message_delta', delta: {}, usage: { cost_usd: 0.00321 } },
      { type: 'message_delta', delta: {}, usage: { cost_usd: 0.00321 } },
    ] : []),
    ...Array.from({ length: stops }, () => ({ type: 'message_stop' })),
  ]
  return new Response(events.map(event =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  ).join(''), { headers: { 'content-type': 'text/event-stream' } })
}

test.each([
  ['normal', 1],
  ['only cache durations', 1],
  ['duplicate stop', 2],
  ['terminal EOF', 0],
  ['fallback', null],
  ['reported cost at EOF', 0],
  ['reported cost in fallback', null],
  ['truncated fallback tool', null],
] as const)(
  'print result counts the request once for %s',
  async (scenario, stops) => {
    const fallback = stops === null
    const reported = scenario.startsWith('reported cost')
    const truncated = scenario === 'truncated fallback tool'
    const streams: boolean[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith('/messages')) return new Response(null, { status: 404 })
        const body = await request.json() as { stream?: boolean }
        streams.push(Boolean(body.stream))
        if (stops !== null) return streamReply(stops, scenario === 'only cache durations', reported)
        if (body.stream) {
          return Response.json({ type: 'error', error: { type: 'not_found_error', message: 'No stream' } }, { status: 404 })
        }
        return Response.json({
          ...header, usage: { ...initial, ...tail, ...(reported && { cost_usd: 0.00321 }) },
          stop_reason: truncated ? 'max_tokens' : 'end_turn',
          content: truncated ? [{ type: 'tool_use', id: 'partial', name: 'FixtureWrite', input: {} }] : [answer],
        })
      },
    })
    let home: string | undefined
    try {
      home = await mkdtemp(join(tmpdir(), 'print-usage-'))
      const child = Bun.spawn([
        process.execPath, '--no-env-file', join(import.meta.dir, '../../bin/agentmates'),
        '--bare', '-p', 'fixture', '--no-session-persistence', '--output-format', 'stream-json', '--verbose',
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          NODE_ENV: 'production', ECHOFLOW_SKIP_DOTENV: '1', DISABLE_AUTOUPDATER: '1',
          DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '0',
          CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0',
          ANTHROPIC_API_KEY: 'loopback-fixture', ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_MODEL: model,
        }),
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 15_000,
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(code, stderr).toBe(truncated ? 1 : 0)
      expect(streams).toEqual(fallback ? [true, false] : [true])
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      const results = events.filter(event => event.type === 'result')
      expect(results).toHaveLength(1)
      const [result] = results
      if (truncated) {
        expect(result.is_error).toBe(true)
        expect(result.result).toContain('not executed')
        expect(events.flatMap(event => event.message?.content ?? []).filter(block => block.type === 'tool_use')).toEqual([])
      } else {
        expect(result).toMatchObject({ subtype: 'success', is_error: false, result: answer.text, stop_reason: 'end_turn' })
      }
      expect(Object.values(result.modelUsage)).toMatchObject([{
        inputTokens: 7, outputTokens: 9, cacheReadInputTokens: 11, cacheCreationInputTokens: 8,
      }])
      expect(result.usage).toMatchObject({ ...initial, ...tail })
      if (reported) {
        expect(result.usage.cost).toEqual({ amount: 0.00321, currency: 'USD' })
        expect(result.total_cost_usd).toBe(0.00321)
        expect(Object.values(result.modelUsage)).toMatchObject([{
          costUSD: 0.00321, reportedCosts: { USD: 0.00321 },
        }])
      }
    } finally {
      server.stop(true)
      if (home) await rm(home, { recursive: true, force: true })
    }
  },
  20_000,
)
