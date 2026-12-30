import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as migration from '../../common/migration-lifecycle.js'
import { SlackApiClient } from '../api.js'
import { SessionStore } from '../../common/session-store.js'

const originalFetch = globalThis.fetch
const hooks: Array<{ mockRestore(): void }> = []
const lifecycle = new migration.AdapterMigrationLifecycle()
const posts: Array<{ channel: string; text: string; thread_ts?: string }> = []
const edits: Array<{ channel: string; text: string; ts: string }> = []
const replies: Array<Response | Error> = []
let root: string
let savedEnv: Map<string, string | undefined>
let server: Bun.Server<string>
let session: Bun.ServerWebSocket<string>
let gateway: Bun.ServerWebSocket<string>
const prompts: string[] = []

async function until(ready: () => boolean) {
  const deadline = performance.now() + 2000
  while (!ready()) {
    if (performance.now() >= deadline) throw Error('Slack fixture timed out')
    await Bun.sleep(5)
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'slack-delivery-'))
  server = Bun.serve<string>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, local) {
      const path = new URL(request.url).pathname
      if (local.upgrade(request, { data: path })) return
      return new Response(null, { status: 404 })
    },
    websocket: {
      open(socket) {
        if (socket.data !== '/gateway') return
        gateway = socket
        socket.send(JSON.stringify({
          type: 'events_api', envelope_id: '1', payload: { event: {
            type: 'message', channel_type: 'im', channel: 'dm', user: 'user', ts: '2.0', thread_ts: '1.0', text: 'question',
          } },
        }))
      },
      message(socket, raw) {
        const message = JSON.parse(String(raw))
        if (message.type === 'user_message') {
          session = socket
          prompts.push(message.content)
        }
      },
    },
  })
  const url = 'ws://127.0.0.1:' + server.port
  const env = createSandboxedTestEnvironment(root, {
    CLAUDE_CONFIG_DIR: root, ADAPTER_SERVER_URL: url, ADAPTER_ALLOWED_PROJECT_ROOTS: root,
    SLACK_BOT_TOKEN: 'fixture-bot', SLACK_APP_TOKEN: 'fixture-app',
  })
  savedEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  await writeFile(join(root, 'adapters.json'), JSON.stringify({ slack: { allowedUsers: ['user'], defaultWorkDir: root } }))
  hooks.push(
    spyOn(migration, 'registerAdapterShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle)),
    spyOn(migration.adapterMigrationLifecycle, 'track').mockImplementation(lifecycle.track.bind(lifecycle)),
    spyOn(SlackApiClient.prototype, 'openSocketConnection').mockResolvedValue(url + '/gateway'),
  )
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/api/auth.test') return Response.json({ ok: true, user_id: 'bot', team_id: 'workspace' })
    if (path === '/api/users.info') return Response.json({ ok: true, user: { real_name: 'User' } })
    if (path === '/api/sessions/power-activity-lease') return Response.json({ ok: true })
    if (path === '/api/sessions') return Response.json({ sessionId: 'fixture-session' })
    if (path === '/api/chat.update') {
      edits.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
    if (path !== '/api/chat.postMessage') throw Error('Unexpected fixture path ' + path)
    posts.push(JSON.parse(String(init?.body)))
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    return reply ?? Response.json({ ok: true, ts: '3.0' })
  }) as typeof fetch
  await import(`../runtime.ts?fixture=${encodeURIComponent(root)}`)
  await until(() => Boolean(session))
})

afterAll(async () => {
  try {
    await lifecycle.quiesce()
  } finally {
    await server?.stop(true)
    for (const hook of hooks.reverse()) hook.mockRestore()
    globalThis.fetch = originalFetch
    for (const [key, value] of savedEnv ?? []) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})

beforeEach(() => {
  posts.length = edits.length = replies.length = 0
})

function startReply() {
  session.send(JSON.stringify({ type: 'input_committed', messageUuid: 'A', replyAnchor: '1.0' }))
  session.send(JSON.stringify({ type: 'input_turn_start', messageUuids: ['A'] }))
}

async function finishReply() {
  session.send(JSON.stringify({ type: 'message_complete' }))
  // The next turn signals that the previous finish() has settled, including any retry.
  session.send(JSON.stringify({ type: 'input_turn_start', messageUuids: ['B'] }))
  session.send(JSON.stringify({ type: 'content_delta', text: 'next reply' }))
  session.send(JSON.stringify({ type: 'message_complete' }))
  await until(() => posts.at(-1)?.text === 'next reply')
}

test('Slack keeps a /clear caption as text when a shared file lacks its URL', async () => {
  const count = prompts.length
  gateway.send(JSON.stringify({
    type: 'events_api', envelope_id: 'file', payload: { event: {
      type: 'message', subtype: 'file_share', channel_type: 'im', channel: 'dm', user: 'user',
      ts: 'file', text: '/clear', files: [{ id: 'F1', name: 'a.png' }],
    } },
  }))
  await until(() => prompts.length > count)
  expect(prompts[count]).toContain('/clear')
  expect(prompts[count]!.trim().startsWith('/')).toBe(false)
})

test('Slack stores direct chats under the authenticated workspace and bot', () => {
  const file = join(root, 'adapter-sessions.json')
  const bot = new SessionStore(file, { platform: 'slack', accountId: 'workspace:bot' })
  const other = new SessionStore(file, { platform: 'slack', accountId: 'another:bot' })
  expect(bot.get('dm')?.sessionId).toBe('fixture-session')
  expect(other.get('dm')).toBeNull()
})

test('Slack pauses when auth returns no workspace for an otherwise identical bot', async () => {
  const primary = session
  const auth = spyOn(SlackApiClient.prototype, 'authTest').mockResolvedValue({ userId: 'bot' })
  try {
    await import(`../runtime.ts?missing-team=${encodeURIComponent(root)}`)
    await until(() => session !== primary || posts.length > 0)
    expect(session === primary).toBe(true)
    expect(posts[0]?.text).toContain('机器人账号')
  } finally {
    auth.mockRestore()
  }
})

test('Slack keeps one threaded reply across the opening browser and turn snapshots', async () => {
  startReply()
  session.send(JSON.stringify({ type: 'content_delta', text: 'before' }))
  session.send(JSON.stringify({ type: 'connected', sessionId: 'fixture-session', stopTurnId: 'A' }))
  session.send(JSON.stringify({ type: 'browser_activity', sessionId: 'fixture-session', activities: [] }))
  session.send(JSON.stringify({ type: 'input_committed', messageUuid: 'A', replyAnchor: '1.0' }))
  session.send(JSON.stringify({ type: 'input_turn_snapshot', messageUuids: ['A'] }))
  session.send(JSON.stringify({ type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [] }))
  session.send(JSON.stringify({ type: 'content_delta', text: 'after' }))
  await finishReply()
  expect(posts.slice(0, -1)).toEqual([{ channel: 'dm', text: 'beforeafter', thread_ts: '1.0' }])
})

test.each(['rejected', 'timeout', 'missing receipt'])('Slack handles a %s second post without replaying its prefix', async outcome => {
  startReply()
  const prefix = 'a'.repeat(3500)
  replies.push(Response.json({ ok: true, ts: '3.0' }))
  if (outcome === 'rejected') replies.push(Response.json({ ok: false, error: 'ratelimited' }, { status: 429 }))
  if (outcome === 'timeout') replies.push(Error('transport timeout'))
  if (outcome === 'missing receipt') replies.push(Response.json({ ok: true }))
  session.send(JSON.stringify({ type: 'content_delta', text: prefix + 'b' }))
  await until(() => posts.length === 2)
  await finishReply()
  const sent = posts.slice(0, -1)
  expect(sent.map(post => post.text.length)).toEqual(outcome === 'rejected' ? [3500, 1, 1] : [3500, 1])
  expect(sent.slice(1).every(post => post.text === 'b')).toBe(true)
  expect(sent.every(post => post.thread_ts === '1.0')).toBe(true)
})

test('Slack continues at the first unattempted paragraph after an uncertain middle post', async () => {
  startReply()
  const first = 'a'.repeat(3500)
  const second = 'b'.repeat(3500)
  const last = 'c'.repeat(3500)
  replies.push(Response.json({ ok: true, ts: '3.0' }), Error('transport timeout'))
  session.send(JSON.stringify({ type: 'content_delta', text: first + second + '\n\n' + last }))
  await until(() => posts.length === 2)
  await finishReply()
  expect(posts.map(post => post.text.length)).toEqual([3500, 3500, 3500, 'next reply'.length])
  expect(posts[2]).toMatchObject({ text: last, thread_ts: '1.0' })
})

test('Slack keeps a confirmed edit and retries only the rejected continuation', async () => {
  startReply()
  const initial = 'a'.repeat(240)
  const added = 'b'.repeat(3000)
  const tail = 'c'.repeat(300)
  session.send(JSON.stringify({ type: 'content_delta', text: initial }))
  await until(() => posts.length === 1)
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
  try {
    replies.push(Response.json({ ok: false, error: 'ratelimited' }, { status: 429 }))
    session.send(JSON.stringify({ type: 'content_delta', text: added + '\n\n' + tail }))
    await until(() => posts.length === 2)
    await finishReply()
    expect(edits).toEqual([{ channel: 'dm', ts: '3.0', text: initial + added }])
    expect(posts.map(post => post.text.length)).toEqual([240, 300, 300, 'next reply'.length])
    expect(posts[2]).toMatchObject({ text: tail, thread_ts: '1.0' })
  } finally {
    clock.mockRestore()
  }
})
