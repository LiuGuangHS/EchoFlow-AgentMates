import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerWebSocket } from 'bun'
import { AdapterHttpClient } from '../../common/http-client.js'
import { SessionStore } from '../../common/session-store.js'
import { WsBridge } from '../../common/ws-bridge.js'
import { AttachmentStore } from '../../common/attachment/attachment-store.js'
import { TelegramMediaService } from '../media.js'
import { adapterMigrationLifecycle } from '../../common/migration-lifecycle.js'

// Exercise the registered runtime without binding this shared test process.
// Telegram API calls terminate in grammY's transformer; HTTP and WS use loopback only.
describe('Telegram entrypoint session routing', () => {
  const envKeys = ['HOME', 'CLAUDE_CONFIG_DIR', 'TELEGRAM_BOT_TOKEN', 'ADAPTER_SERVER_URL', 'ADAPTER_ALLOWED_PROJECT_ROOTS', 'ADAPTER_DEFAULT_PROJECT_DIR', 'CLAUDE_ADAPTER_DEFAULT_WORK_DIR', 'ECHOFLOW_LOCAL_ACCESS_TOKEN']
  const previousEnv = new Map<string, string | undefined>()
  let directory: string
  let project: string
  let worktree: string
  let entry: typeof import('../runtime.js')
  let server: ReturnType<typeof Bun.serve<{ sessionId: string }>>
  let store: SessionStore
  let nextId = 100
  const apiCalls: Array<{ method: string; payload: any; aborted?: boolean }> = []
  const requests: string[] = []
  const messages: Array<{ sessionId: string; message: any }> = []
  const sockets = new Map<string, Set<ServerWebSocket<{ sessionId: string }>>>()
  const sessionPaths = new Map<string, string>()
  const historyIds = ['history', 'running', 'old']
  const menuIds = new Map<number, number>()
  const approvalSnapshots = new Map<string, string[]>()
  const activeLeases = new Set<string>()
  const acceptedLeases: string[] = []
  const protectedDownloads: boolean[] = []
  let duringDownload: (() => void) | undefined

  async function eventually(assertion: () => void): Promise<void> {
    const deadline = Date.now() + 2500
    while (true) {
      try { assertion(); return } catch (error) {
        if (Date.now() >= deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  }

  function texts(chatId: number): string[] {
    return apiCalls.filter((call) => call.payload.chat_id === chatId && call.payload.text).map((call) => call.payload.text)
  }

  async function text(chatId: number, value: string, options: { userId?: number; messageId?: number; photo?: boolean } = {}): Promise<void> {
    const messageId = options.messageId ?? nextId++
    const message = {
      message_id: messageId,
      date: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: options.userId ?? 7, is_bot: false, first_name: 'Fixture' },
      ...(options.photo ? {
        photo: [{ file_id: 'fixture-photo', file_unique_id: 'unique', width: 1, height: 1 }],
        caption: value,
      } : {
        text: value,
        ...(value.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: value.split(' ')[0].length }] } : {}),
      }),
    }
    await entry.bot.handleUpdate({ update_id: messageId, message } as any)
  }

  function menuButton(chatId: number, prefix: string): string {
    const menu = apiCalls.findLast(call => call.payload.chat_id === chatId && call.payload.reply_markup?.inline_keyboard)
    const buttons: Array<{ callback_data: string }> = menu?.payload.reply_markup.inline_keyboard.flat() ?? []
    const button = buttons.find(item => item.callback_data.startsWith(prefix))
    if (!button) throw new Error('Missing Telegram button: ' + prefix)
    expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64)
    return button.callback_data
  }

  async function callback(chatId: number, data: string, id = `callback-${nextId++}`, messageId = menuIds.get(chatId) ?? 1): Promise<void> {
    await entry.bot.handleUpdate({
      update_id: nextId++,
      callback_query: {
        id, data, chat_instance: 'fixture',
        from: { id: 7, is_bot: false, first_name: 'Fixture' },
        message: { message_id: messageId, date: 1, chat: { id: chatId, type: 'private' }, text: 'fixture menu' },
      },
    } as any)
  }

  function broadcast(sessionId: string, message: unknown): void {
    for (const socket of sockets.get(sessionId) ?? []) socket.send(JSON.stringify(message))
  }

  async function startStream(chatId: number): Promise<string> {
    const sessionId = `reply-${chatId}`
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, 'Start reply')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId)).toBe(true))
    broadcast(sessionId, { type: 'status', state: 'thinking' })
    await eventually(() => expect(texts(chatId)).toContain('💭 思考中...'))
    return sessionId
  }

  function edits(chatId: number): string[] {
    return apiCalls.filter(call => call.method === 'editMessageText' && call.payload.chat_id === chatId)
      .map(call => call.payload.text)
  }

  beforeAll(async () => {
    for (const key of envKeys) previousEnv.set(key, process.env[key])
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'telegram-entry-')))
    process.env.HOME = directory
    process.env.CLAUDE_CONFIG_DIR = directory
    project = join(directory, 'repo')
    worktree = join(directory, 'repo-feature')
    mkdirSync(project)
    mkdirSync(worktree)
    for (const id of ['old', 'history', 'running', 'stream']) sessionPaths.set(id, id === 'history' ? worktree : project)
    server = Bun.serve<{ sessionId: string }>({
      hostname: '127.0.0.1', port: 0,
      async fetch(request, server) {
        const url = new URL(request.url)
        requests.push(`${request.method} ${url.pathname}`)
        if (url.pathname.startsWith('/ws/')) {
          if (server.upgrade(request, { data: { sessionId: url.pathname.split('/')[2] } })) return
          return new Response('upgrade failed', { status: 400 })
        }
        if (url.pathname === '/api/sessions/power-activity-lease') {
          const { leaseId, active } = await request.json() as { leaseId: string; active: boolean }
          if (active) activeLeases.add(leaseId)
          else activeLeases.delete(leaseId)
          return Response.json({ ok: true })
        }
        if (url.pathname === '/api/sessions/recent-projects') return Response.json({ projects: [{ projectName: 'repo', realPath: project, projectPath: '-fixture-repo', branch: 'main', sessionCount: 3 }] })
        if (url.pathname === '/api/sessions' && request.method === 'POST') {
          const body = await request.json() as { workDir: string }
          const sessionId = `created-${nextId++}`
          sessionPaths.set(sessionId, body.workDir)
          return Response.json({ sessionId })
        }
        if (url.pathname === '/api/sessions') return Response.json({
          sessions: historyIds.map((id, index) => ({ id, title: `${id} title`, createdAt: '2026-01-01', modifiedAt: `2026-06-${String(historyIds.length - index).padStart(2, '0')}`, workDir: sessionPaths.get(id), projectRoot: project, projectPath: '-fixture-repo', workDirExists: true, messageCount: 4 })), total: historyIds.length,
        })
        const sessionId = url.pathname.split('/')[3]
        if (sessionPaths.has(sessionId)) return Response.json({ workDir: sessionPaths.get(sessionId), repoName: 'repo', branch: 'main' })
        if (url.pathname === '/api/skills') return Response.json({ skills: [{ name: 'fixture', displayName: 'Fixture', description: 'Fixture skill', source: 'plugin', userInvocable: true }] })
        if (url.pathname === '/api/models/current') return Response.json({ model: { id: 'fixture-model' } })
        if (url.pathname === '/api/tasks') return Response.json({ tasks: [] })
        return new Response('Unexpected fixture endpoint', { status: 404 })
      },
      websocket: {
        open(socket) {
          const peers = sockets.get(socket.data.sessionId) ?? new Set()
          peers.add(socket)
          sockets.set(socket.data.sessionId, peers)
          socket.send(JSON.stringify({ type: 'connected', clearReceipts: true }))
          socket.send(JSON.stringify({ type: 'permission_requests_snapshot', turnActive: socket.data.sessionId === 'running', toolRequestIds: approvalSnapshots.get(socket.data.sessionId) ?? [], computerUseRequestIds: [] }))
        },
        message(socket, raw) {
          const message = JSON.parse(String(raw))
          messages.push({ sessionId: socket.data.sessionId, message })
          if (typeof message.powerActivityLeaseId === 'string' && activeLeases.delete(message.powerActivityLeaseId)) acceptedLeases.push(message.powerActivityLeaseId)
          if (message.content === '/clear') {
            if (socket.data.sessionId === 'clear-failure') {
              socket.send(JSON.stringify({ type: 'system_notification', subtype: 'session_cleared' }))
              socket.send(JSON.stringify({ type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'disk full', clearRequestId: message.clearRequestId }))
              return
            }
            socket.send(JSON.stringify({ type: 'system_notification', subtype: 'session_cleared', clearRequestId: message.clearRequestId }))
            socket.send(JSON.stringify({ type: 'message_complete' }))
          }
        },
        close(socket) { sockets.get(socket.data.sessionId)?.delete(socket) },
      },
    })
    process.env.TELEGRAM_BOT_TOKEN = '12345:fixture-token'
    process.env.ADAPTER_SERVER_URL = `ws://127.0.0.1:${server.port}`
    process.env.ADAPTER_ALLOWED_PROJECT_ROOTS = directory
    process.env.ADAPTER_DEFAULT_PROJECT_DIR = project
    process.env.CLAUDE_ADAPTER_DEFAULT_WORK_DIR = project
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local-token'
    writeFileSync(join(directory, 'adapters.json'), JSON.stringify({ telegram: { allowedUsers: [7], defaultWorkDir: project, allowedProjectRoots: [directory] } }))
    store = new SessionStore(join(directory, 'adapter-sessions.json'), { platform: 'telegram', accountId: '12345' })
    entry = await import('../runtime.js')
    entry.bot.botInfo = { id: 12345, is_bot: true, first_name: 'Fixture', username: 'fixture_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_manage_bots: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false }
    entry.bot.api.config.use(async (_previous, method, payload, signal) => {
      apiCalls.push({ method, payload, aborted: signal?.aborted })
      if (method === 'sendMessage' && 'chat_id' in payload && typeof payload.chat_id === 'number' && 'reply_markup' in payload) {
        menuIds.set(payload.chat_id, nextId)
      }
      if (method === 'getFile') {
        duringDownload?.()
        // All media is deferred until the authorized inbound lease is held.
        protectedDownloads.push(activeLeases.size > 0)
        throw new Error('Fixture download rejected before network')
      }
      return { ok: true, result: ['answerCallbackQuery', 'deleteMessage'].includes(method) ? true : { message_id: nextId++, date: 1, chat: { id: (payload as any).chat_id, type: 'private' }, text: (payload as any).text } } as any
    })
  })

  afterAll(async () => {
    entry?.stopTelegramAdapter()
    await server?.stop(true)
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  it('waits for a valid Telegram bot identity before assigning a chat', async () => {
    const authenticated = entry.bot.botInfo
    const before = requests.filter(request => request === 'POST /api/sessions').length
    try {
      entry.bot.botInfo = { ...authenticated, id: 0 }
      await text(896, 'wait for account')
      expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
      expect(texts(896).at(-1)).toContain('机器人账号')
    } finally {
      entry.bot.botInfo = authenticated
    }
  })

  it('uses the authenticated Telegram bot and pauses before forwarding a legacy chat', async () => {
    const file = join(directory, 'adapter-sessions.json')
    const legacy = new SessionStore(file)
    legacy.set('898', 'old', project)
    const other = new SessionStore(file, { platform: 'telegram', accountId: '6789' })
    other.set('898', 'running', project)
    const before = requests.filter(request => request === 'POST /api/sessions').length
    await text(898, 'hold this message')
    expect(texts(898).at(-1)).toContain('/sessions')
    expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
    expect(messages.some(item => item.message.content === 'hold this message')).toBe(false)
    await text(898, '/new')
    expect(store.get('898')?.sessionId).toStartWith('created-')
    expect(other.get('898')?.sessionId).toBe('running')
    expect(legacy.get('898')?.sessionId).toBe('old')
  })

  it.each(['open', 'download'])('holds a prompt when the binding changes during %s', async stage => {
    const chatId = stage === 'open' ? 893 : 894
    const rebind = () => store.set(String(chatId), 'history', worktree)
    const wait = WsBridge.prototype.waitForOpen
    const open = spyOn(WsBridge.prototype, 'waitForOpen').mockImplementationOnce(async function (this: WsBridge, id) {
      const opened = await wait.call(this, id)
      if (stage === 'open') rebind()
      return opened
    })
    const forward = spyOn(WsBridge.prototype, 'sendUserMessage')
    try {
      if (stage === 'download') {
        store.set(String(chatId), 'old', project)
        duringDownload = rebind
      }
      await text(chatId, 'hold', { photo: stage === 'download' })
      expect(store.get(String(chatId))?.sessionId).toBe('history')
      expect(forward).not.toHaveBeenCalled()
      expect(texts(chatId).at(-1)).toContain('绑定已变更')
    } finally {
      duringDownload = undefined
      forward.mockRestore()
      open.mockRestore()
    }
  })

  it.each(['hold', '/stop', '/clear'])('holds %s when access is revoked while restoring the session', async input => {
    const chatId = nextId++
    const file = join(directory, 'adapters.json')
    const original = readFileSync(file)
    store.set(String(chatId), 'old', project)
    await text(chatId, '/status')
    await eventually(() => expect(texts(chatId).at(-1)).toContain('old'))
    const reuse = spyOn(WsBridge.prototype, 'markActive').mockImplementationOnce(() => {
      queueMicrotask(() => writeFileSync(file, '{}'))
    })
    const forward = spyOn(WsBridge.prototype, 'sendUserMessage')
    const stop = spyOn(WsBridge.prototype, 'sendStopGeneration')
    try {
      await text(chatId, input)
      expect(readFileSync(file, 'utf8')).toBe('{}')
      expect(forward).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
    } finally {
      writeFileSync(file, original)
      stop.mockRestore()
      forward.mockRestore()
      reuse.mockRestore()
    }
  })

  it.each(['hold', '/stop', '/clear'])('keeps the original send target across an open-session handoff: %s', async input => {
    const chatId = nextId++
    store.set(String(chatId), 'old', project)
    await text(chatId, '/status')
    await eventually(() => expect(texts(chatId).at(-1)).toContain('old'))
    const reuse = spyOn(WsBridge.prototype, 'markActive').mockImplementationOnce(id => {
      queueMicrotask(() => store.set(id, 'history', worktree))
    })
    const forward = spyOn(WsBridge.prototype, 'sendUserMessage')
    const stop = spyOn(WsBridge.prototype, 'sendStopGeneration')
    try {
      await text(chatId, input)
      await eventually(() => expect(texts(chatId).at(-1)).toContain('绑定已变更'))
      expect(store.get(String(chatId))?.sessionId).toBe('history')
      expect(forward).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
    } finally {
      stop.mockRestore()
      reuse.mockRestore()
      forward.mockRestore()
    }
  })

  it('protects a selection published after reading the /new binding and before creation', async () => {
    const chatId = nextId++
    store.set(String(chatId), 'old', project)
    const before = requests.filter(request => request === 'POST /api/sessions').length
    const read = SessionStore.prototype.get
    const reading = spyOn(SessionStore.prototype, 'get').mockImplementationOnce(function (this: SessionStore, id) {
      const previous = read.call(this, id)
      store.set(id, 'history', worktree)
      return previous
    })
    try {
      await text(chatId, '/new')
      expect(store.get(String(chatId))?.sessionId).toBe('history')
      expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
      expect(texts(chatId).at(-1)).toContain('绑定已变更')
    } finally {
      reading.mockRestore()
    }
  })

  it.each(['lost receipt', 'timeout'])('keeps the Telegram binding after /new %s', async stage => {
    const chatId = nextId++
    store.set(String(chatId), 'old', project)
    const previous = store.get(String(chatId))
    expect(previous?.sessionId).toBe('old')
    const create = spyOn(AdapterHttpClient.prototype, 'createSession')
    if (stage === 'lost receipt') create.mockRejectedValueOnce(Error('response lost'))
    const wait = spyOn(WsBridge.prototype, 'waitForOpen').mockResolvedValueOnce(false)
    const remove = spyOn(SessionStore.prototype, 'delete')
    const before = messages.length
    try {
      await text(chatId, '/new repo')
      expect(create).toHaveBeenCalledTimes(1)
      expect(remove).not.toHaveBeenCalled()
      expect(store.get(String(chatId))).toEqual(previous)
      expect(texts(chatId).at(-1)).not.toContain('已新建会话')
      expect(messages).toHaveLength(before)
    } finally {
      remove.mockRestore()
      wait.mockRestore()
      create.mockRestore()
    }
  })

  it('preserves a concurrent selection during /new project lookup', async () => {
    const chatId = 895
    store.set(String(chatId), 'old', project)
    const before = requests.filter(request => request === 'POST /api/sessions').length
    const match = AdapterHttpClient.prototype.matchProjectWithScope
    const lookup = spyOn(AdapterHttpClient.prototype, 'matchProjectWithScope')
      .mockImplementationOnce(async function (this: AdapterHttpClient, query) {
        store.set(String(chatId), 'history', worktree)
        return match.call(this, query)
      })
    try {
      await text(chatId, '/new repo')
      expect(store.get(String(chatId))?.sessionId).toBe('history')
      expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
      expect(texts(chatId).at(-1)).toContain('绑定已变更')
    } finally {
      lookup.mockRestore()
    }
  })

  it('keeps the original connection and reports an unreadable map on /new', async () => {
    const chatId = 897
    store.set(String(chatId), 'old', project)
    await text(chatId, '/status')
    const file = join(directory, 'adapter-sessions.json')
    const original = readFileSync(file)
    const before = requests.filter(request => request === 'POST /api/sessions').length
    const reset = spyOn(WsBridge.prototype, 'resetSession')
    try {
      writeFileSync(file, '{"incomplete":')
      await text(chatId, '/new')
      expect(readFileSync(file, 'utf8')).toBe('{"incomplete":')
      expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
      expect(reset).not.toHaveBeenCalledWith(String(chatId))
      expect(texts(chatId).at(-1)).toContain('无法读取会话绑定')
    } finally {
      reset.mockRestore()
      writeFileSync(file, original)
    }
  })

  it('retains the original session and project through reconnect timeout and retries that conversation', async () => {
    const chatId = 709
    store.set(String(chatId), 'history', worktree)
    const originalBinding = store.get(String(chatId))
    const creationsBefore = requests.filter((request) => request === 'POST /api/sessions').length
    const failedOpen = spyOn(WsBridge.prototype, 'waitForOpen').mockImplementationOnce(async function (this: WsBridge, id) {
      this.resetSession(id)
      return false
    })
    try {
      await text(chatId, 'Continue after reconnect')
      expect(store.get(String(chatId))).toEqual(originalBinding)
      expect(requests.filter((request) => request === 'POST /api/sessions').length).toBe(creationsBefore)
      expect(messages.some((item) => item.message.content === 'Continue after reconnect')).toBe(false)
      expect(texts(chatId).at(-1)).toContain('已保留会话和工作目录')
      expect(texts(chatId).at(-1)).not.toContain('/new')

      await text(chatId, 'Retry the original conversation')
      await eventually(() => expect(messages.some((item) => item.sessionId === 'history' && item.message.content === 'Retry the original conversation')).toBe(true))
      expect(store.get(String(chatId))).toEqual(originalBinding)
      expect(requests.filter((request) => request === 'POST /api/sessions').length).toBe(creationsBefore)
      broadcast('history', { type: 'message_complete' })
    } finally {
      failedOpen.mockRestore()
    }
  })

  it('protects media before download and hands the lease to the accepted message', async () => {
    const before = acceptedLeases.length
    const downloadsBefore = protectedDownloads.length
    await text(712, 'protected download caption', { photo: true })
    await eventually(() => expect(acceptedLeases.length).toBe(before + 1))
    expect(protectedDownloads.slice(downloadsBefore)).toEqual([true])
    const requestsBefore = requests.length
    await text(712, 'outsider download', { photo: true, userId: 99 })
    expect(protectedDownloads).toHaveLength(downloadsBefore + 1)
    expect(requests).toHaveLength(requestsBefore)
  })

  it('reports Telegram /clear write failure once and keeps the prior approval', async () => {
    const chatId = nextId++
    const sessionId = 'clear-failure'
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, '/status')
    broadcast(sessionId, { type: 'permission_request', requestId: 'keep', toolName: 'Read', input: {} })
    await eventually(() => expect(texts(chatId).at(-1)).toContain('keep'))
    const before = texts(chatId).length
    await text(chatId, '/clear')
    expect(texts(chatId).slice(before)).toEqual([expect.stringContaining('清空失败')])
    await text(chatId, '/allow keep')
    const sent = () => messages.filter(item => item.sessionId === sessionId).map(item => item.message)
    await eventually(() => expect(sent().some(item => item.type === 'permission_response')).toBe(true))
    expect(sent().filter(item => item.content === '/clear')).toHaveLength(1)
  })

  it.each(['status', 'stop', 'clear'] as const)('preserves the session and project when /%s cannot reconnect, then retries the original session', async (command) => {
    const chatId = nextId++
    const sessionId = `retry-${command}`
    sessionPaths.set(sessionId, worktree)
    store.set(String(chatId), sessionId, worktree)
    const originalBinding = store.get(String(chatId))
    const creationsBefore = requests.filter((request) => request === 'POST /api/sessions').length
    const sendMessage = spyOn(WsBridge.prototype, 'sendUserMessage')
    const sendStop = spyOn(WsBridge.prototype, 'sendStopGeneration')
    const failedOpen = spyOn(WsBridge.prototype, 'waitForOpen').mockImplementationOnce(async function (this: WsBridge, id) {
      this.resetSession(id)
      return false
    })
    try {
      await text(chatId, `/${command}`)
      // /stop and /clear dispatch asynchronously, so wait for their failure reply.
      await eventually(() => expect(texts(chatId).at(-1)).toContain('已保留会话和工作目录'))
      expect(store.get(String(chatId))).toEqual(originalBinding)
      expect(requests.filter((request) => request === 'POST /api/sessions').length).toBe(creationsBefore)
      expect(sendMessage).not.toHaveBeenCalled()
      expect(sendStop).not.toHaveBeenCalled()
      expect(messages.filter((item) => item.sessionId === sessionId)).toEqual([])
      expect(texts(chatId).at(-1)).not.toContain('/new')

      await text(chatId, `/${command}`)
      await eventually(() => {
        if (command === 'status') {
          expect(texts(chatId).at(-1)).toContain(sessionId)
        } else if (command === 'stop') {
          expect(messages.some((item) => item.sessionId === sessionId && item.message.type === 'stop_generation')).toBe(true)
          expect(texts(chatId).at(-1)).toContain('已发送停止信号')
        } else {
          expect(messages.some((item) => item.sessionId === sessionId && item.message.content === '/clear')).toBe(true)
          expect(texts(chatId).some((value) => value.includes('已清空当前会话上下文'))).toBe(true)
        }
      })
      expect(store.get(String(chatId))).toEqual(originalBinding)
      expect(requests.filter((request) => request === 'POST /api/sessions').length).toBe(creationsBefore)
      expect(failedOpen).toHaveBeenCalledTimes(2)
    } finally {
      failedOpen.mockRestore()
      sendMessage.mockRestore()
      sendStop.mockRestore()
    }
  })

  it.each(['same ID', 'create', 'create failure', 'open'])('keeps Telegram /resume ahead of a stale rebuild at %s', async stage => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const history = historyIds[0]!
    const target = stage === 'same ID' ? sessionId : history
    historyIds[0] = target
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    const tracked = spyOn(adapterMigrationLifecycle, 'track')
    let hold: { mockRestore(): void }
    if (stage === 'same ID') {
      const send = entry.bot.api.sendMessage.bind(entry.bot.api)
      hold = spyOn(entry.bot.api, 'sendMessage').mockImplementationOnce(async (...args) => {
        const notice = await send(...args)
        await pause()
        return notice
      })
    } else if (stage === 'open') {
      hold = spyOn(WsBridge.prototype, 'waitForOpen').mockImplementationOnce(async () => {
        await pause()
        return false
      })
    } else {
      hold = spyOn(AdapterHttpClient.prototype, 'createSession').mockImplementationOnce(async () => {
        await pause()
        if (stage === 'create failure') throw Error('late create failure')
        return 'late-session'
      })
    }
    try {
      broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'Invalid signature in thinking block' })
      await entered.promise
      const handling = tracked.mock.calls.map(([operation]) => operation)
      await text(chatId, '/sessions repo')
      await text(chatId, '/resume 1')
      expect(texts(chatId).at(-1)).toContain('已恢复会话')
      const restored = store.get(String(chatId))
      expect(restored?.sessionId).toBe(target)
      const notices = texts(chatId)
      release.resolve()
      await Promise.all(handling)
      expect(store.get(String(chatId))).toEqual(restored)
      expect(texts(chatId)).toEqual(notices)
      const next = 'Continue restored chat ' + chatId
      await text(chatId, next)
      await eventually(() => expect(messages.filter(item => item.message.content === next)
        .map(item => item.sessionId)).toEqual([target]))
      expect(messages.filter(item => item.sessionId === sessionId && item.message.content === 'Start reply')).toHaveLength(1)
    } finally {
      release.resolve()
      await Promise.allSettled(tracked.mock.calls.map(([operation]) => operation))
      tracked.mockRestore()
      hold.mockRestore()
      historyIds[0] = history
    }
  })

  it('ignores an old socket error after another writer changes the project for the same ID', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    store.set(String(chatId), sessionId, worktree)
    const selected = store.get(String(chatId))
    const before = requests.filter(request => request === 'POST /api/sessions').length
    const tracked = spyOn(adapterMigrationLifecycle, 'track')
    try {
      broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'Invalid signature in thinking block' })
      await eventually(() => expect(tracked.mock.calls.length).toBeGreaterThan(0))
      await Promise.all(tracked.mock.calls.map(([operation]) => operation))
      expect(store.get(String(chatId))).toEqual(selected)
      expect(requests.filter(request => request === 'POST /api/sessions')).toHaveLength(before)
    } finally {
      tracked.mockRestore()
    }
  })

  it('gives Telegram /new priority while the requested project is being looked up', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const automatic = Promise.withResolvers<string>()
    const create = spyOn(AdapterHttpClient.prototype, 'createSession')
      .mockImplementationOnce(() => automatic.promise)
      .mockResolvedValueOnce('manual-selection')
    const match = AdapterHttpClient.prototype.matchProjectWithScope
    const lookup = spyOn(AdapterHttpClient.prototype, 'matchProjectWithScope')
      .mockImplementationOnce(async function (this: AdapterHttpClient, query) {
        automatic.resolve('auto-selection')
        await eventually(() => expect(texts(chatId).at(-1)).toContain('已重建会话'))
        return match.call(this, query)
      })
    try {
      broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'Invalid signature in thinking block' })
      await eventually(() => expect(create).toHaveBeenCalledTimes(1))
      await text(chatId, '/new repo')
      expect(store.get(String(chatId))?.sessionId).toBe('manual-selection')
      expect(texts(chatId).at(-1)).toContain('已新建会话')
    } finally {
      automatic.resolve('auto-selection')
      lookup.mockRestore()
      create.mockRestore()
    }
  })

  it('lets Telegram /new supersede a stale rebuild while both creations are waiting', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const stale = Promise.withResolvers<string>()
    const manual = Promise.withResolvers<string>()
    const create = spyOn(AdapterHttpClient.prototype, 'createSession')
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => manual.promise)
    const tracked = spyOn(adapterMigrationLifecycle, 'track')
    let starting: Promise<void> | undefined
    try {
      broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'Invalid signature in thinking block' })
      await eventually(() => expect(create).toHaveBeenCalledTimes(1))
      const handling = tracked.mock.calls.map(([operation]) => operation)
      starting = text(chatId, '/new')
      await eventually(() => expect(create).toHaveBeenCalledTimes(2))
      stale.resolve('stale')
      await Promise.all(handling)
      expect(store.get(String(chatId))).toBeNull()
      expect(sockets.get('stale')?.size ?? 0).toBe(0)
      expect(texts(chatId).at(-1)).toContain('正在自动重建')
      manual.resolve('manual')
      await starting
      expect(store.get(String(chatId))?.sessionId).toBe('manual')
      expect(sockets.get('manual')?.size).toBe(1)
      expect(texts(chatId).at(-1)).toContain('已新建会话')
    } finally {
      stale.resolve('stale')
      manual.resolve('manual')
      await Promise.allSettled([starting, ...tracked.mock.calls.map(([operation]) => operation)])
      tracked.mockRestore()
      create.mockRestore()
    }
  })

  it('rebuilds the failed Telegram session once while it still owns the conversation', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const before = messages.length
    broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'Invalid signature in thinking block' })
    await eventually(() => expect(texts(chatId).at(-1)).toContain('已重建会话'))
    const current = store.get(String(chatId))!
    expect(current.sessionId).toStartWith('created-')
    expect(current.workDir).toBe(project)
    await text(chatId, 'New input')
    await eventually(() => expect(messages.slice(before).map(item => [item.sessionId, item.message.content]))
      .toEqual([[current.sessionId, 'New input']]))
  })

  it('runs registered history commands after authorization and deduplication', async () => {
    const before = requests.length
    await text(701, '/sessions', { userId: 99 })
    expect(texts(701).at(-1)).toContain('未授权')
    expect(requests.length).toBe(before)
    store.set('702', 'old', project)
    await text(702, '/sessions', { messageId: 10001 })
    const afterFirst = requests.length
    await text(702, '/sessions', { messageId: 10001 })
    expect(requests.length).toBe(afterFirst)
    await text(702, '/resume 1')
    expect(store.get('702')?.sessionId).toBe('history')
    expect(store.get('702')?.workDir).toBe(worktree)
    await text(702, 'Continue this history')
    await eventually(() => expect(messages.some((item) => item.sessionId === 'history' && item.message.content === 'Continue this history')).toBe(true))
    await text(702, '/sessions')
    await text(702, '/resume 3')
    expect(store.get('702')?.sessionId).toBe('history')
    expect(texts(702).at(-1)).toContain('/stop')
    broadcast('history', { type: 'message_complete' })
  })

  it('reads active-turn snapshots when resuming history before any status event', async () => {
    store.set('703', 'old', project)
    await text(703, '/sessions')
    await text(703, '/resume 2')
    expect(store.get('703')?.sessionId).toBe('running')
    await text(703, '/sessions')
    await text(703, '1')
    expect(store.get('703')?.sessionId).toBe('running')
    expect(texts(703).at(-1)).toContain('/stop')
  })

  it('rejects old history buttons across messages and edits of the same message', async () => {
    const chatId = nextId++
    const saved = String(chatId)
    store.set(saved, 'old', project)
    const original = [...historyIds]
    const extras = Array.from({ length: 6 }, (_, index) => `extra-${index}`)
    const lastExtra = extras.at(-1)
    if (lastExtra === undefined) throw new Error('Missing extra session fixture')
    try {
      await text(chatId, '/resume')
      const oldMessage = menuIds.get(chatId)!
      const projectButton = menuButton(chatId, 'tgsel:resume_project:pick:0')
      await callback(chatId, projectButton)
      const oldPick = menuButton(chatId, 'tgsel:resume_session:pick:0')

      historyIds.splice(0, historyIds.length, 'running', 'history', 'old', ...extras)
      for (const id of extras) sessionPaths.set(id, project)
      await text(chatId, '/resume')
      expect(menuIds.get(chatId)).not.toBe(oldMessage)
      await callback(chatId, projectButton, 'expired-project', oldMessage)
      expect(apiCalls.at(-1)?.payload.text).toContain('选择已过期')
      await callback(chatId, menuButton(chatId, 'tgsel:resume_project:pick:0'))
      const current = menuButton(chatId, 'tgsel:resume_session:pick:0')
      await callback(chatId, 'tgsel:resume_session:pick:0')
      expect(apiCalls.at(-1)?.payload.text).toContain('选择已过期')
      await callback(chatId, oldPick, 'expired-history', oldMessage)
      expect(apiCalls.at(-1)?.payload.text).toContain('选择已过期')
      expect(store.get(saved)?.sessionId).toBe('old')

      const message = menuIds.get(chatId)
      await callback(chatId, menuButton(chatId, 'tgsel:resume_session:page:1'))
      expect(menuIds.get(chatId)).toBe(message)
      await callback(chatId, current)
      expect(apiCalls.at(-1)?.payload.text).toContain('选择已过期')
      expect(store.get(saved)?.sessionId).toBe('old')
      await callback(chatId, menuButton(chatId, 'tgsel:resume_session:pick:8'))
      expect(store.get(saved)?.sessionId).toBe(lastExtra)
      await text(chatId, 'Continue selected history')
      await eventually(() => expect(messages.filter(item => item.message.content === 'Continue selected history')
        .map(item => item.sessionId)).toEqual([lastExtra]))
    } finally {
      historyIds.splice(0, historyIds.length, ...original)
      for (const id of extras) sessionPaths.delete(id)
    }
  })

  it('serializes menu and text input and clears conflicting selection states', async () => {
    store.set('704', 'old', project)
    await Promise.all([text(704, '/sessions'), text(704, '/resume')])
    expect(texts(704).at(-1)).toContain('选择要恢复的项目')
    await text(704, '/resume 1')
    expect(texts(704).at(-1)).toContain('已过期')
    await callback(704, 'tgsel:resume_project:pick:0', 'dedup-callback')
    const afterFirst = requests.length
    await callback(704, 'tgsel:resume_project:pick:0', 'dedup-callback')
    expect(requests.length).toBe(afterFirst)
    await callback(704, menuButton(704, 'tgsel:resume_session:pick:0'))
    expect(store.get('704')?.sessionId).toBe('history')
    await text(704, '/sessions')
    await text(704, '/projects')
    await text(704, 'repo')
    expect(store.get('704')?.sessionId).toStartWith('created-')
    expect(store.get('704')?.workDir).toBe(project)
    await text(704, '/projects')
    await text(704, worktree)
    expect(store.get('704')?.workDir).toBe(worktree)
    await text(704, '/new')
    expect(store.get('704')?.workDir).toBe(project)
  })

  it('requires a plain text Telegram message to consume a pairing code', async () => {
    const file = join(directory, 'adapters.json')
    const original = readFileSync(file)
    const pairing = { code: 'ABC234', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }
    try {
      writeFileSync(file, JSON.stringify({ pairing }))
      await text(nextId++, pairing.code, { userId: 99, photo: true })
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ pairing })
      await text(nextId++, pairing.code, { userId: 99 })
      expect(JSON.parse(readFileSync(file, 'utf8')).telegram.pairedUsers[0].userId).toBe(99)
    } finally {
      writeFileSync(file, original)
    }
  })

  it.each(['delivered', 'rejected'])('keeps a /clear caption out of server command routing for a %s Telegram photo', async outcome => {
    const chatId = outcome === 'delivered' ? 8971 : 8972
    const sessionId = 'caption-' + chatId
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    const download = spyOn(TelegramMediaService.prototype, 'downloadFile')
    if (outcome === 'delivered') download.mockResolvedValue({
      kind: 'image', name: 'fixture.png', path: join(directory, 'fixture.png'), size: 1, mimeType: 'image/png', buffer: Buffer.from('x'),
    })
    else download.mockRejectedValue(new Error('offline fixture'))
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await text(chatId, '/clear', { photo: true })
      const input = () => messages.filter(item => item.sessionId === sessionId && item.message.type === 'user_message')
      await eventually(() => expect(input()).toHaveLength(1))
      const prompt = input()[0]!.message
      expect(prompt.content).toContain('/clear')
      expect(prompt.content.trim().startsWith('/')).toBe(false)
      expect(prompt.attachments?.length ?? 0).toBe(outcome === 'delivered' ? 1 : 0)
      expect(download).toHaveBeenCalledTimes(1)
      await text(chatId, '/clear')
      await eventually(() => expect(input()[1]?.message.content).toBe('/clear'))
    } finally {
      logError.mockRestore()
      download.mockRestore()
    }
  })

  it('keeps failed-download captions as conversation content and routes permission callbacks', async () => {
    store.set('705', 'old', project)
    await text(705, '/sessions')
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await text(705, '/resume 1', { photo: true })
      expect(logError).toHaveBeenCalled()
    } finally {
      logError.mockRestore()
    }
    expect(store.get('705')?.sessionId).toBe('old')
    await eventually(() => expect(messages.some((item) => item.sessionId === 'old' && item.message.content === '/resume 1')).toBe(true))
    broadcast('old', { type: 'permission_request', requestId: 'fixture-request', toolName: 'Bash', input: { command: 'echo fixture' } })
    await eventually(() => expect(texts(705).some((value) => value.includes('fixture-request'))).toBe(true))
    await callback(705, 'permit:fixture-request:yes')
    await eventually(() => expect(messages.some((item) => item.message.type === 'permission_response' && item.message.requestId === 'fixture-request')).toBe(true))
    broadcast('old', { type: 'message_complete' })
    await text(705, '/clear')
    await eventually(() => expect(messages.some((item) => item.message.content === '/clear')).toBe(true))
  })

  it('updates model and busy state through existing Skill and model menu wiring', async () => {
    store.set('706', 'old', project)
    await text(706, '/model fixture-model')
    await eventually(() => expect(texts(706).some((value) => value.includes('已切换模型'))).toBe(true))
    await text(706, '/skills')
    await eventually(() => expect(texts(706).some((value) => value.includes('当前项目可用 Skills'))).toBe(true))
    await callback(706, 'tgsel:skill:pick:0')
    await text(706, '/sessions')
    await text(706, '/resume 1')
    expect(store.get('706')?.sessionId).toBe('old')
    expect(texts(706).at(-1)).toContain('/stop')
  })

  it('accepts desktop permission resolution and restores history after completion', async () => {
    store.set('707', 'old', project)
    await text(707, 'Need approval')
    broadcast('old', { type: 'permission_request', requestId: 'desktop-request', toolName: 'Bash', input: { command: 'echo fixture' } })
    await eventually(() => expect(texts(707).some((value) => value.includes('desktop-request'))).toBe(true))
    broadcast('old', { type: 'permission_resolved', permissionType: 'tool', requestId: 'desktop-request' })
    broadcast('old', { type: 'message_complete' })
    await text(707, '/status')
    await eventually(() => expect(texts(707).some((value) => value.includes('old'))).toBe(true))
    await text(707, '/stop')
    await eventually(() => expect(messages.some((item) => item.sessionId === 'old' && item.message.type === 'stop_generation')).toBe(true))
    await text(707, '/sessions')
    await text(707, '/resume 1')
    expect(store.get('707')?.sessionId).toBe('history')
    expect(texts(707).at(-1)).toContain('已恢复会话')
  })

  it('delivers a resumed answer and accepts text approval through the same entrypoint', async () => {
    store.set('708', 'stream', project)
    await text(708, 'Show the result')
    await eventually(() => expect(messages.some((item) => item.sessionId === 'stream' && item.message.content === 'Show the result')).toBe(true))
    broadcast('stream', { type: 'status', state: 'thinking', verb: 'Thinking' })
    broadcast('stream', { type: 'thinking', text: 'Checking the previous context' })
    broadcast('stream', { type: 'content_start', blockType: 'text' })
    broadcast('stream', { type: 'content_delta', text: 'Result from the restored session.' })
    broadcast('stream', { type: 'content_start', blockType: 'tool_use' })
    broadcast('stream', { type: 'tool_use_complete' })
    broadcast('stream', { type: 'tool_result' })
    broadcast('stream', { type: 'system_notification', subtype: 'init', data: { model: 'fixture-model' } })
    broadcast('stream', { type: 'permission_request', requestId: 'text-request', toolName: 'Bash', input: { command: 'echo fixture' } })
    await eventually(() => expect(texts(708).some((value) => value.includes('text-request'))).toBe(true))
    await text(708, '/allow text-request')
    await eventually(() => expect(messages.some((item) => item.sessionId === 'stream' && item.message.type === 'permission_response' && item.message.requestId === 'text-request')).toBe(true))
    broadcast('stream', { type: 'message_complete' })
    broadcast('stream', { type: 'error', code: 'FIXTURE_TURN_FAILED', message: 'Fixture turn failed' })
    await eventually(() => expect(texts(708).some((value) => value.includes('Fixture turn failed'))).toBe(true))
    expect(texts(708).some((value) => value.includes('Result from the restored session.'))).toBe(true)
    expect(texts(708).some((value) => value.includes('Checking the previous context'))).toBe(true)
  })

  it('discards failed text before the error notice and a trailing completion, but not on an approval error', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    broadcast(sessionId, { type: 'content_delta', text: 'discard this' })
    broadcast(sessionId, { type: 'error', code: 'CLI_ERROR', message: 'generation failed' })
    broadcast(sessionId, { type: 'message_complete' })
    await eventually(() => expect(texts(chatId)).toContain('❌ generation failed'))

    await text(chatId, 'Try again')
    broadcast(sessionId, { type: 'content_delta', text: 'next ' })
    broadcast(sessionId, { type: 'error', code: 'REJECTED', requestId: 'tool', permissionType: 'tool', message: 'approval rejected' })
    broadcast(sessionId, { type: 'content_delta', text: 'answer' })
    broadcast(sessionId, { type: 'message_complete' })
    await eventually(() => expect(edits(chatId)).toContain('next answer'))
    expect(edits(chatId)).toEqual(['next answer'])
    const deletes = apiCalls.filter(call => call.method === 'deleteMessage' && call.payload.chat_id === chatId)
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.aborted).toBe(false)
    expect(store.get(String(chatId))?.sessionId).toBe(sessionId)
  })

  it('keeps the original binding until the final Telegram edit has finished', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const pending = Promise.withResolvers<true>()
    const edit = spyOn(entry.bot.api, 'editMessageText').mockImplementationOnce(() => pending.promise)
    try {
      broadcast(sessionId, { type: 'content_delta', text: 'final answer' })
      broadcast(sessionId, { type: 'message_complete' })
      await eventually(() => expect(edit).toHaveBeenCalledTimes(1))
      const call = edit.mock.calls[0]!
      expect(call[2]).toBe('final answer')
      await text(chatId, '/sessions')
      await text(chatId, '/resume 1')
      expect(store.get(String(chatId))?.sessionId).toBe(sessionId)
      expect(texts(chatId).at(-1)).toContain('/stop')
      expect(call[4]?.aborted).toBe(false)
      pending.resolve(true)
      await new Promise<void>(resolve => setImmediate(() => resolve()))
      await text(chatId, '/resume 1')
      expect(store.get(String(chatId))?.sessionId).toBe('history')
      expect(edit).toHaveBeenCalledTimes(1)
      expect(texts(chatId)).not.toContain('final answer')
    } finally {
      pending.resolve(true)
      edit.mockRestore()
    }
  })

  it('starts a new reply when both the final edit and its fallback were rejected', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const edit = spyOn(entry.bot.api, 'editMessageText').mockRejectedValueOnce(new Error('edit rejected'))
    const send = spyOn(entry.bot.api, 'sendMessage').mockRejectedValueOnce(new Error('fallback rejected'))
    try {
      broadcast(sessionId, { type: 'content_delta', text: 'undelivered' })
      broadcast(sessionId, { type: 'message_complete' })
      await eventually(() => expect(send).toHaveBeenCalledTimes(1))
    } finally {
      edit.mockRestore()
      send.mockRestore()
    }
    broadcast(sessionId, { type: 'content_delta', text: 'second reply' })
    broadcast(sessionId, { type: 'message_complete' })
    await eventually(() => expect(texts(chatId)).toEqual(['💭 思考中...', '▍', 'second reply']))
  })

  it('does not reuse a disconnected stream when reconnecting the same session', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    broadcast(sessionId, { type: 'content_delta', text: 'incomplete' })
    for (const socket of sockets.get(sessionId) ?? []) socket.close(1000, 'fixture reconnect')
    await eventually(() => expect(sockets.get(sessionId)?.size).toBe(0))
    await text(chatId, 'Continue')
    await eventually(() => expect(sockets.get(sessionId)?.size).toBe(1))
    broadcast(sessionId, { type: 'content_delta', text: 'after reconnect' })
    broadcast(sessionId, { type: 'message_complete' })
    await eventually(() => expect(edits(chatId)).toHaveLength(1))
    expect(edits(chatId)).toEqual(['after reconnect'])
  })

  it('only discards the current stream after /stop is sent and ignores trailing output until idle', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    broadcast(sessionId, { type: 'content_delta', text: 'preserved' })
    const stop = spyOn(WsBridge.prototype, 'sendStopGeneration').mockReturnValueOnce(false)
    try {
      await text(chatId, '/stop')
      expect(texts(chatId).at(-1)).toContain('停止信号发送失败')
      broadcast(sessionId, { type: 'message_complete' })
      await eventually(() => expect(edits(chatId)).toContain('preserved'))
    } finally {
      stop.mockRestore()
    }

    await text(chatId, 'Another reply')
    broadcast(sessionId, { type: 'content_delta', text: 'cancel this' })
    await eventually(() => expect(texts(chatId)).toContain('▍'))
    await text(chatId, '/stop')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId && item.message.type === 'stop_generation')).toBe(true))
    broadcast(sessionId, { type: 'content_delta', text: 'late' })
    broadcast(sessionId, { type: 'status', state: 'idle' })
    broadcast(sessionId, { type: 'content_start', blockType: 'text' })
    broadcast(sessionId, { type: 'content_delta', text: 'fresh' })
    broadcast(sessionId, { type: 'message_complete' })
    await eventually(() => expect(edits(chatId).length).toBeGreaterThan(1))
    expect(edits(chatId)).toEqual(['preserved', 'fresh'])
    expect(texts(chatId).filter(value => value === '▍')).toHaveLength(2)
  })

  it('cancels a pending thinking edit on /new without affecting the replacement conversation', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const pending = Promise.withResolvers<true>()
    const edit = spyOn(entry.bot.api, 'editMessageText').mockImplementationOnce(() => pending.promise)
    try {
      broadcast(sessionId, { type: 'thinking', text: 'old preview' })
      await eventually(() => expect(edit).toHaveBeenCalledTimes(1))
      const signal = edit.mock.calls[0]![4]
      expect(signal?.aborted).toBe(false)
      let cancellations = 0
      signal?.addEventListener('abort', () => { cancellations++ })
      await text(chatId, '/new')
      const nextSession = store.get(String(chatId))!.sessionId
      expect(nextSession).not.toBe(sessionId)
      broadcast(nextSession, { type: 'status', state: 'thinking' })
      broadcast(nextSession, { type: 'thinking', text: 'new preview' })
      await eventually(() => expect(edits(chatId)).toContain('💭 new preview...'))
      pending.resolve(true)
      broadcast(nextSession, { type: 'content_delta', text: 'new result' })
      broadcast(nextSession, { type: 'message_complete' })
      await eventually(() => expect(edits(chatId)).toContain('new result'))
      expect(signal?.aborted).toBe(true)
      expect(cancellations).toBe(1)
      expect(edits(chatId)).toEqual(['💭 new preview...', 'new result'])
    } finally {
      pending.resolve(true)
      edit.mockRestore()
    }
  })

  it.each(['1', '/allow same', '/always@fixture_bot same'])('keeps queued approval %s bound to the original instance', async input => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const request = { type: 'permission_request', requestId: 'same', requestInstanceId: 'a', toolName: 'Read', input: {} }
    broadcast(sessionId, request)
    await eventually(() => expect(texts(chatId).at(-1)).toContain('[same]'))

    const gate = Promise.withResolvers<boolean>()
    const acquire = spyOn(AdapterHttpClient.prototype, 'acquirePowerActivityLease').mockImplementationOnce(() => gate.promise)
    const queued = text(chatId, input)
    try {
      await eventually(() => expect(acquire).toHaveBeenCalled())
      broadcast(sessionId, { ...request, requestInstanceId: 'b', toolName: 'Bash' })
      await eventually(() => expect(texts(chatId).at(-1)).toContain('Bash'))
    } finally {
      gate.resolve(false)
      acquire.mockRestore()
      await queued
    }
    expect(texts(chatId).at(-1)).toContain('未找到待确认的权限请求')
    await text(chatId, '3')
    await eventually(() => expect(messages.filter(item => item.sessionId === sessionId && item.message.type === 'permission_response')
      .map(item => item.message)).toEqual([
      { type: 'permission_response', requestId: 'same', requestInstanceId: 'b', allowed: false },
    ]))
  })

  it('holds both Telegram approval entrypoints after the session binding is replaced', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    broadcast(sessionId, {
      type: 'permission_request', requestId: 'bound', requestInstanceId: 'first', toolName: 'Read', input: {},
    })
    await eventually(() => expect(texts(chatId).at(-1)).toContain('[bound]'))
    const old = menuButton(chatId, 'permit:bound:yes')
    const send = spyOn(WsBridge.prototype, 'sendPermissionResponse')
    try {
      store.set(String(chatId), sessionId, worktree)
      await callback(chatId, old, 'rebound')
      await text(chatId, '/deny bound')
      expect(send).not.toHaveBeenCalled()
      expect(apiCalls.find(call => call.payload.callback_query_id === 'rebound')?.payload.text).toContain('已失效')
    } finally {
      send.mockRestore()
    }
  })

  it('rejects old Telegram buttons when a new approval reuses the request ID', async () => {
    const chatId = nextId++
    const sessionId = await startStream(chatId)
    const requestId = '同'.repeat(16) + 'id'
    const request = { type: 'permission_request', requestId, toolName: 'Read', input: {}, requestInstanceId: 'a' }
    broadcast(sessionId, request)
    await eventually(() => expect(texts(chatId).at(-1)).toContain(`[${requestId}]`))
    const previous = menuButton(chatId, `permit:${requestId}:always`)
    expect(Buffer.byteLength(previous)).toBe(64)
    const oldMessage = menuIds.get(chatId)!

    broadcast(sessionId, { type: 'permission_resolved', permissionType: 'tool', requestId, requestInstanceId: 'a' })
    broadcast(sessionId, { ...request, requestInstanceId: 'b', toolName: 'Bash' })
    await eventually(() => expect(texts(chatId).at(-1)).toContain('Bash'))
    expect(menuButton(chatId, `permit:${requestId}:always`)).toBe(previous)
    await callback(chatId, previous, 'stale-approval', oldMessage)
    expect(apiCalls.find(call => call.payload.callback_query_id === 'stale-approval')?.payload.text).toContain('已失效')

    await callback(chatId, menuButton(chatId, `permit:${requestId}:no`))
    await eventually(() => expect(messages.filter(item => item.sessionId === sessionId && item.message.type === 'permission_response')
      .map(item => item.message)).toEqual([
      { type: 'permission_response', requestId, requestInstanceId: 'b', allowed: false },
    ]))
  })

  it('offers text decisions for scoped runtime approvals that exceed Telegram callback limits', async () => {
    const chatId = nextId++
    const sessionId = `runtime-${chatId}`
    const requestId = `runtime:${crypto.randomUUID()}:${crypto.randomUUID()}`
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, 'Need runtime confirmation')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId)).toBe(true))
    broadcast(sessionId, { type: 'permission_request', requestId, toolName: 'RuntimeTool', input: {} })
    await eventually(() => expect(texts(chatId).some(value => value.includes(requestId))).toBe(true))
    const notice = apiCalls.find(call => call.payload.chat_id === chatId && call.payload.text?.includes(requestId))!
    expect(notice.payload.reply_markup).toBeUndefined()
    expect(notice.payload.text).not.toContain('/always')
    await text(chatId, '/allow ' + requestId)
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId &&
      item.message.type === 'permission_response' && item.message.requestId === requestId && item.message.allowed)).toBe(true))
  })

  it.each(['text', 'callback'] as const)('waits for owner convergence after %s submission and blocks mixed duplicate decisions', async (first) => {
    const chatId = nextId++
    const sessionId = `approval-${chatId}`
    const requestId = `request-${chatId}`
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, 'Need confirmation')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId)).toBe(true))
    const request = { type: 'permission_request', requestId, toolName: 'Bash', input: {} }
    broadcast(sessionId, request)
    await eventually(() => expect(texts(chatId).some(value => value.includes(requestId))).toBe(true))
    const submitText = () => text(chatId, `/allow ${requestId}`)
    const submitCallback = () => callback(chatId, `permit:${requestId}:no`)
    const responses = () => messages.filter(item => item.sessionId === sessionId && item.message.type === 'permission_response')
    await (first === 'text' ? submitText() : submitCallback())
    await eventually(() => expect(responses()).toHaveLength(1))
    expect(texts(chatId).at(-1)).toContain('等待服务端确认')
    expect(texts(chatId).at(-1)).not.toMatch(/已允许|已拒绝/)
    await submitText()
    await submitCallback()
    await text(chatId, '/status')
    await eventually(() => expect(texts(chatId).at(-1)).toContain('审批: 1 个待确认'))
    expect(responses()).toHaveLength(1)

    const sync = spyOn(WsBridge.prototype, 'requestSyncState')
    try {
      broadcast(sessionId, { type: 'error', code: 'APPROVAL_UNCERTAIN', message: 'Invalid signature thinking: owner uncertain', requestId, permissionType: 'tool', approvalOutcome: 'uncertain' })
      await eventually(() => expect(sync).toHaveBeenCalledWith(String(chatId)))
      expect(store.get(String(chatId))?.sessionId).toBe(sessionId)
      broadcast(sessionId, { type: 'permission_resolved', requestId, permissionType: 'computer_use' })
      broadcast(sessionId, { type: 'permission_requests_snapshot', turnActive: true })
      broadcast(sessionId, { type: 'permission_requests_snapshot', toolRequestIds: [null], turnActive: false })
      broadcast(sessionId, request)
      await submitCallback()
      expect(responses()).toHaveLength(1)
      broadcast(sessionId, { type: 'error', code: 'REJECTED', message: 'other request', requestId: 'other', permissionType: 'tool', approvalOutcome: 'rejected' })
      broadcast(sessionId, { type: 'error', code: 'REJECTED', message: 'other type', requestId, permissionType: 'computer_use', approvalOutcome: 'rejected' })
      await submitText()
      expect(responses()).toHaveLength(1)
      broadcast(sessionId, { type: 'error', code: 'REJECTED', message: 'retry permitted', requestId, permissionType: 'tool', approvalOutcome: 'rejected' })
      await eventually(() => expect(texts(chatId).at(-1)).toContain('retry permitted'))
      await submitCallback()
      await eventually(() => expect(responses()).toHaveLength(2))
      const settled = first === 'text'
        ? { type: 'permission_resolved', requestId, permissionType: 'tool', allowed: true }
        : { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false }
      broadcast(sessionId, settled)
      await eventually(() => expect(texts(chatId).at(-1)).toContain('不再等待'))
      const count = texts(chatId).filter(value => value.includes('不再等待')).length
      broadcast(sessionId, settled)
      await callback(chatId, `permit:${requestId}:yes`)
      expect(texts(chatId).filter(value => value.includes('不再等待'))).toHaveLength(count)
      expect(responses()).toHaveLength(2)
    } finally { sync.mockRestore() }
  })

  it.each(['text', 'callback'] as const)('retains the lock after a throwing %s transport, but retries a definite send false', async (source) => {
    const chatId = nextId++
    const sessionId = `throw-${chatId}`
    const requestId = `throw-request-${chatId}`
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, 'Need confirmation')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId)).toBe(true))
    broadcast(sessionId, { type: 'permission_request', requestId, toolName: 'Bash', input: {} })
    await eventually(() => expect(texts(chatId).some(value => value.includes(requestId))).toBe(true))
    const submit = () => source === 'text' ? text(chatId, `/deny ${requestId}`) : callback(chatId, `permit:${requestId}:no`)
    const originalSend = WsBridge.prototype.sendPermissionResponse
    const send = spyOn(WsBridge.prototype, 'sendPermissionResponse').mockImplementationOnce(() => false)
    try {
      await submit()
      expect(send).toHaveBeenCalledTimes(1)
      send.mockImplementationOnce(function (this: WsBridge, ...args) {
        originalSend.apply(this, args)
        throw new Error('Fixture transport accepted before throwing')
      })
      await submit()
      expect(texts(chatId).at(-1)).toContain('不确定')
      await eventually(() => expect(messages.some(item => item.sessionId === sessionId && item.message.type === 'sync_state')).toBe(true))
      await text(chatId, `/allow ${requestId}`)
      await callback(chatId, `permit:${requestId}:always`)
      expect(send).toHaveBeenCalledTimes(2)
      expect(store.get(String(chatId))?.sessionId).toBe(sessionId)
      await text(chatId, '/clear')
      await eventually(() => expect(texts(chatId).at(-1)).toContain('已清空当前会话上下文'))
      broadcast(sessionId, { type: 'permission_request', requestId, toolName: 'Bash', input: {} })
      await eventually(() => expect(texts(chatId).at(-1)).toContain(requestId))
      await submit()
      expect(send).toHaveBeenCalledTimes(3)
    } finally { send.mockRestore() }
  })

  it('keeps a submitted decision locked across reconnect to its original owner and replay', async () => {
    const chatId = nextId++
    const sessionId = `reconnect-${chatId}`
    const requestId = `reconnect-request-${chatId}`
    sessionPaths.set(sessionId, project)
    store.set(String(chatId), sessionId, project)
    await text(chatId, 'Need confirmation')
    await eventually(() => expect(messages.some(item => item.sessionId === sessionId)).toBe(true))
    const request = { type: 'permission_request', requestId, toolName: 'Bash', input: {} }
    broadcast(sessionId, request)
    await eventually(() => expect(texts(chatId).some(value => value.includes(requestId))).toBe(true))
    const send = spyOn(WsBridge.prototype, 'sendPermissionResponse')
    try {
      await text(chatId, `/allow ${requestId}`)
      expect(send).toHaveBeenCalledTimes(1)
      approvalSnapshots.set(sessionId, [requestId])
      for (const socket of sockets.get(sessionId) ?? []) socket.close(1000, 'fixture reconnect')
      await eventually(() => expect(sockets.get(sessionId)?.size).toBe(0))
      await text(chatId, '/status')
      await eventually(() => expect(sockets.get(sessionId)?.size).toBe(1))
      await eventually(() => expect(texts(chatId).at(-1)).toContain('审批: 1 个待确认'))
      broadcast(sessionId, request)
      await callback(chatId, `permit:${requestId}:no`)
      await text(chatId, `/allow ${requestId}`)
      expect(send).toHaveBeenCalledTimes(1)
      expect(store.get(String(chatId))?.sessionId).toBe(sessionId)
      broadcast(sessionId, { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
      await eventually(() => expect(texts(chatId).at(-1)).toContain('不再等待'))
      expect(texts(chatId).filter(value => value.includes('不再等待'))).toHaveLength(1)
    } finally { send.mockRestore() }
  })

  it('starts the registered bot and publishes its menu without external access', async () => {
    const gc = spyOn(AttachmentStore.prototype, 'gc').mockResolvedValue({ removed: 0, bytes: 0 })
    const start = spyOn(entry.bot, 'start').mockImplementation(async (options) => { await options?.onStart?.(entry.bot.botInfo) })
    const previousListeners = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, process.listeners(signal)]))
    try {
      entry.startTelegramAdapter()
      await eventually(() => expect(apiCalls.some((call) => call.method === 'setMyCommands')).toBe(true))
      expect(gc).toHaveBeenCalledTimes(1)
      expect(start).toHaveBeenCalledTimes(1)
      const commands = apiCalls.find((call) => call.method === 'setMyCommands')!.payload.commands
      expect(commands.some((command: { command: string }) => command.command === 'sessions')).toBe(true)
    } finally {
      for (const [signal, listeners] of previousListeners) {
        for (const listener of process.listeners(signal)) {
          if (!listeners.includes(listener)) process.removeListener(signal, listener)
        }
      }
      start.mockRestore()
      gc.mockRestore()
    }
  })

  it('blocks real update ingress during migration and its registered shutdown waits for polling to stop', async () => {
    let cleanup!: () => Promise<void> | void
    let release!: () => void
    const pendingStop = new Promise<void>(resolve => { release = resolve })
    const register = spyOn(adapterMigrationLifecycle, 'registerShutdown').mockImplementation(callback => { cleanup = callback })
    const start = spyOn(entry.bot, 'start').mockResolvedValue()
    const running = spyOn(entry.bot, 'isRunning').mockReturnValue(true)
    const stop = spyOn(entry.bot, 'stop').mockImplementation(async () => { await pendingStop })
    const gc = spyOn(AttachmentStore.prototype, 'gc').mockResolvedValue({ removed: 0, bytes: 0 })
    const destroy = spyOn(WsBridge.prototype, 'destroy')
    const previousListeners = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, process.listeners(signal)]))
    try {
      entry.startTelegramAdapter()
      expect(register).toHaveBeenCalledTimes(1)
      Object.defineProperty(adapterMigrationLifecycle, 'isQuiescing', { configurable: true, get: () => true })
      const previousRequests = requests.length
      const previousMessages = messages.length
      await text(710, 'Should remain unadmitted')
      expect(requests).toHaveLength(previousRequests)
      expect(messages).toHaveLength(previousMessages)
      let completed = false
      const stopping = Promise.resolve(cleanup()).then(() => { completed = true })
      await Promise.resolve()
      expect(stop).toHaveBeenCalledTimes(1)
      expect(completed).toBe(false)
      expect(destroy).not.toHaveBeenCalled()
      release()
      await stopping
      expect(destroy).toHaveBeenCalledTimes(1)
    } finally {
      release()
      Reflect.deleteProperty(adapterMigrationLifecycle, 'isQuiescing')
      for (const [signal, listeners] of previousListeners) {
        for (const listener of process.listeners(signal)) {
          if (!listeners.includes(listener)) process.removeListener(signal, listener)
        }
      }
      for (const spy of [destroy, gc, stop, running, start, register]) spy.mockRestore()
    }
  })
})
