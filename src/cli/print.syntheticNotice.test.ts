import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { MockReply } from '../../scripts/quality-gate/mock-llm/scriptedModel.js'
import { startMockLlmServer, type MockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'
import { makeResultMessage } from '../bridge/bridgeMessaging.js'
import type { SDKUserMessage } from '../entrypoints/agentSdkTypes.js'
import { isStdoutMessage, type StdoutMessage } from '../entrypoints/sdk/controlTypes.js'

type Content = string | { type: 'text'; text: string }[]

function input(content: Content, isSynthetic = false) {
  return {
    type: 'user', uuid: crypto.randomUUID(), parent_tool_use_id: null, session_id: '',
    message: { role: 'user', content },
    ...(isSynthetic ? { isSynthetic: true } : {}),
  } satisfies SDKUserMessage
}

type Entry = {
  type: string
  uuid: string
  parentUuid?: string
  message: { content: string | { type: string; text?: string }[]; stop_reason?: string }
  isSynthetic?: boolean
}

async function* readCliEvents(source: Readable): AsyncGenerator<StdoutMessage> {
  const output = createInterface({ input: source })
  try {
    for await (const line of output) {
      if (!line.trim()) continue
      const event: unknown = JSON.parse(line)
      if (!isStdoutMessage(event)) throw new Error('Invalid CLI stdout message')
      yield event
    }
  } finally {
    output.close()
    source.destroy()
  }
}

test('CLI stdout preserves the input header, synthetic replay and terminal result', async () => {
  const notice = input([{ type: 'text', text: '/cost' }], true)
  const session_id = crypto.randomUUID()
  const frames = [
    { type: 'system', subtype: 'input_turn_start', session_id, uuid: crypto.randomUUID(), message_uuids: [notice.uuid] },
    { ...notice, session_id, isReplay: true },
    makeResultMessage(session_id),
  ] satisfies StdoutMessage[]
  const source = Readable.from(frames.map(frame => JSON.stringify(frame) + '\n'))
  expect(await Array.fromAsync(readCliEvents(source))).toEqual(frames)
  expect(source.listenerCount('data')).toBe(0)
})

test.each([
  { type: 'system', subtype: 'input_turn_start', session_id: 'fixture', uuid: crypto.randomUUID() },
  { ...input('notice', true), isReplay: true, message: { role: 'user' } },
  { type: 'result', subtype: 'success' },
])('CLI stdout rejects an incomplete $type frame', async frame => {
  const source = Readable.from([JSON.stringify(frame) + '\n'])
  await expect(Array.fromAsync(readCliEvents(source))).rejects.toThrow('Invalid CLI stdout message')
  expect(source.listenerCount('data')).toBe(0)
})

async function runCli(batch: ReturnType<typeof input>[], duringTool = false) {
  const home = await mkdtemp(join(tmpdir(), 'print-synthetic-'))
  const originalConfig = process.env.CLAUDE_CONFIG_DIR
  const queued = duringTool || batch.length > 1
  const turnCount = queued && !duringTool ? 2 : 1
  const fixture = join(home, 'fixture.txt')
  const seed = input('open a turn for queued input')
  let sendBatch: (() => void) | undefined
  function reply(): MockReply {
    // Feed the whole batch through stdin while the preceding request is active.
    const first = sendBatch !== undefined
    sendBatch?.()
    sendBatch = undefined
    if (first && duringTool) {
      return {
        kind: 'message', stopReason: 'tool_use', chunkDelayMs: 100,
        content: [
          { type: 'text', text: 'inspecting fixture' },
          { type: 'tool_use', id: 'read_fixture', name: 'Read', input: { file_path: fixture } },
        ],
      }
    }
    return {
      kind: 'message', stopReason: 'end_turn', chunkDelayMs: first ? 100 : 0,
      content: [{ type: 'text', text: 'part one' }, { type: 'text', text: 'part two' }],
    }
  }
  let server: MockLlmServer | undefined
  try {
    server = startMockLlmServer(reply)
    const endpoint = URL.parse(server.url)
    if (endpoint?.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.port === '0') {
      throw new Error('Expected a loopback mock server with a bound TCP port')
    }
    if (duringTool) await Bun.write(fixture, 'fixture read by the mock turn')
    const env = createSandboxedTestEnvironment(home, {
      NODE_ENV: 'production', CI: '1', ECHOFLOW_SKIP_DOTENV: '1',
      ECHOFLOW_SESSION_ID: crypto.randomUUID(), CLAUDE_CODE_EAGER_FLUSH: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: server.url,
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    })
    const root = env.CLAUDE_CONFIG_DIR
    if (!root) throw new Error('Missing sandbox config directory')
    const child = Bun.spawn([
      resolve('bin/agentmates'), '--bare', '-p', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
    ], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => child.kill(), 20_000)
    const errors = new Response(child.stderr).text()
    try {
      const writeBatch = () => {
        child.stdin.write(batch.map(item => JSON.stringify(item)).join('\n') + '\n')
        void child.stdin.flush()
      }
      if (queued) {
        sendBatch = writeBatch
        child.stdin.write(JSON.stringify(seed) + '\n')
        await child.stdin.flush()
      } else {
        writeBatch()
      }
      const events: StdoutMessage[] = []
      const results: Extract<StdoutMessage, { type: 'result' }>[] = []
      let rows: Entry[] = []
      for await (const event of readCliEvents(Readable.from(child.stdout))) {
        events.push(event)
        if (event.type !== 'result') continue
        results.push(event)
        if (results.length !== turnCount) continue
        // Take the snapshot with stdin still open. Shutdown's own flush must
        // not make a prematurely emitted result appear durable.
        const paths = [...new Bun.Glob(`projects/*/${event.session_id}.jsonl`).scanSync({ cwd: root })]
        expect(paths).toHaveLength(1)
        const [path] = paths
        if (!path) throw new Error('Missing session transcript at result time')
        const raw = await Bun.file(join(root, path)).text()
        rows = raw.trim().split('\n').map(line => JSON.parse(line))
        child.stdin.end()
      }
      const [stderr, code] = await Promise.all([errors, child.exited])
      expect({ code, stderr }).toMatchObject({ code: 0 })
      const result = results.at(-1)
      if (!result) throw new Error('Missing CLI result')
      expect(results.map(event => event.subtype)).toEqual(Array(turnCount).fill('success'))
      const withSubtype = events.filter(event => 'subtype' in event)
      expect(withSubtype.filter(event => event.subtype === 'local_command')).toHaveLength(0)
      expect(withSubtype.filter(event => event.subtype === 'input_turn_start').at(-1)?.message_uuids)
        .toEqual(duringTool ? [seed.uuid] : batch.map(item => item.uuid))
      expect(server.requests).toHaveLength(queued ? 2 : 1)
      const finalRequest = server.requests.at(-1)?.body.messages
      if (!finalRequest) throw new Error('Missing mock request messages')
      const wire = finalRequest.slice(finalRequest.findLastIndex(m => m.role === 'assistant') + 1)
      expect(wire.map(m => m.role)).toEqual(['user'])
      if (wire[0]?.content === undefined) throw new Error('Missing user input on the wire')
      const content = JSON.stringify(wire[0].content)
      if (duringTool) expect(content).toContain('fixture read by the mock turn')
      let position = -1
      for (const item of batch) {
        const text = item.message.content
        for (const part of typeof text === 'string' ? [text] : text.map(block => block.text)) {
          const next = content.indexOf(part, position + 1)
          expect(next).toBeGreaterThan(position)
          position = next
        }
      }

      const session = result.session_id
      const users = rows.filter(row => row.type === 'user' && row.uuid !== seed.uuid)
      expect(users.some(row => row.isSynthetic === true)).toBe(true)
      const assistants = rows.filter(row => row.type === 'assistant')
      expect(assistants).toHaveLength(server.requests.length * 2)
      expect(assistants.at(-1)?.message.stop_reason).toBe('end_turn')
      const replays = events
        .filter(event => event.type === 'user' && event.isReplay === true)
        .filter(event => event.uuid !== seed.uuid)
      expect(replays.map(({ uuid, isSynthetic, message }) => {
        if (!message || typeof message !== 'object' || !('content' in message)) {
          throw new Error('Missing replayed user content')
        }
        return [uuid, isSynthetic, message.content]
      })).toEqual(batch.map(item => [item.uuid, item.isSynthetic, item.message.content]))

      process.env.CLAUDE_CONFIG_DIR = root
      const { SessionService } = await import('../server/services/sessionService.js')
      const restored = await new SessionService().getSessionMessages(session, { includeSubagents: false })
      const textReplies = assistants.filter(row =>
        Array.isArray(row.message.content) && row.message.content.some(block => block.type === 'text'),
      )
      expect(restored.filter(row => row.type === 'assistant').map(row => row.id))
        .toEqual(textReplies.map(row => row.uuid))
      const visible = restored.filter(row => row.type === 'user' && row.id !== seed.uuid)
      return { users, visible }
    } finally {
      clearTimeout(timer)
      sendBatch = undefined
      if (child.exitCode === null) child.kill()
      await Promise.all([child.exited, errors])
    }
  } finally {
    if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfig
    await server?.stop()
    await rm(home, { recursive: true, force: true })
  }
}

test.each(['fixture notice without a template', '/cost'])(
  'an SDK notice is literal model input, hidden after restore (%s)', async text => {
    const notice = input(text, true)
    const { users, visible } = await runCli([notice])
    expect(users).toMatchObject([{ uuid: notice.uuid, isSynthetic: true, message: { content: text } }])
    expect(visible).toEqual([])
  }, 30_000,
)

test.each(['human first', 'notice first'])('a mixed batch runs once and restores only the human (%s)', async order => {
  const human = input('follow up from the user')
  const notice = input(order === 'human first'
    ? [{ type: 'text', text: 'context block' }, { type: 'text', text: '/cost' }]
    : 'service notice', true)
  const batch = order === 'human first' ? [human, notice] : [notice, human]
  const { users, visible } = await runCli(batch)
  expect(users.map(row => [row.uuid, row.isSynthetic, row.message.content]))
    .toEqual(batch.map(item => [item.uuid, item.isSynthetic, item.message.content]))
  expect(users[1]!.parentUuid).toBe(users[0]!.uuid)
  expect(visible).toMatchObject([{ id: human.uuid, content: human.message.content }])
}, 30_000)

test('adjacent inputs coalesce by provenance and replay each UUID once in order', async () => {
  const first = input('first human')
  const second = input('second human')
  const notice = input('notice one', true)
  const another = input('notice two', true)
  const last = input('human after notices')
  const { users, visible } = await runCli([first, second, notice, another, last])
  expect(users.map(row => [row.uuid, row.isSynthetic, row.message.content])).toEqual([
    [second.uuid, undefined, 'first human\nsecond human'],
    [another.uuid, true, 'notice one\nnotice two'],
    [last.uuid, undefined, 'human after notices'],
  ])
  expect(visible.map(row => row.content)).toEqual(['first human\nsecond human', 'human after notices'])
}, 30_000)

test('a batch of notices replays each original payload only once', async () => {
  const notice = input('notice one', true)
  const another = input('notice two', true)
  const { users, visible } = await runCli([notice, another])
  expect(users).toMatchObject([{
    uuid: another.uuid, isSynthetic: true, message: { content: 'notice one\nnotice two' },
  }])
  expect(visible).toEqual([])
}, 30_000)

test('a notice drained as a tool continuation retains its source and UUID', async () => {
  const notice = input('host notice during a read', true)
  const { users, visible } = await runCli([notice], true)
  expect(users.filter(row => row.uuid === notice.uuid)).toMatchObject([{
    isSynthetic: true, message: { content: notice.message.content },
  }])
  expect(visible).toEqual([])
}, 30_000)
