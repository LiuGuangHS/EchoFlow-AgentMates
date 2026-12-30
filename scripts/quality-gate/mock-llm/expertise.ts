import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

import type { StdoutMessage } from '../../../src/entrypoints/sdk/controlTypes'
import { EXPERTISE_IDS, PAPER_REPRODUCTION_IDS, type ExpertiseId, type ExpertiseSelection } from '../../../src/shared/expertise'
import type { LiveContext } from '../agent-flow/live'
import { createQualityGateSandbox } from '../sandbox'
import type { MockReply, MockRequest } from './scriptedModel'
import { startMockLlmServer, type RecordedRequest } from './server'

export const EXPERTISE_REWIND_SCENARIO = 'mock-expertise-rewind'

const READ_ID = 'toolu_expertise_read'
const SAMPLE = 'EXPERTISE_SAMPLE_42_MICROSECONDS'
const MARKERS = new RegExp('# expertise\\b|\\[(?:' + EXPERTISE_IDS.join('|') + ')\\]', 'g')
type Turn = { content: string; ids?: ExpertiseId[] }
const turns: Turn[] = [
  { content: '读取 sample.txt。\n请保留原始数值和单位。', ids: ['research', 'coding'] },
  { content: '把结果写成一句摘要。', ids: ['writing'] },
  { content: '确认摘要中的单位。', ids: [] },
  // Omission must clear an active selection independently of the explicit reset.
  { content: '计算样本均值。', ids: ['data-analysis'] },
  { content: '列出还需要确认的问题。' },
]

// Title and summary requests do not carry the agent's tools.
function isAgentRequest(request: MockRequest) {
  return request.tools?.some(tool => tool.name === 'Read')
}

/** Editing an earlier prompt keeps its original expertise even after a composer change. */
export async function runExpertiseRewindScenario(ctx: LiveContext, requests: readonly RecordedRequest[]) {
  const sessionId = await ctx.createSession()
  const url = ctx.baseUrl + '/api/sessions/' + sessionId
  const socket = await ctx.openSocket(sessionId)
  const paper: ExpertiseSelection = { version: 1, ids: [...PAPER_REPRODUCTION_IDS] }
  const writing: ExpertiseSelection = { version: 1, ids: ['writing'] }

  async function request<T>(path: string, method = 'GET', body?: unknown, expected = 200) {
    const response = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.stepTimeoutMs),
    })
    const result = await response.json()
    assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(result))
    return result as T
  }

  async function send(content: string) {
    const start = socket.messages.length
    const since = requests.length
    socket.send({ type: 'user_message', content, expertise: paper })
    const end = await socket.waitFor(
      frame => frame.type === 'error' || frame.type === 'message_complete', ctx.stepTimeoutMs, content, start,
    )
    assert.equal(end.type, 'message_complete', JSON.stringify(end))
    const replay = socket.messages.slice(start).find(frame => frame.type === 'user_message_replay')
    assert.deepEqual(replay?.expertise, paper)
    assert.ok(typeof replay?.messageUuid === 'string' && replay.messageUuid)
    const sent = requests.slice(since).filter(({ body }) => isAgentRequest(body))
    assert.equal(sent.length, 1, 'expected one model request for ' + content)
    inspectRequest(sent[0]!.body, [{ content, ids: paper.ids }], content)
    return replay.messageUuid
  }

  try {
    // Keep the automatic first-turn title write out of the preview window.
    await request('', 'PATCH', { title: 'Paper review' })
    ctx.pinRuntime(socket)
    await socket.waitFor(frame => frame.type === 'runtime_config_applied', ctx.stepTimeoutMs)
    await request('/expertise', 'PUT', { previous: { version: 1, ids: [] }, expertise: paper })
    const expectedContent = 'Reproduce table two.'
    const targetUserMessageId = await send(expectedContent)
    const target = { targetUserMessageId, expectedContent }
    const preview = () => request<{ previewToken: string }>('/rewind', 'POST', { ...target, dryRun: true })
    const confirm = (previewToken: string, status: number) =>
      request<{ error?: string }>('/rewind', 'POST', { ...target, mode: 'conversation', previewToken }, status)

    const stale = await preview()
    assert.ok(stale.previewToken)
    await request('/expertise', 'PUT', { previous: paper, expertise: writing })
    assert.equal((await confirm(stale.previewToken, 409)).error, 'REWIND_PREVIEW_CHANGED')
    const fresh = await preview()
    assert.ok(fresh.previewToken && fresh.previewToken !== stale.previewToken)
    await confirm(fresh.previewToken, 200)
    const edited = await send('Reproduce the first three rows of table two.')
    assert.notEqual(edited, targetUserMessageId)
    const history = await request<{ messages: { type: string; id: string; expertise?: ExpertiseSelection }[] }>('/messages?mode=full')
    const users = history.messages.filter(message => message.type === 'user')
    assert.deepEqual(users.map(message => [message.id, message.expertise]), [[edited, paper]])
    assert.deepEqual((await request<{ expertise: ExpertiseSelection }>('/expertise')).expertise, writing)
    assert.deepEqual(socket.messages.filter(message => message.type === 'error'), [])
  } finally {
    socket.close()
  }
}

function inspectRequest(request: MockRequest, history: readonly Turn[], label: string) {
  const userTexts = request.messages?.flatMap(message => {
    if (message.role !== 'user') return []
    if (typeof message.content === 'string') return [message.content]
    return message.content?.flatMap(block => block.type === 'text' && block.text ? [block.text] : []) ?? []
  }) ?? []
  for (const { content } of history) {
    assert.equal(userTexts.filter(text => text === content).length, 1, label + ': lost or changed user text: ' + content)
  }

  // Only nonempty rule lines inside the prepended userContext count as active.
  const context = userTexts.slice(0, userTexts.indexOf(history[0]!.content))
    .find(text => text.startsWith('<system-reminder>') && /^# expertise$/m.test(text))
    ?.match(/^<system-reminder>([\s\S]*?)<\/system-reminder>/)?.[1] ?? ''
  const section = context.split(/^# expertise\r?\n/m)[1]?.split(/^# /m)[0] ?? ''
  const ids = Array.from(section.matchAll(/^\[([a-z-]+)\][ \t]+\S/gm), match => match[1]!)
  const expected = history.at(-1)!.ids ?? []
  assert.deepEqual(ids, expected, label + ': wrong expertise rules')

  // Reject stale rules anywhere in the request, including after a reset.
  const prompt = JSON.stringify([request.system, request.messages])
  assert.ok(!prompt.includes('EXPERTISE_SKILL_BODY'), label + ': auto-loaded an unrequested skill body')
  const markers = expected.length ? ['# expertise', ...expected.map(id => '[' + id + ']')] : []
  assert.deepEqual(prompt.match(MARKERS) ?? [], markers, label + ': unexpected expertise markers outside userContext rules')
  return { userTexts, section }
}

function inspectCliRequest(request: MockRequest, index: number) {
  const turnIndex = Math.max(0, index - 1)
  const label = index === 1 ? 'turn 1 after Read' : 'turn ' + (turnIndex + 1)
  const { userTexts, section } = inspectRequest(request, turns.slice(0, turnIndex + 1), label)
  for (const { content } of turns.slice(turnIndex + 1)) {
    assert.ok(!userTexts.some(text => text.includes(content)), label + ': later user message consumed during tool continuation')
  }
  const research = turns[turnIndex]!.ids?.includes('research') === true
  assert.equal(section.includes('literature-review'), research, label + ': wrong skill hint for research')
  assert.ok(!section.includes('paper-reading'), label + ': disabled skill recommended')
}

async function runCliTurns(rootDir: string, workDir: string, env: Record<string, string>) {
  const sessionId = randomUUID()
  const child = Bun.spawn([
    process.execPath, '--no-env-file', '--no-install',
    '--preload', join(import.meta.dir, 'searchTransport.ts'), '--preload', join(rootDir, 'preload.ts'),
    join(rootDir, 'src/entrypoints/cli.tsx'), '--print', '--session-id', sessionId, '--model', 'mock-model',
    '--agent-profile', 'standard', '--strict-mcp-config', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  ], {
    cwd: workDir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    env: {
      ...env, CALLER_DIR: workDir, ECHOFLOW_SKIP_DOTENV: '1',
      ECHOFLOW_SESSION_ID: sessionId, ECHOFLOW_TRANSCRIPT_ENTRYPOINT: 'claude-desktop',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CI: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    },
  })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60_000)
  const stderr = new Response(child.stderr).text()
  const output = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity })
  let completed = 0
  let sent = 0
  async function sendTurn() {
    const turn = turns[sent]
    if (!turn) {
      child.stdin.end()
      return
    }
    child.stdin.write(JSON.stringify({
      type: 'user', message: { role: 'user', content: turn.content }, parent_tool_use_id: null, session_id: sessionId,
      ...(turn.ids === undefined ? {} : { expertise: { version: 1, ids: turn.ids } }),
    }) + '\n')
    await child.stdin.flush()
    sent++
  }
  try {
    await sendTurn()
    for await (const line of output) {
      if (!line.startsWith('{')) continue
      const event: StdoutMessage = JSON.parse(line)
      // Queue the next selection during the first turn, before the real Read continuation.
      if (sent === 1 && event.type === 'system' && event.subtype === 'init') await sendTurn()
      if (event.type !== 'result') continue
      assert.equal(event.is_error, false, 'CLI turn failed: ' + JSON.stringify(event))
      assert.equal(event.session_id, sessionId)
      completed++
      if (completed === 1) assert.equal(sent, 2, 'did not queue a follow-up during the first turn')
      if (completed === sent) await sendTurn()
    }
    assert.equal(await child.exited, 0, 'expertise CLI failed: ' + await stderr)
    assert.equal(completed, turns.length, 'CLI did not complete all expertise turns')
  } finally {
    clearTimeout(timeout)
    output.close()
    if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.all([child.exited, stderr])
  }
}

export async function runExpertiseScenario(rootDir: string) {
  const sandbox = createQualityGateSandbox({
    label: 'expertise', seedProviders: false,
    source: { PATH: process.env.PATH, SHELL: process.env.SHELL, SYSTEMROOT: process.env.SYSTEMROOT },
  })
  const workDir = join(sandbox.home, 'project')
  const samplePath = join(workDir, 'sample.txt')
  const requests: MockRequest[] = []
  let upstream: ReturnType<typeof startMockLlmServer> | undefined
  try {
    mkdirSync(workDir)
    writeFileSync(samplePath, SAMPLE)
    for (const name of ['literature-review', 'paper-reading']) {
      const dir = join(workDir, '.claude', 'skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), [
        '---', 'name: ' + name, 'description: Local fixture for expertise',
        'disable-model-invocation: ' + String(name === 'paper-reading'), '---', 'EXPERTISE_SKILL_BODY',
      ].join('\n'))
    }
    upstream = startMockLlmServer((request): MockReply => {
      if (isAgentRequest(request)) {
        requests.push(request)
        if (requests.length === 1) {
          return {
            kind: 'message', stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: READ_ID, name: 'Read', input: { file_path: samplePath } }],
          }
        }
      }
      return { kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'Done' }] }
    })
    await runCliTurns(rootDir, workDir, {
      ...sandbox.env, ANTHROPIC_BASE_URL: upstream.url, ANTHROPIC_API_KEY: 'mock-api-key', MOCK_SEARCH_ORIGIN: upstream.url,
    })

    assert.equal(requests.length, turns.length + 1, 'expected one request per turn plus one Read continuation')
    const last = requests[1]!.messages?.at(-1)
    assert.ok(last?.role === 'user' && Array.isArray(last.content))
    const result = last.content.find(block => block.type === 'tool_result' && block.tool_use_id === READ_ID)
    assert.ok(result && !result.is_error && JSON.stringify(result.content ?? '').includes(SAMPLE),
      'real Read output missing from continuation')
    requests.forEach(inspectCliRequest)
  } finally {
    try {
      await upstream?.stop()
      assert.deepEqual(sandbox.detectUserStateMutations(), [], 'expertise lane mutated user state')
    } finally {
      sandbox.cleanup()
    }
  }
}
