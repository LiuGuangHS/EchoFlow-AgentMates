import { afterEach, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const messages: any[] = []
  let diagnostics = ''
  child.stdout.on('data', data => { diagnostics += data })
  child.stderr.on('data', data => { diagnostics += data })
  child.on('message', frame => messages.push(frame))
  const exit = new Promise<number | null>(resolve => child.once('close', resolve))
  cleanup.push(async () => {
    if (child.exitCode === null) child.kill('SIGKILL')
    await exit
    if (!previous) rmSync(root, { recursive: true, force: true })
  })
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
        } else if (child.exitCode !== null || messages.some(frame => frame.kind === 'fatal')) {
          finish(new Error(JSON.stringify(messages) + diagnostics))
        }
      }
      child.on('message', check)
      child.on('close', check)
      check()
    })
  }
  return { child, root, home, messages, exit, wait, logs: () => diagnostics }
}

const apiKey = 'offline-native-token'
const open = {
  v: 1, kind: 'open', id: 1, model: 'demo/model', apiKey,
  binding: 'b'.repeat(64),
}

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
  const dir = join(home, 'sessions')
  const log = readdirSync(dir, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith('.jsonl.zstd'))!
  const stored = zstdDecompressSync(readFileSync(join(dir, log))).toString()
  expect(stored).toContain(nativeSessionId)
  expect(stored).toContain('message-2')
  expect(stored + logs() + JSON.stringify(messages)).not.toContain(apiKey)
  const inputsHash = createHash('sha256')
    .update(JSON.stringify(['message-2', 'same text']))
    .update(JSON.stringify(['message-3', 'same text'])).digest('hex')
  const last = { messageUuid: 'message-3', replyLength: 3, replyHash: createHash('sha256').update('你🌍').digest('hex') }
  const path = join(dir, log)
  const original = readFileSync(path)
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
