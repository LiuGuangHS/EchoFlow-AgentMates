import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import treeKill from 'tree-kill'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { MockReply, MockRequest } from '../../scripts/quality-gate/mock-llm/scriptedModel.js'
import { startMockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'
import type { SDKControlRequestInner, SDKControlResponse } from '../entrypoints/sdk/controlTypes.js'
import { projectMemoryIdentity } from '../memdir/projectMemory.js'
import { buildEchoFlowOwnershipMarker } from '../utils/echoFlowConfigRoot.js'
import { sanitizePath } from '../utils/path.js'
import { validateUuid } from '../utils/uuid.js'

const firstReply = 'First foreground reply'
const followUp = 'Continue the foreground conversation'
const topicText = '# Project conventions\nUse the offline fixtures.\n'
const originalText = '# Existing topic\nKeep this version.\n'
const writeId = 'toolu_dream_write'
const dreamPrompt = '# Dream: Memory Consolidation'

type Entry = {
  type: string
  subtype?: string
  uuid?: string
  parentUuid?: string | null
  timestamp?: string
  message?: { content?: unknown }
  response?: SDKControlResponse['response']
  task_id?: string
  task_type?: string
  status?: string
}

async function seedProject(config: string, cwd: string, enabled: boolean) {
  await mkdir(join(cwd, '.git'), { recursive: true })
  const transcripts = join(config, 'projects', sanitizePath(cwd))
  const memory = join(config, 'projects', projectMemoryIdentity(cwd).id, 'memory')
  await mkdir(transcripts, { recursive: true })
  await mkdir(memory, { recursive: true })
  await writeFile(join(config, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  await writeFile(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, projects: { [cwd]: { hasTrustDialogAccepted: true } },
  }))
  await writeFile(join(config, 'settings.json'), JSON.stringify({
    autoMemoryEnabled: true, autoDreamEnabled: enabled,
  }))
  const sessions: string[] = []
  for (let index = 0; index < 5; index++) {
    const sessionId = randomUUID()
    const file = join(transcripts, sessionId + '.jsonl')
    await writeFile(file, JSON.stringify({
      type: 'user', cwd, sessionId, uuid: randomUUID(), parentUuid: null,
      isSidechain: false, timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Project note ' + index },
    }) + '\n')
    sessions.push(sessionId)
  }
  return { transcripts, memory, sessions }
}

function textReply(text: string): MockReply {
  return { kind: 'message', content: [{ type: 'text', text }], stopReason: 'end_turn' }
}

function dreamModel(topic: string) {
  const dreams: MockRequest[] = []
  const writeErrors: boolean[] = []
  const continuations: MockRequest[] = []
  const server = startMockLlmServer(request => {
    const messages = request.messages ?? []
    const body = JSON.stringify(messages)
    if (!body.includes(dreamPrompt)) {
      if (body.includes(followUp)) {
        continuations.push(request)
        return textReply('Second foreground reply')
      }
      return textReply(firstReply)
    }
    dreams.push(request)
    const result = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .find(block => block.type === 'tool_result' && block.tool_use_id === writeId)
    if (result) writeErrors.push(result.is_error === true)
    if (dreams.length > 1) return textReply('Finished reviewing the project')
    return {
      kind: 'message', stopReason: 'tool_use',
      content: [{
        type: 'tool_use', id: writeId, name: 'Write',
        input: { file_path: topic, content: topicText },
      }],
    }
  })
  return { server, dreams, writeErrors, continuations }
}

// Keep the mock's actual tool response off the wire until the CLI has
// acknowledged the settings changes. The provider callback is synchronous.
function holdDreamWrite(provider: string) {
  const release = Promise.withResolvers<void>()
  let held: string | undefined
  const relay = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url)
      const body = request.method === 'POST' ? await request.text() : undefined
      const reply = await fetch(provider + pathname + search, {
        method: request.method, body, headers: { 'content-type': 'application/json' }, redirect: 'error',
      })
      if (held !== undefined || !pathname.endsWith('/v1/messages') || !body?.includes(dreamPrompt)) return reply
      held = await reply.text()
      await release.promise
      return new Response(held, {
        status: reply.status, headers: { 'content-type': reply.headers.get('content-type')! },
      })
    },
  })
  return {
    url: relay.url.origin,
    ready: () => held !== undefined,
    get response() { return held },
    release: release.resolve,
    async stop() {
      release.resolve()
      await relay.stop(true)
    },
  }
}

async function readEntries(file: string, pending = false): Promise<Entry[]> {
  if (pending && !existsSync(file)) return []
  const text = await readFile(file, 'utf8')
  // While the writer is active, only inspect records terminated by a newline.
  const complete = pending ? text.slice(0, text.lastIndexOf('\n') + 1) : text
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function memoryReceipts(entries: Entry[]) {
  return entries.filter(row => row.type === 'memory-saved' || row.subtype === 'memory_saved')
}

function expectConversationContinues(entries: Entry[]) {
  const first = entries.find(row => row.type === 'assistant' && JSON.stringify(row.message?.content ?? '').includes(firstReply))
  const next = entries.find(row => row.type === 'user' && JSON.stringify(row.message?.content ?? '').includes(followUp))
  expect(first?.uuid).toBeDefined()
  expect(next?.parentUuid).toBeTruthy()
  // Attachments can sit between turns. Walk the actual parent chain.
  const ancestors = new Set<string>()
  let parent = next?.parentUuid
  while (parent && !ancestors.has(parent)) {
    ancestors.add(parent)
    parent = entries.find(row => row.uuid === parent)?.parentUuid
  }
  expect(ancestors.has(first!.uuid!)).toBe(true)
}

const changes = (['autoDreamEnabled', 'autoMemoryEnabled'] as const).flatMap(setting => [
  { setting, reopen: false }, { setting, reopen: true },
])
for (const mode of ['success', 'failed write', 'disabled', ...changes] as const) {
  const change = typeof mode === 'object' ? mode : undefined
  const label = typeof mode === 'string' ? mode
    : 'late Write after disabling ' + mode.setting + (mode.reopen ? ' and re-enabling it' : '')
  test('CLI AutoDream transcript receipt while idle and next turn: ' + label, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'cli-auto-dream-'))
    const cwd = join(home, 'project')
    const sessionId = randomUUID()
    try {
      const env = createSandboxedTestEnvironment(home, {
        NODE_ENV: 'production', CI: '1', CALLER_DIR: cwd, ECHOFLOW_SKIP_DOTENV: '1',
        BUN_OPTIONS: '--no-env-file --no-install', GIT_ALLOW_PROTOCOL: 'file',
        CLAUDE_CODE_EAGER_FLUSH: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0', DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
        ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0',
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
      })
      const { transcripts, memory, sessions } = await seedProject(env.CLAUDE_CONFIG_DIR!, cwd, mode !== 'disabled')
      const transcript = join(transcripts, sessionId + '.jsonl')
      const topic = join(memory, 'project-conventions.md')
      const lock = join(memory, '.consolidate-lock')
      // A real Write may not replace an existing topic it has never read.
      if (mode === 'failed write') await writeFile(topic, originalText)
      const { server, dreams, writeErrors, continuations } = dreamModel(topic)
      let barrier: ReturnType<typeof holdDreamWrite> | undefined
      try {
        if (change) barrier = holdDreamWrite(server.url)
        // Only the loopback provider is reachable. The mock never forwards proxy traffic.
        const proxy = server.url
        const local = '127.0.0.1,localhost,::1'
        const child = spawn(process.execPath, [
          '--no-env-file', '--no-install', resolve(import.meta.dir, '../../bin/agentmates'),
          '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
          '--session-id', sessionId, '--strict-mcp-config', '--no-computer-use',
          '--tools', 'Write', '--allowedTools', 'Write', '--system-prompt', 'Offline project fixture',
        ], {
          cwd, detached: process.platform !== 'win32',
          env: {
            ...env, ANTHROPIC_BASE_URL: barrier?.url ?? server.url,
            HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: local,
            http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: local,
          },
        })
        let failure = ''
        let stderr = ''
        let closed = false
        const done = new Promise<void>(resolve => child.once('close', () => {
          closed = true
          resolve()
        }))
        child.on('error', error => { failure = error.message })
        child.stdin.on('error', error => { failure = error.message })
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1000) })
        const events: Entry[] = []
        const output = createInterface({ input: child.stdout })
        output.on('line', line => {
          try {
            events.push(JSON.parse(line))
          } catch {
            failure = 'Invalid stream-json output: ' + line.slice(0, 200)
          }
        })
        const results = () => events.filter(event => event.type === 'result')
        const receipts = () => events.filter(event => event.subtype === 'memory_saved')
        const deadline = Date.now() + 23_000
        async function waitFor(label: string, ready: () => boolean | Promise<boolean>, ms = 10_000) {
          const end = Math.min(deadline, Date.now() + ms)
          while (!await ready()) {
            if (failure || closed || Date.now() >= end) {
              const reason = failure || (child.signalCode ?? child.exitCode ?? 'timeout')
              throw new Error('Waiting for ' + label + ': ' + reason + '\n' + stderr +
                '\n' + JSON.stringify({ results: results().length, dreams: dreams.length, writeErrors, receipts: receipts().length }))
            }
            await Bun.sleep(20)
          }
        }
        async function turn(content: string, number: number, reply: string) {
          child.stdin.write(JSON.stringify({
            type: 'user', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
            message: { role: 'user', content },
          }) + '\n')
          await waitFor(reply, () => results().length >= number)
          expect(results()[number - 1]).toMatchObject({ session_id: sessionId, is_error: false, result: reply })
        }
        async function control(request: SDKControlRequestInner) {
          const id = randomUUID()
          child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n')
          const response = () => events.find(event =>
            event.type === 'control_response' && event.response?.request_id === id)?.response
          await waitFor(request.subtype, () => Boolean(response()))
          const reply = response()!
          if (reply.subtype === 'error') throw new Error(request.subtype + ': ' + reply.error)
          return reply.response
        }
        try {
          await turn('Start the foreground conversation', 1, firstReply)
          if (mode !== 'disabled') {
            if (barrier) await waitFor('held AutoDream Write response', barrier.ready)
            else await waitFor('AutoDream Write result', () => dreams.length >= 2)
            expect(dreams[0]!.tools?.some(tool => tool.name === 'Write')).toBe(true)
            const prompt = JSON.stringify(dreams[0]!.messages)
            for (const id of sessions) expect(prompt).toContain(id)
            if (change && barrier) {
              expect(dreams).toHaveLength(1)
              expect(barrier.response).toContain(writeId)
              expect(existsSync(lock)).toBe(true)
              expect(existsSync(topic)).toBe(false)
              for (const enabled of change.reopen ? [false, true] : [false]) {
                const settings = { [change.setting]: enabled }
                await control({ subtype: 'apply_flag_settings', settings })
                const current = await control({ subtype: 'get_settings' })
                expect(current?.effective).toMatchObject(settings)
              }
              barrier.release()
              // A cancelled request may never produce a tool_result. Observe
              // the old lock rolling back or the forbidden write landing.
              await waitFor('AutoDream rollback or late Write', () => !existsSync(lock) || existsSync(topic))
              expect(existsSync(topic)).toBe(false)
              expect(existsSync(lock)).toBe(false)
            } else {
              expect(writeErrors).toEqual([mode === 'failed write'])
              expect(await readFile(topic, 'utf8')).toBe(mode === 'success' ? topicText : originalText)
            }
          }
          if (mode === 'success') {
            // Leave stdin open and completely idle until both deliveries are observable.
            await waitFor('idle system.memory_saved', () => receipts().length > 0, 4000)
            const receipt = receipts()[0]!
            expect(events.indexOf(receipt)).toBeGreaterThan(events.indexOf(results()[0]!))
            expect(receipt).toMatchObject({
              type: 'system', session_id: sessionId, writtenPaths: [topic], verb: 'Improved',
            })
            expect(validateUuid(receipt.uuid)).not.toBeNull()
            await waitFor('persisted memory receipt', async () =>
              memoryReceipts(await readEntries(transcript, true)).some(row => row.uuid === receipt.uuid), 4000)
          } else if (mode === 'failed write') {
            await waitFor('rollback after rejected Write', () => !existsSync(lock))
          }
          expect(receipts()).toHaveLength(mode === 'success' ? 1 : 0)
          await turn(followUp, 2, 'Second foreground reply')
          child.stdin.end()
          await waitFor('CLI shutdown', () => closed)
          expect(failure).toBe('')
          expect(child.exitCode).toBe(0)
          expect(results()).toHaveLength(2)
          if (change) {
            expect(writeErrors).not.toContain(false)
            const task = events.find(event => event.subtype === 'task_started' && event.task_type === 'dream')
            expect(task?.task_id).toBeTruthy()
            const terminal = events.filter(event =>
              event.subtype === 'task_notification' && event.task_id === task?.task_id)
            expect(terminal).toHaveLength(1)
            expect(terminal[0]!.status).toMatch(/^(stopped|failed)$/)
          } else {
            expect(dreams).toHaveLength(mode === 'disabled' ? 0 : 2)
          }
          expect(continuations).toHaveLength(1)
          const history = continuations[0]!.messages ?? []
          expect(history.some(message =>
            message.role === 'assistant' && JSON.stringify(message.content ?? '').includes(firstReply))).toBe(true)
          expect(JSON.stringify(history)).not.toContain(writeId)
          expect(JSON.stringify(history)).not.toContain('memory_saved')
          const entries = await readEntries(transcript)
          expectConversationContinues(entries)
          const records = memoryReceipts(entries)
          expect(receipts()).toHaveLength(mode === 'success' ? 1 : 0)
          expect(records).toHaveLength(mode === 'success' ? 1 : 0)
          if (mode === 'success') {
            const receipt = records[0]!
            expect(receipt).toMatchObject({
              type: 'memory-saved', subtype: 'memory_saved', sessionId,
              uuid: receipts()[0]!.uuid, timestamp: receipts()[0]!.timestamp,
              writtenPaths: [topic], verb: 'Improved',
            })
            expect(validateUuid(receipt.uuid)).not.toBeNull()
            expect(Number.isFinite(Date.parse(receipt.timestamp!))).toBe(true)
            expect(receipt).not.toHaveProperty('parentUuid')
            expect(entries.filter(row => row.uuid === receipt.uuid)).toHaveLength(1)
            expect(entries.some(row => row.parentUuid === receipt.uuid)).toBe(false)
          } else if (mode === 'disabled' || change) {
            expect(existsSync(topic)).toBe(false)
            if (!change?.reopen) expect(existsSync(lock)).toBe(false)
          }
        } finally {
          if (!closed) {
            child.stdin.end()
            // bin/agentmates starts a second process with inherited stdio.
            const pid = child.pid
            if (pid && pid > 1 && process.platform === 'win32') {
              await new Promise<void>(resolve => treeKill(pid, 'SIGKILL', () => resolve()))
            } else if (pid && pid > 1) {
              try {
                process.kill(-pid, 'SIGKILL')
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
                child.kill('SIGTERM')
              }
            }
            await Promise.race([done, Bun.sleep(1500)])
          }
          output.close()
        }
      } finally {
        try {
          await barrier?.stop()
        } finally {
          await server.stop()
        }
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)
}
