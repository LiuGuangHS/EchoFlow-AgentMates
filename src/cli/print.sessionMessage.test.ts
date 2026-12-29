import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { startMockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'
import { ensureEchoFlowConfigRoot } from '../utils/echoFlowConfigRoot.js'
import { formatSessionCollaborationPrompt } from '../utils/sessionCollaborationEnvelope.js'
import { sessionMessageUuid } from '../utils/sessionMessageInbox.js'
import { sanitizePath, SKIP_PRECOMPACT_THRESHOLD } from '../utils/sessionStoragePortable.js'

function completion() {
  const events = [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

// Feed stdin through a pipe, the way the server drives the CLI. On Linux a Blob
// stdin does not survive bin/agentmates re-spawning the CLI with inherited stdin:
// the CLI reads nothing and exits 0 with empty output.
function spawnWithInput(command: string[], env: Record<string, string>, input: string) {
  const child = Bun.spawn(command, { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  child.stdin.write(input)
  child.stdin.end()
  return child
}

function cliEnvironment(home: string, origin: string) {
  return createSandboxedTestEnvironment(home, {
    CALLER_DIR: home,
    ECHOFLOW_SESSION_ID: 'fixture-session', NODE_ENV: 'production', CI: '1', ECHOFLOW_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: origin,
    ANTHROPIC_MODEL: 'claude-sonnet-4-5',
  })
}

const streamArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages']
const scheduledTask = { taskId: 'task', runId: 'run', scheduledFor: '2026-10-26T01:00:00Z', taskName: 'Check' }

const busyPeer = {
  subtype: 'enqueue_session_message', sender_session_id: 'peer', message_id: 'busy-peer',
  text: 'Private fixture during the tool turn', start_if_idle: true,
}
const peerFrame = JSON.stringify({ type: 'control_request', request_id: 'peer', request: busyPeer }) + '\n'

function expectDuplicate(result: { code: number; stdout: string; requests: number }) {
  expect(result.code).toBe(0)
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(frames.find(event => event.response?.request_id === 'peer')?.response.response)
    .toMatchObject({ status: 'consumed', duplicate: true })
  expect(frames.filter(event => event.subtype === 'session_message_receipt' || event.subtype === 'input_turn_start')).toHaveLength(0)
  expect(result.requests).toBe(0)
}

test('cold CLI deduplicates a peer consumed inside a real tool turn without saving the attachment body', async () => {
  await withResumeFixture(async ({ cwd, sessionId, path, run }) => {
    const fixture = join(cwd, 'read.txt')
    await writeFile(fixture, 'fixture read in this turn')
    const server = startMockLlmServer(() => server.requests.length === 1
      ? { kind: 'message', stopReason: 'tool_use', content: [
          { type: 'tool_use', id: 'read_fixture', name: 'Read', input: { file_path: fixture } },
        ] }
      : { kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] })
    try {
      const seed = { type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'Read the fixture' } }
      const child = spawnWithInput(['./bin/agentmates', '--bare', '-p', ...streamArgs, '--session-id', sessionId],
        cliEnvironment(cwd, server.url), JSON.stringify(seed) + '\n' + peerFrame)
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect({ code, stderr }).toMatchObject({ code: 0 })
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(events.filter(event => event.subtype === 'input_turn_start')).toMatchObject([{ message_uuids: [seed.uuid] }])
      expect(events.filter(event => event.subtype === 'session_message_receipt')).toMatchObject([
        { status: 'consumed', source_uuid: sessionMessageUuid(busyPeer.message_id) },
      ])
      expect(server.requests).toHaveLength(2)
      expect(JSON.stringify(server.requests[1]!.body.messages)).toContain(busyPeer.text)
      const before = await readFile(path, 'utf8')
      expectDuplicate(await run([...streamArgs, '--resume', sessionId], peerFrame))
      expect(before).not.toContain(busyPeer.text)
      const rows = before.trim().split('\n').map(line => JSON.parse(line))
      expect(rows.filter(row => row.type === 'queue-operation' && row.operation === 'consumed'))
        .toMatchObject([{ source_uuid: sessionMessageUuid(busyPeer.message_id) }])
      expect(rows.filter(row => row.type === 'user').map(row => row.uuid)).toContain(seed.uuid)
    } finally {
      await server.stop()
    }
  })
}, 30_000)

test('cold CLI reads receipts from a named transcript and allows fresh fork deliveries', async () => {
  await withResumeFixture(async ({ cwd, sessionId, run }) => {
    const source = join(cwd, 'saved.jsonl')
    const base = { sessionId, timestamp: new Date().toISOString() }
    const rows = [
      { ...base, type: 'user', uuid: crypto.randomUUID(), cwd, parentUuid: null, isSidechain: false,
        message: { role: 'user', content: 'ordinary input' } },
      { ...base, type: 'queue-operation', operation: 'consumed', source_uuid: sessionMessageUuid(busyPeer.message_id) },
    ]
    const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(source, original)
    expectDuplicate(await run([...streamArgs, '--resume', source], peerFrame))
    const fork = await run([...streamArgs, '--resume', source, '--fork-session'],
      peerFrame.replace(busyPeer.message_id, 'fresh-fork-message'))
    expect(fork).toMatchObject({ code: 0, requests: 1 })
    expect(await readFile(source, 'utf8')).toBe(original)
  })
}, 30_000)

test.each(['legacy', 'pending', 'truncated'] as const)('cold CLI refuses an ambiguous %s peer enqueue without claiming consumption', async kind => {
  await withResumeFixture(async ({ cwd, sessionId, path, run }) => {
    const source = { sessionId, timestamp: new Date().toISOString() }
    const rows = [
      { ...source, type: 'user', uuid: crypto.randomUUID(), cwd, parentUuid: null, isSidechain: false,
        message: { role: 'user', content: 'start a turn' } },
      { ...source, type: 'queue-operation', operation: 'enqueue', ...(kind === 'legacy'
        ? { content: formatSessionCollaborationPrompt({
            messageId: busyPeer.message_id, senderSessionId: busyPeer.sender_session_id, text: busyPeer.text,
          }) }
        : { source_uuid: sessionMessageUuid(kind === 'truncated' ? 'another-peer' : busyPeer.message_id) }) },
    ]
    const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
      + (kind === 'truncated' ? '{"type":"queue-operation","operation":"consumed",' : '')
    await writeFile(path, original)
    const result = await run([...streamArgs, '--resume', sessionId], peerFrame)
    const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(frames.find(event => event.response?.request_id === 'peer')?.response)
      .toMatchObject({ subtype: 'error', error: expect.stringMatching(/unknown/i) })
    expect(result.requests).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(original)
  })
}, 30_000)

test('a CLI with persistence disabled deduplicates only in memory', async () => {
  await withResumeFixture(async ({ sessionId, path, run }) => {
    const result = await run([...streamArgs, '--session-id', sessionId, '--no-session-persistence'], peerFrame + peerFrame)
    expect(result).toMatchObject({ code: 0, requests: 1 })
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(events.filter(event => event.subtype === 'session_message_receipt')).toHaveLength(1)
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })
}, 30_000)

test('continued CLI remembers a scheduled turn outside the preserved compact segment', async () => {
  await withResumeFixture(async ({ cwd, sessionId, path, run }) => {
    const base = { sessionId, cwd, isSidechain: false, timestamp: new Date().toISOString() }
    const prior = sessionMessageUuid('before-compact')
    const kept = crypto.randomUUID()
    const boundary = crypto.randomUUID()
    const rows = [
      { ...base, type: 'user', uuid: prior, parentUuid: null, scheduledTask,
        message: { role: 'user', content: 'scheduled check' } },
      { ...base, type: 'user', uuid: kept, parentUuid: prior,
        message: { role: 'user', content: 'retained prompt' } },
      { ...base, type: 'system', subtype: 'compact_boundary', uuid: boundary, parentUuid: null,
        content: 'Conversation compacted', compactMetadata: {
          trigger: 'auto', preTokens: 100, preservedSegment: { headUuid: kept, tailUuid: kept, anchorUuid: boundary },
        } },
      { ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: boundary, isCompactSummary: true,
        timestamp: new Date(Date.parse(base.timestamp) + 1).toISOString(), message: { role: 'user', content: 'Current summary' } },
    ]
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const request = { subtype: 'enqueue_scheduled_task', scheduled_task: scheduledTask, text: 'scheduled check',
      message_id: 'before-compact', start_if_idle: true }
    const frame = JSON.stringify({ type: 'control_request', request_id: 'peer', request }) + '\n'
    expectDuplicate(await run([...streamArgs, '--continue'], frame))
  })
}, 30_000)

test.each(['user', 'queued_command', 'receipt'] as const)('cold CLI deduplicates a %s before a large compact boundary', async kind => {
  await withResumeFixture(async ({ cwd, sessionId, path, run }) => {
    const uuid = sessionMessageUuid(busyPeer.message_id)
    const base = { sessionId, cwd, isSidechain: false, timestamp: new Date().toISOString() }
    const boundary = crypto.randomUUID()
    const prompt = kind === 'user' ? uuid : crypto.randomUUID()
    const delivery = {
      user: { ...base, type: 'user', uuid, parentUuid: null, isMeta: true, origin: { kind: 'channel', server: 'session-collaboration' },
        message: { role: 'user', content: 'legacy peer' } },
      queued_command: { ...base, type: 'attachment', uuid: prompt, parentUuid: null,
        attachment: { type: 'queued_command', source_uuid: uuid, prompt: 'legacy peer' } },
      receipt: { type: 'queue-operation', operation: 'consumed', sessionId, source_uuid: uuid },
    }
    const original = [
      delivery[kind],
      { type: 'assistant', ...base, uuid: crypto.randomUUID(), parentUuid: kind === 'receipt' ? null : prompt,
        message: { role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(SKIP_PRECOMPACT_THRESHOLD) }] } },
      { type: 'system', subtype: 'compact_boundary', ...base, uuid: boundary, parentUuid: null,
        content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 100 } },
      { type: 'user', ...base, uuid: crypto.randomUUID(), parentUuid: boundary, isCompactSummary: true,
        message: { role: 'user', content: 'Current summary' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(path, original)
    expectDuplicate(await run([...streamArgs, '--resume', sessionId], peerFrame))
    expect((await readFile(path, 'utf8')).startsWith(original)).toBe(true)
  })
}, 30_000)

test.each(['collaboration', 'scheduled'] as const)('headless %s inbox acknowledges queued then consumed and deduplicates control deliveries', async kind => {
  await withResumeFixture(async ({ run }) => {
    const payload = kind === 'scheduled'
      ? { subtype: 'enqueue_scheduled_task', start_if_idle: true, message_id: 'stable', text: '/clear @missing-fixture-file.txt', scheduled_task: scheduledTask }
      : { subtype: 'enqueue_session_message', start_if_idle: true, message_id: 'stable', sender_session_id: 'peer', text: '/clear @missing-fixture-file.txt' }
    const input = ['first', 'retry'].map(request_id => JSON.stringify({ type: 'control_request', request_id, request: payload })).join('\n') + '\n'
    const first = await run(streamArgs, input)
    expect(first).toMatchObject({ code: 0, requests: 1 })
    const events = first.stdout.trim().split('\n').map(line => JSON.parse(line))
    const receipt = events.find(event => event.subtype === 'session_message_receipt')
    expect(events.find(event => event.subtype === 'input_turn_start')?.message_uuids).toEqual([receipt.source_uuid])
    const controls = events.filter(event => event.type === 'control_response')
    expect(controls).toHaveLength(2)
    expect(controls[0].response.response).toMatchObject({ status: 'queued', duplicate: false })
    expect(controls[1].response.response.duplicate).toBe(true)
    expect(events.filter(event => event.subtype === 'session_message_receipt')).toMatchObject([{ message_id: 'stable', status: 'consumed' }])
    if (kind === 'scheduled') expect(events.find(event => event.type === 'user' && event.isReplay)?.scheduledTask).toEqual(scheduledTask)
    const resumed = await run([...streamArgs, '--resume', receipt.session_id], input)
    expect(resumed).toMatchObject({ code: 0, requests: 1 })
    const resumedEvents = resumed.stdout.trim().split('\n').map(line => JSON.parse(line))
    const resumedControls = resumedEvents.filter(event => event.type === 'control_response')
    expect(resumedControls).toHaveLength(2)
    expect(resumedControls.every(event => event.response.response.status === 'consumed' && event.response.response.duplicate)).toBe(true)
  })
}, 30_000)

async function withResumeFixture(check: (fixture: {
  cwd: string
  sessionId: string
  path: string
  run: (args: string[], input: string, resumeInterrupted?: boolean) => Promise<{ code: number; stderr: string; stdout: string; requests: number }>
}) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'cli-resume-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let requests = 0
  try {
    const cwd = await realpath(home)
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      if (new URL(request.url).pathname.endsWith('/messages')) requests++
      return new Response(completion(), { headers: { 'content-type': 'text/event-stream' } })
    } })
    const env = cliEnvironment(cwd, server.url.origin)
    await ensureEchoFlowConfigRoot(env.CLAUDE_CONFIG_DIR!)
    const sessionId = crypto.randomUUID()
    const dir = join(env.CLAUDE_CONFIG_DIR!, 'projects', sanitizePath(cwd))
    await mkdir(dir, { recursive: true })
    await check({
      cwd, sessionId, path: join(dir, `${sessionId}.jsonl`),
      async run(args, input, resumeInterrupted = false) {
        const child = spawnWithInput(['./bin/agentmates', '--bare', '-p', ...args], {
          ...env, ...(resumeInterrupted && { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' }),
        }, input)
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ])
        return { code, stderr, stdout, requests }
      },
    })
  } finally {
    await server?.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}

test.each(['dsh-native', 'antigravity-acp', 'future', 'mismatched-id', 'legacy', 'pin-only'] as const)(
  'CLI resume checks the %s binding before writing history or calling the model',
  async kind => withResumeFixture(async ({ cwd, sessionId, path, run }) => {
    const legacy = {
      schemaVersion: 1, driverId: 'legacy-echoflow-runtime', engineId: 'echoflow-agent',
      installationId: 'bundled', nativeSessionId: sessionId, cwd,
    }
    const bindings = {
      'dsh-native': {
        ...legacy, driverId: 'dsh-native', installationId: 'native-' + sessionId,
        nativeSessionId: crypto.randomUUID(), providerId: 'fixture', modelId: 'fixture-model',
        installationFingerprint: 'a'.repeat(64), accountFingerprint: 'b'.repeat(64),
      },
      'antigravity-acp': { ...legacy, driverId: 'antigravity-acp', engineId: 'antigravity', installationId: 'agy-fixture' },
      future: { ...legacy, schemaVersion: 2 },
      'mismatched-id': { ...legacy, nativeSessionId: crypto.randomUUID() },
      legacy: { ...legacy, extension: 'keep' },
      'pin-only': undefined,
    }
    const base = { sessionId, cwd, timestamp: new Date().toISOString(), isSidechain: false }
    const prompt = crypto.randomUUID()
    const original = [
      { type: 'session-meta', workDir: cwd, executionBinding: bindings[kind],
        cliRuntimeId: kind === 'pin-only' ? 'installed' : undefined },
      { ...base, type: 'user', uuid: prompt, parentUuid: null, message: { role: 'user', content: 'first question' } },
      { ...base, type: 'assistant', uuid: crypto.randomUUID(), parentUuid: prompt,
        message: { role: 'assistant', id: 'msg_first', type: 'message', content: [{ type: 'text', text: 'first answer' }] } },
      { type: 'session-meta', customTitle: 'Retain the original binding' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(path, original)
    const args = kind === 'antigravity-acp' ? ['--continue'] : ['--resume', kind === 'future' ? path : sessionId]
    const result = await run(args, 'follow up')
    const saved = await readFile(path, 'utf8')
    if (kind === 'legacy' || kind === 'pin-only') {
      expect(result).toMatchObject({ code: 0, requests: 1 })
      expect(saved.startsWith(original)).toBe(true)
      expect(saved).toContain('follow up')
    } else {
      expect(result).toMatchObject({ code: 1, requests: 0 })
      expect(result.stderr).toMatch(/execution binding|bound runtime/i)
      expect(saved).toBe(original)
    }
  }),
  30_000,
)

test.each(['scheduled', 'collaboration'] as const)('cold CLI auto-resume never restarts a consumed %s delivery', async kind => {
  await withResumeFixture(async ({ sessionId, path, run }) => {
    const request = kind === 'scheduled'
      ? { subtype: 'enqueue_scheduled_task', text: 'scheduled check', scheduled_task: scheduledTask }
      : { subtype: 'enqueue_session_message', sender_session_id: 'peer', text: 'peer check' }
    const delivery = JSON.stringify({
      type: 'control_request', request_id: 'deliver',
      request: { ...request, message_id: 'occurrence', start_if_idle: true },
    }) + '\n'
    const first = await run([...streamArgs, '--session-id', sessionId], delivery)
    expect(first).toMatchObject({ code: 0, requests: 1 })
    const events = first.stdout.trim().split('\n').map(line => JSON.parse(line))
    const receipt = events.find(event => event.subtype === 'session_message_receipt')
    expect(receipt).toMatchObject({ status: 'consumed', message_id: 'occurrence' })

    // Reopen the durable prefix before the first reply. For a peer, simulate
    // the later interruption after a completed tool but before its follow-up.
    const rows = (await readFile(path, 'utf8')).trim().split('\n')
    const index = rows.findIndex(line => JSON.parse(line).uuid === receipt.source_uuid)
    expect(index).toBeGreaterThanOrEqual(0)
    const prompt = JSON.parse(rows[index]!)
    const prefix = rows.slice(0, index + 1)
    if (kind === 'scheduled') {
      expect(prompt).toMatchObject({ type: 'user', scheduledTask })
    } else {
      expect(prompt).toMatchObject({ type: 'user', isMeta: true, origin: { kind: 'channel', server: 'session-collaboration' } })
      const base = { sessionId, cwd: prompt.cwd, isSidechain: false }
      const sentAt = Date.parse(prompt.timestamp)
      const toolId = crypto.randomUUID()
      prefix.push(JSON.stringify({
        ...base, type: 'assistant', uuid: toolId, parentUuid: prompt.uuid, timestamp: new Date(sentAt + 1).toISOString(),
        message: { role: 'assistant', id: 'msg_read', type: 'message',
          content: [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'fixture' } }] },
      }), JSON.stringify({
        ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: toolId, timestamp: new Date(sentAt + 2).toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'read completed' }] },
      }))
    }
    await writeFile(path, prefix.join('\n') + '\n')
    const initialize = JSON.stringify({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }) + '\n'
    for (let restart = 0; restart < 2; restart++) {
      const resumed = await run([...streamArgs, '--resume', sessionId], initialize + delivery, true)
      expect(resumed.code).toBe(0)
      const frames = resumed.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(frames.find(frame => frame.response?.request_id === 'deliver')?.response.response)
        .toMatchObject({ duplicate: true, status: 'consumed' })
      expect(resumed.requests).toBe(1)
      expect(frames.filter(frame => frame.subtype === 'input_turn_start' || frame.subtype === 'session_message_receipt')).toHaveLength(0)
    }
  })
}, 30_000)
