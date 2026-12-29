import { expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import * as sockets from 'ws'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'
import * as migration from '../../common/migration-lifecycle.js'
import { SessionStore } from '../../common/session-store.js'

const webhook = 'https://webhook.fixture.invalid/send'
const dingTalk = {
  platform: 'dingtalk', chatId: 'dingtalk:dm:' + user, stopAlias: '停止',
  accountId: 'fixture',
  env: { DINGTALK_CLIENT_ID: 'fixture', DINGTALK_CLIENT_SECRET: 'fixture-secret' },
  fetch(url, init, notices) {
    if (url.pathname === '/v1.0/oauth2/accessToken') return Response.json({ accessToken: 'fixture', expireIn: 7200 })
    if (url.href === webhook) {
      notices.push(JSON.parse(String(init?.body)).markdown.text)
      return Response.json({ errcode: 0 })
    }
  },
  async start({ root, spies }) {
    let robot!: Parameters<DWClient['registerCallbackListener']>[1]
    spies.push(
      spyOn(DWClient.prototype, 'connect').mockResolvedValue(undefined),
      spyOn(DWClient.prototype, 'disconnect').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, topic, cb) {
        if (topic === TOPIC_ROBOT) robot = cb
        return this
      }),
    )
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    runtime.startDingTalkAdapter()
    return (text, id) => robot({
      headers: { messageId: String(id) },
      data: JSON.stringify({
        conversationType: '1', msgId: String(id), senderStaffId: user, sessionWebhook: webhook, text: { content: text },
      }),
    } as Parameters<typeof robot>[0])
  },
} satisfies Parameters<typeof testQueuedStops>[0]

testQueuedStops(dingTalk)

test.each(['during connect', 'before /clear'])(
  'DingTalk blocks delivery when the same session ID switches projects %s',
  async stage => {
    const root = await mkdtemp(join(tmpdir(), 'dingtalk-binding-'))
    const saved = new Map<string, string | undefined>()
    const originalFetch = globalThis.fetch
    const lifecycle = new migration.AdapterMigrationLifecycle()
    const spies: Array<{ mockRestore(): void }> = []
    const notices: string[] = []
    const frames: unknown[] = []
    try {
      const env = createSandboxedTestEnvironment(root, {
        ...dingTalk.env, CLAUDE_CONFIG_DIR: root, ECHOFLOW_LOCAL_ACCESS_TOKEN: '',
        ADAPTER_SERVER_URL: 'ws://fixture.invalid', ADAPTER_ALLOWED_PROJECT_ROOTS: root,
        ADAPTER_DEFAULT_PROJECT_DIR: root,
      })
      for (const key of Object.keys(env)) saved.set(key, process.env[key])
      Object.assign(process.env, env)
      await writeFile(join(root, 'adapters.json'), JSON.stringify({
        dingtalk: { allowedUsers: [user], defaultWorkDir: root },
      }))
      const other = await mkdtemp(join(root, 'project-'))
      const writer = new SessionStore(undefined, { platform: dingTalk.platform, accountId: dingTalk.accountId })
      const rebind = () => writer.set(dingTalk.chatId, 'created', other)

      globalThis.fetch = (async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.href === 'http://fixture.invalid/api/sessions/power-activity-lease') return new Response(null, { status: 404 })
        if (url.href === 'http://fixture.invalid/api/sessions' && init?.method === 'POST') {
          return Response.json({ sessionId: 'created' })
        }
        const response = dingTalk.fetch(url, init, notices)
        if (response) return response
        throw new Error('Unexpected fixture request: ' + url.pathname)
      }) as typeof fetch

      const ws = sockets as unknown as { default: (url: URL) => EventEmitter }
      const transport = spyOn(ws, 'default').mockImplementation(url => {
        // The original binding is on disk before the bridge constructs its socket.
        if (stage === 'during connect') rebind()
        const socket = new EventEmitter()
        return Object.assign(socket, {
          readyState: 1,
          send(raw: string) { frames.push({ path: url.pathname, message: JSON.parse(raw) }) },
          close(code: number) { socket.emit('close', code, 'fixture') },
        })
      })
      spies.push(
        Object.assign(transport, { OPEN: 1, CLOSED: 3 }),
        spyOn(migration, 'registerAdapterShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle)),
        spyOn(migration.adapterMigrationLifecycle, 'track').mockImplementation(lifecycle.track.bind(lifecycle)),
      )

      const deliver = await dingTalk.start({ root, spies, lifecycle, notices })
      await deliver('first prompt', 1)
      if (stage === 'before /clear') {
        expect(frames).toEqual([{ path: '/ws/created', message: { type: 'user_message', content: 'first prompt' } }])
        frames.length = 0
        rebind()
        await deliver('/clear', 2)
      }
      expect(transport).toHaveBeenCalledTimes(1)
      expect(frames).toEqual([])
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain('绑定已变更')
      expect(writer.get(dingTalk.chatId)).toMatchObject({ sessionId: 'created', workDir: other })
    } finally {
      try {
        await lifecycle.quiesce()
      } finally {
        for (const spy of spies.reverse()) spy.mockRestore()
        globalThis.fetch = originalFetch
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(root, { recursive: true, force: true })
      }
    }
  },
)
