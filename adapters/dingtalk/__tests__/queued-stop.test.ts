import { expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream'
import * as sockets from 'ws'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { testQueuedPermission, testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'
import { AdapterHttpClient } from '../../common/http-client.js'
import * as migration from '../../common/migration-lifecycle.js'
import { SessionStore } from '../../common/session-store.js'

type StreamListener = Parameters<DWClient['registerCallbackListener']>[1]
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
  async start({ root, spies }, listeners: Record<string, StreamListener> = {}) {
    spies.push(
      spyOn(DWClient.prototype, 'connect').mockResolvedValue(undefined),
      spyOn(DWClient.prototype, 'disconnect').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, topic, cb) {
        listeners[topic] = cb
        return this
      }),
    )
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    runtime.startDingTalkAdapter()
    return (text, id) => listeners[TOPIC_ROBOT]!({
      headers: { messageId: String(id) },
      data: JSON.stringify({
        conversationType: '1', msgId: String(id), senderStaffId: user, sessionWebhook: webhook, text: { content: text },
      }),
    } as Parameters<StreamListener>[0])
  },
} satisfies Parameters<typeof testQueuedStops>[0]

testQueuedStops(dingTalk)

const request = { type: 'permission_request', toolName: 'Bash', input: { command: 'ls' } }

testQueuedPermission(dingTalk, 'ignores a premature /always and its redelivery, then denies the new request once', async ({
  queueReplies, send, frames, notices,
}) => {
  await queueReplies([['/always req-late', 2]], [
    { ...request, requestId: 'req-late', requestInstanceId: 'late' },
  ])

  expect(frames).toEqual([])
  expect(notices.at(-1)).toBe('未找到待确认的权限请求：req-late')
  await send('/always req-late', 2)
  expect(frames).toEqual([])
  await send('拒绝', 3)
  await send('1', 4)
  expect(notices.at(-1)).toContain('请勿重复提交')
  expect(frames).toEqual([
    { type: 'permission_response', requestId: 'req-late', requestInstanceId: 'late', allowed: false },
  ])
})

const cardListeners: Record<string, StreamListener> = {}
const cards: Array<{ outTrackId: string; alwaysValue: string; denyValue: string }> = []
const cardAdapter = {
  ...dingTalk,
  env: { ...dingTalk.env, DINGTALK_PERMISSION_CARD_TEMPLATE_ID: 'fixture.schema' },
  start(fixture) {
    cards.length = 0
    return dingTalk.start(fixture, cardListeners)
  },
  fetch(url, init, notices) {
    if (url.pathname === '/v1.0/card/instances' && init?.method === 'POST') {
      const { outTrackId, cardData } = JSON.parse(String(init.body))
      const { alwaysValue, denyValue } = cardData.cardParamMap
      cards.push({ outTrackId, alwaysValue, denyValue })
      return Response.json({})
    }
    if (url.pathname === '/v1.0/card/instances/deliver') return Response.json({})
    return dingTalk.fetch(url, init, notices)
  },
} satisfies Parameters<typeof testQueuedPermission>[0]

const press = (id: number, outTrackId: string, value: string, userId = user) => cardListeners[TOPIC_CARD]!({
  headers: { messageId: String(id) },
  data: JSON.stringify({
    type: 'actionCallback', userId, outTrackId,
    content: JSON.stringify({ cardPrivateData: { params: { value } } }),
  }),
} as Parameters<StreamListener>[0])

testQueuedPermission({
  ...cardAdapter,
  fetch(url, init, notices) {
    if (url.pathname === '/api/sessions' && init?.method === 'POST') {
      return Response.json({ message: 'creation rejected' }, { status: 503 })
    }
    return cardAdapter.fetch(url, init, notices)
  },
}, 'keeps the original approval card actionable once after a failed /new', async ({ receive, send, frames, notices }) => {
  await receive({ ...request, requestId: 'req', requestInstanceId: 'original' })
  const card = cards[0]!
  await send('/new', 2)
  expect(notices.at(-1)).toContain('creation rejected')
  await press(3, card.outTrackId, card.denyValue)
  expect(frames).toEqual([
    { type: 'permission_response', requestId: 'req', requestInstanceId: 'original', allowed: false },
  ])
  await send('1', 4)
  expect(notices.at(-1)).toContain('请勿重复提交')
  expect(frames).toHaveLength(1)
})

testQueuedPermission({
  ...cardAdapter,
  start(fixture) {
    fixture.spies.push(spyOn(AdapterHttpClient.prototype, 'acquirePowerActivityLease').mockResolvedValue(false))
    return cardAdapter.start(fixture)
  },
}, 'keeps the original approval card actionable once when a legacy host cannot confirm /clear', async ({ receive, send, frames, notices }) => {
  await receive({ ...request, requestId: 'req', requestInstanceId: 'original' })
  const card = cards[0]!
  await send('/clear', 2)
  const notice = notices.at(-1)
  await press(3, card.outTrackId, card.denyValue)
  await press(4, card.outTrackId, card.denyValue)
  expect({ notice, frames }).toEqual({
    notice: expect.stringContaining('无法确认清空结果'),
    frames: [
      { type: 'user_message', content: '/clear' },
      { type: 'permission_response', requestId: 'req', requestInstanceId: 'original', allowed: false },
    ],
  })
  expect(notice).not.toContain('已清空')
  expect(notices.at(-1)).toContain('请勿重复提交')
})

testQueuedPermission(cardAdapter, 'rejects queued replies and expired card actions after a snapshot leaves only the new request', async ({
  receive, queueReplies, send, frames, notices,
}) => {
  await receive({ ...request, requestId: 'req-old', requestInstanceId: 'expired' })
  await queueReplies([['1', 2], ['/always req-new', 3]], [
    { ...request, requestId: 'req-new', requestInstanceId: 'current' },
    { type: 'permission_requests_snapshot', toolRequestIds: ['req-new'], turnActive: true },
  ])

  expect(frames).toEqual([])
  expect(notices.slice(-2)).toEqual(['未找到待确认的权限请求：req-old', '未找到待确认的权限请求：req-new'])
  expect(cards.map(card => [card.outTrackId, JSON.parse(card.alwaysValue).requestId])).toEqual([
    ['permission_expired', 'req-old'], ['permission_current', 'req-new'],
  ])
  const [old, current] = cards
  await press(4, old.outTrackId, old.alwaysValue)
  await press(5, old.outTrackId, current.alwaysValue)
  await press(6, current.outTrackId, current.alwaysValue, 'other-user')
  expect(frames).toEqual([])
  await press(7, current.outTrackId, current.denyValue)
  expect(notices.at(-1)).toContain('权限响应已发送')
  await send('1', 8)
  expect(notices.at(-1)).toContain('请勿重复提交')
  expect(frames).toEqual([
    { type: 'permission_response', requestId: 'req-new', requestInstanceId: 'current', allowed: false },
  ])
})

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
