import { afterEach, expect, test } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'

const worker = fileURLToPath(new URL('../src/nativeWorker.js', import.meta.url))
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function launch(previous?: string) {
  const root = previous ?? mkdtempSync(join(tmpdir(), 'native-worker-'))
  if (!previous) cleanup.push(async () => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'dsh')
  const cwd = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(home, 'cordis.patch.yml'), [
    '- id: tool-bash', '  disabled: false',
    '- insert:', '    - id: acp', '      name: "@deepseek-ai/dsh-acp"',
    '    - id: web-server', '      name: "@deepseek-ai/dsh-host-webserver"',
  ].join('\n'))
  writeFileSync(join(cwd, '.env'), 'ECHOFLOW_NATIVE_TOKEN=wrong-key')
  const child = spawn(process.execPath, [worker], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    cwd,
    env: {
      HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'claude'),
      DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
    },
  })
  return { ...observeWorker(child), root, home }
}

function observeWorker(child: ChildProcess) {
  const messages: any[] = []
  let diagnostics = ''
  let closed = false
  let failure: Error | undefined
  const collect = (data: Buffer) => { diagnostics += data }
  const record = (frame: unknown) => { messages.push(frame) }
  const onError = (error: Error) => { failure = error }
  const { stdout, stderr } = child
  child.on('error', onError)
  const exit = new Promise<number | null>(resolve => child.once('close', code => {
    closed = true
    child.off('error', onError)
    child.off('message', record)
    stdout?.off('data', collect)
    stderr?.off('data', collect)
    resolve(code)
  }))
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  })
  if (!stdout || !stderr) throw new Error('Expected both native worker diagnostic pipes')
  stdout.on('data', collect)
  stderr.on('data', collect)
  child.on('message', record)
  async function wait(kind: string, id: number) {
    return await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('missing ' + kind)), 10_000)
      function finish(error?: Error) {
        clearTimeout(timeout)
        child.off('message', check)
        child.off('close', check)
        if (error) reject(error)
      }
      function check() {
        const found = messages.find(frame => frame.kind === kind && frame.id === id)
        if (found) {
          finish()
          resolve(found)
        } else if (closed || messages.some(frame => frame.kind === 'fatal')) {
          finish(failure ?? new Error(JSON.stringify(messages) + diagnostics))
        }
      }
      child.on('message', check)
      child.on('close', check)
      check()
    })
  }
  return { child, messages, exit, wait, logs: () => diagnostics }
}

test.each(['stdout', 'stderr'])('rejects a worker without its %s diagnostic pipe', missing => {
  const child = spawn(process.execPath, ['-e', ''], {
    stdio: ['ignore', missing === 'stdout' ? 'ignore' : 'pipe', missing === 'stderr' ? 'ignore' : 'pipe'],
  })
  expect(() => observeWorker(child)).toThrow('Expected both native worker diagnostic pipes')
})

test('a worker closing before ready releases the pending wait and listeners', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stderr.write("closed early")'])
  const { wait, exit } = observeWorker(child)
  await expect(wait('ready', 0)).rejects.toThrow('closed early')
  expect(await exit).toBe(0)
  expect(child.listenerCount('error')).toBe(0)
  expect(child.listenerCount('message')).toBe(0)
  expect(child.listenerCount('close')).toBe(0)
  expect(child.stdout.listenerCount('data')).toBe(0)
  expect(child.stderr.listenerCount('data')).toBe(0)
})

const apiKey = 'offline-native-token'
const open = {
  v: 1, kind: 'open', id: 1, model: 'demo/model', apiKey,
  binding: 'b'.repeat(64),
}

function sessionLogPath(home: string) {
  const dir = join(home, 'sessions')
  const logs = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl.zstd'))
  expect(logs).toHaveLength(1)
  return join(dir, logs[0]!)
}

test.each([
  { behavior: 'tool_call_success', outcome: 'error' },
  { behavior: 'stall', outcome: 'cancelled' },
] as const)('cold recovery preserves the live outcome after $behavior and accepts the next input', async ({ behavior, outcome }) => {
  const server = await startMockLlmServer({
    apiKey, sequence: [behavior, 'success'], successText: 'continued',
    toolName: 'bash', toolArguments: JSON.stringify({ command: 'echo unexpected > marker' }),
  })
  cleanup.push(() => server.close())
  const { child, exit, wait, root, home } = launch()
  await wait('ready', 0)
  child.send({ ...open, baseURL: server.baseURL })
  const { nativeSessionId } = await wait('opened', 1)
  const messageUuid = 'first'
  const text = 'first input'
  child.send({ v: 1, kind: 'send', id: 2, messageUuid, text })
  expect(await wait('consumed', 2)).toMatchObject({ messageUuid })
  if (behavior === 'stall') {
    await expect.poll(() => server.requests.length, { timeout: 5_000 }).toBe(1)
    child.send({ v: 1, kind: 'cancel', id: 3, target: 2 })
  }
  expect(await wait('completed', 2)).toMatchObject({
    reason: outcome, flushed: true, tool: behavior === 'tool_call_success',
  })
  child.send({ v: 1, kind: 'close', id: behavior === 'stall' ? 4 : 3 })
  expect(await exit).toBe(0)
  const events = zstdDecompressSync(readFileSync(sessionLogPath(home))).toString().trimEnd().split('\n')
    .slice(1).map(line => JSON.parse(line))
  expect(events.some(event => event.type === 'tool/call' || event.type === 'tool/result')).toBe(false)
  expect(existsSync(join(root, 'workspace', 'marker'))).toBe(false)

  const nativeCheckpoint = {
    inputsHash: createHash('sha256').update(JSON.stringify([messageUuid, text])).digest('hex'),
    last: { messageUuid, replyLength: 0, replyHash: createHash('sha256').digest('hex') },
  }
  const restored = launch(root)
  await restored.wait('ready', 0)
  restored.child.send({ ...open, baseURL: server.baseURL, nativeSessionId, nativeCheckpoint })
  const opened = await restored.wait('opened', 1)
  expect(opened.nativeSessionId).toBe(nativeSessionId)
  expect(opened.nativeRecovery).toEqual({ messageUuid, outcome, missingText: '' })
  expect(server.requests).toHaveLength(1)
  restored.child.send({ v: 1, kind: 'send', id: 2, messageUuid: 'next', text: 'continue now' })
  expect(await restored.wait('completed', 2)).toMatchObject({ reason: 'end_turn', flushed: true, tool: false })
  restored.child.send({ v: 1, kind: 'close', id: 3 })
  expect(await restored.exit).toBe(0)
  expect(restored.messages.filter(frame => frame.kind === 'delta').map(frame => frame.text).join('')).toBe('continued')
  expect(server.requests).toHaveLength(2)
  expect(JSON.stringify(server.requests[1]!.body)).toContain('continue now')
  expect(existsSync(join(root, 'workspace', 'marker'))).toBe(false)
}, 30_000)

test('controlled worker verifies consumed history and refuses pending or interrupted logs without repair', async () => {
  const server = await startMockLlmServer({
    apiKey, sequence: ['reasoning_success', 'success'], successText: '你🌍好', reasoningText: '公开思考', chunkSize: 1,
  })
  cleanup.push(() => server.close())
  const { child, exit, messages, wait, logs, home, root } = launch()
  expect(await wait('ready', 0)).toMatchObject({ v: 1, seq: 1, version: '0.2.1-rc.5' })
  child.send({ ...open, baseURL: server.baseURL })
  const { nativeSessionId } = await wait('opened', 1)
  expect(server.requests).toHaveLength(0)
  for (const id of [2, 3]) {
    const messageUuid = 'message-' + id
    child.send({ v: 1, kind: 'send', id, messageUuid, text: 'same text' })
    expect(await wait('completed', id)).toMatchObject({ reason: 'end_turn', flushed: true })
    const turn = messages.filter(frame => frame.id === id)
    expect(turn.slice(0, 2).map(f => f.kind)).toEqual(['accepted', 'consumed'])
    expect(turn.filter(f => f.kind === 'consumed')).toMatchObject([{ messageUuid }])
    expect(turn.filter(f => f.kind === 'delta').map(f => f.text).join('')).toBe('你🌍好')
    if (id === 2) expect(turn.filter(f => f.kind === 'thinking').map(f => f.text).join('')).toBe('公开思考')
  }
  child.send({ v: 1, kind: 'close', id: 4 })
  expect(await exit).toBe(0)
  expect(messages.map(f => f.seq)).toEqual(messages.map((_, i) => i + 1))
  expect(server.requests).toHaveLength(2)
  for (const request of server.requests) {
    const body = request.body as { model: string, tools?: unknown[] }
    expect(body.model).toBe(open.model)
    expect(body.tools ?? []).toEqual([])
  }
  const path = sessionLogPath(home)
  const original = readFileSync(path)
  const stored = zstdDecompressSync(original).toString()
  expect(stored).toContain(nativeSessionId)
  expect(stored).toContain('message-2')
  expect(stored + logs() + JSON.stringify(messages)).not.toContain(apiKey)
  const inputsHash = createHash('sha256')
    .update(JSON.stringify(['message-2', 'same text']))
    .update(JSON.stringify(['message-3', 'same text'])).digest('hex')
  const last = { messageUuid: 'message-3', replyLength: 3, replyHash: createHash('sha256').update('你🌍').digest('hex') }
  const lines = stored.trimEnd().split('\n')
  const events = lines.slice(1).map(line => JSON.parse(line))
  const inbox = events.findIndex(event => event.type === 'agent/inbox/spliced' && event.data.inserted[0]?.id === 'message-3')
  expect(inbox).toBeGreaterThan(0)
  const encode = (rows: unknown[]) => Buffer.concat([
    zstdCompressSync(lines[0] + '\n'),
    zstdCompressSync(rows.map(row => JSON.stringify(row)).join('\n') + '\n'),
  ])
  const wrongModel = structuredClone(events)
  wrongModel.find(event => event.type === 'request/header').data.header.config.model = 'other'
  const firstOnly = {
    inputsHash: createHash('sha256').update(JSON.stringify(['message-2', 'same text'])).digest('hex'),
    last: { ...last, messageUuid: 'message-2' },
  }
  for (const { bytes, nativeCheckpoint } of [
    { bytes: encode(events.slice(0, inbox + 1)), nativeCheckpoint: firstOnly },
    { bytes: encode(events.slice(0, -1)), nativeCheckpoint: { inputsHash, last } },
    { bytes: encode(wrongModel), nativeCheckpoint: { inputsHash, last } },
    { bytes: Buffer.concat([original, Buffer.from([0x28, 0xb5])]), nativeCheckpoint: { inputsHash, last } },
  ]) {
    writeFileSync(path, bytes)
    const interrupted = launch(root)
    await interrupted.wait('ready', 0)
    interrupted.child.send({ ...open, baseURL: server.baseURL, nativeSessionId, nativeCheckpoint })
    expect(await interrupted.wait('fatal', 1)).toMatchObject({ code: 'history' })
    expect(await interrupted.exit).not.toBe(0)
    expect(readFileSync(path)).toEqual(bytes)
  }
  writeFileSync(path, original)
  const restored = launch(root)
  await restored.wait('ready', 0)
  restored.child.send({ ...open, baseURL: server.baseURL, nativeSessionId, nativeCheckpoint: { inputsHash, last } })
  expect((await restored.wait('opened', 1)).nativeRecovery).toEqual({
    messageUuid: 'message-3', outcome: 'completed', missingText: '好',
  })
  restored.child.send({ v: 1, kind: 'close', id: 2 })
  expect(await restored.exit).toBe(0)
  expect(server.requests).toHaveLength(2)
}, 30_000)

test.each([
  { ...open, v: 2 }, { ...open, id: 2 }, { ...open, kind: 'unknown' },
  { ...open, baseURL: 'https://example.invalid' },
])('invalid worker request is rejected before creating a session ($kind, $id, $v)', async input => {
  const { child, exit, wait, messages } = launch()
  await wait('ready', 0)
  child.send({ baseURL: 'http://127.0.0.1:1', ...input })
  expect(await exit).not.toBe(0)
  expect(messages.map(frame => frame.kind)).toEqual(['ready', 'fatal'])
  expect(JSON.stringify(messages)).not.toContain(apiKey)
}, 15_000)
