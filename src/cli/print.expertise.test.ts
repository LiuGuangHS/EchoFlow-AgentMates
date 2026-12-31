import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { startMockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import type { ExpertiseSelection } from '../shared/expertise.js'

function prompt(content: string, fields: Record<string, unknown> = {}) {
  return {
    type: 'user', uuid: crypto.randomUUID(), session_id: '', parent_tool_use_id: null,
    message: { role: 'user', content }, ...fields,
  }
}

async function runCli(sessionId: string, frames: object[], options: { lean?: boolean; desktopId?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'print-expertise-'))
  let model: ReturnType<typeof startMockLlmServer> | undefined
  try {
    model = startMockLlmServer(() => ({
      kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }],
    }))
    const env = createSandboxedTestEnvironment(home, {
      CALLER_DIR: home, ECHOFLOW_SKIP_DOTENV: '1', ECHOFLOW_SESSION_ID: options.desktopId ?? sessionId,
      ECHOFLOW_TRANSCRIPT_ENTRYPOINT: 'claude-desktop',
      NODE_ENV: 'production', CI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: model.url,
    })
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--preload', resolve('preload.ts'),
      resolve('src/entrypoints/cli.tsx'), '--print', '--verbose', '--replay-user-messages',
      '--agent-profile', options.lean ? 'lean' : 'standard', '--session-id', sessionId, '--model', 'claude-sonnet-4-5',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--strict-mcp-config',
    ], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000)
    try {
      child.stdin.write(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n')
      child.stdin.end()
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect({ code, stderr }).toMatchObject({ code: 0 })
      const events: StdoutMessage[] = stdout.trim().split('\n').map(line => JSON.parse(line))
      const results = events.filter(event => event.type === 'result')
      expect(results.map(event => event.subtype)).toEqual(frames.filter(frame => 'message' in frame).map(() => 'success'))
      const turns = events.flatMap(event =>
        event.type === 'system' && event.subtype === 'input_turn_start' ? [event.message_uuids] : [])
      const replays = events.flatMap(event =>
        event.type === 'user' && event.isReplay ? [[event.uuid, event.expertise]] : [])
      const requests = model.requests.map(({ body }) => JSON.stringify(body.messages))
      return { turns, replays, requests }
    } finally {
      clearTimeout(timeout)
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
    }
  } finally {
    await model?.stop()
    await rm(home, { recursive: true, force: true })
  }
}

test('desktop SDK keeps each selection and explicit reset on its own queued turn', async () => {
  const id = crypto.randomUUID()
  const research: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
  const writing: ExpertiseSelection = { version: 1, ids: ['writing'] }
  const general: ExpertiseSelection = { version: 1, ids: [] }
  const frames = [
    prompt('Read the paper.', { expertise: { ...research, instructions: 'CLIENT_INSTRUCTION' } }),
    prompt('Write a summary.', { session_id: id, expertise: writing }),
    prompt('Start fresh.', { expertise: general }),
    prompt('Host notice.', { isSynthetic: true, expertise: research }),
    prompt('Check the citations.', { expertise: research }),
    prompt('Ordinary follow-up.'),
  ]
  const { turns, replays, requests } = await runCli(id, frames)
  expect(turns).toEqual(frames.map(frame => [frame.uuid]))
  const selections = [research, writing, general, undefined, research, undefined]
  expect(replays).toEqual(frames.map((frame, i) => [frame.uuid, selections[i]]))
  expect(requests).toHaveLength(frames.length)
  for (const [i, request] of requests.entries()) {
    expect(request).not.toContain('CLIENT_INSTRUCTION')
    const applied: string[] = request.match(/\[(?:research|coding|writing)\]/g) ?? []
    expect(applied).toEqual(selections[i]?.ids.map(value => `[${value}]`) ?? [])
  }
}, 30_000)

test.each(['lean', 'foreign session', 'late environment update'] as const)(
  'SDK handles the prompt without applying expertise (%s)', async source => {
    const id = crypto.randomUUID()
    const input = prompt('Check this.', {
      session_id: source === 'foreign session' ? crypto.randomUUID() : '',
      expertise: { version: 1, ids: ['research'] },
    })
    const frames: object[] = [input]
    if (source === 'late environment update') {
      frames.unshift({ type: 'update_environment_variables', variables: { ECHOFLOW_SESSION_ID: id } })
    }
    const { requests, replays } = await runCli(id, frames, {
      lean: source === 'lean', desktopId: source === 'late environment update' ? '' : id,
    })
    expect(replays).toEqual([[input.uuid, undefined]])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('Check this.')
    expect(requests[0]).not.toContain('[research]')
  }, 30_000,
)
