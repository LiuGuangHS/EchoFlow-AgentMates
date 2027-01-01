import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'bun:test'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../../scripts/pr/test-environment'

function runChat(scenario: string, platform = 'ios', env?: NodeJS.ProcessEnv) {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require(${JSON.stringify(import.meta.resolve('react'))})
    const drafts = new Map(), sends = [], copied = [], opened = []
    const host = { id: 'fixture', name: 'Fixture', auth: 'lan' }
    const app = { ready: true, registry: { selectedId: host.id, hosts: [host] } }
    let client = null, items = [], channel, createTransport, phoneStarts = 0
    const route = { id: 'computer-lifecycle', host: 'fixture' }
    const listeners = new Map(), resumes = []
    const wifi = { type: 'WIFI', isConnected: true }
    const cellular = { type: 'CELLULAR', isConnected: true }
    let currentNetwork = wifi, emitNetwork
    let effects = [], mountedEffects = [], connections = 0, initialConnection = 'ready'
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    let cursor = 0, slots = [], running = false, accepted = false
    const native = { send(message) { sends.push(message); return accepted }, scrollToOffset() {} }
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React,
      useState(initial) {
        const id = cursor++
        if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial === 'connecting' ? initialConnection : initial
        const value = slots[id]
        return [!createTransport && value && Array.isArray(value.items) ? { ...value, items, turnActive: running } : value, next => { slots[id] = typeof next === 'function' ? next(slots[id]) : next }]
      },
      useRef(initial) { const id = cursor++; if (!(id in slots)) slots[id] = { current: initial === null ? native : initial }; return slots[id] },
      useMemo(fn, deps) {
        const index = cursor++
        if (!slots[index] || !deps.every((dep, position) => Object.is(dep, slots[index].deps[position]))) {
          slots[index] = { deps, value: fn() }
        }
        return slots[index].value
      },
      useCallback: fn => fn, useEffect: (run, deps) => effects.push({ run, deps }), useEffectEvent: fn => fn,
      useLayoutEffect: (run, deps) => effects.push({ run, deps }),
    }))
    mock.module('react-native', () => ({ Linking: { async openURL(url) { opened.push(url) } },
      Image: 'Image', TextInput: 'TextInput', View: 'View', FlatList: 'FlatList', Pressable: 'Pressable', ScrollView: 'ScrollView', Platform: { OS: ${JSON.stringify(platform)} }, AppState: {
      currentState: 'active',
      addEventListener(name, handler) { listeners.set(name, handler); return { remove() { listeners.delete(name) } } },
    } }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 44, bottom: 34 }) }))
    let focuses = []
    mock.module('expo-router', () => ({ router: {}, useFocusEffect: fn => focuses.push(fn), useLocalSearchParams: () => route }))
    mock.module('expo-clipboard', () => ({ async setStringAsync(text) { copied.push(text); return true } }))
    mock.module('expo-crypto', () => ({ getRandomValues: array => array }))
    mock.module('expo/fetch', () => ({ fetch: () => assert.fail('unexpected network request') }))
    mock.module('expo-network', () => ({
      getNetworkStateAsync: async () => currentNetwork,
      addNetworkStateListener(listener) {
        emitNetwork = state => { currentNetwork = state; listener(state) }
        return { remove() { emitNetwork = undefined } }
      },
    }))
    mock.module(${JSON.stringify(import.meta.resolve('../../state/AppContext'))}, () => ({ useApp: () => ({ ...app, drafts, startPhone() { phoneStarts++ } }), useConnection: () => ({ client, host, credential: 'fixture' }) }))
    const { SessionTransport: RealTransport, equivalentChatItem } = require(${JSON.stringify(import.meta.resolve('../../core/sessionTransport'))})
    const { ApprovalHandoff } = require(${JSON.stringify(import.meta.resolve('../../core/approvalHandoff'))})
    mock.module(${JSON.stringify(import.meta.resolve('../../core/sessionTransport'))}, () => ({
      equivalentChatItem,
      SessionTransport: class {
        constructor(options) {
          if (createTransport) return channel = createTransport(options)
          this.options = options
          this.state = chat.createChatState(options.sessionId)
          this.approvals = new ApprovalHandoff(options.client.host.id, options.sessionId)
          channel = this
        }
        receive(frame) {
          const event = chat.parseServerEvent(frame)
          if (event && this.approvals.observe(event)) this.options.onState(this.state = chat.chatReducer(this.state, event))
        }
        matchesInputSource(source, resumed) {
          // The lightweight transport has no versioned stream. Reconnects need the real transport below.
          return !resumed && source.id === this.state.runtime?.providerId && !this.state.antigravity
        }
        start() { connections++; this.options.onConnection(initialConnection) }
        reconnect() { this.options.onConnection('reconnecting') }
        pause() { this.pauses = (this.pauses ?? 0) + 1 }
        resume(time) { resumes.push(time) }
        send(message) {
          if (accepted) this.approvals.submitted(message)
          return native.send(message)
        }
        dispose() { this.approvals.dispose() }
      },
    }))
    let dashboardReads = 0, backs = 0
    const refresh = () => { dashboardReads++ }
    mock.module(${JSON.stringify(import.meta.resolve('../../state/DashboardContext'))}, () => ({ useDashboard: () => ({ snapshot: null, refresh, holdActivityScope: () => () => {} }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../../core/useComputerUse'))}, () => ({ useComputerUse: () => ({ enabled: true }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../../core/sessionActivity'))}, () => ({ teamMembersAllStopped: () => false, useSessionActivity: () => ({ runningCount: 0 }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../kit'))}, () => ({
      ...Object.fromEntries(['ActionMenu', 'Button', 'Callout', 'Card', 'CodeBlock', 'DiffView', 'FloatingButton', 'InlineError', 'Input', 'Mono', 'NavBar', 'ScreenView', 'Spinner', 'Toast', 'Sheet', 'TextButton', 'Icon'].map(name => [name, name])),
      goBack() { backs++ }, useColors: () => ({}),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('../Text'))}, () => ({ Text: 'Text' }))
    mock.module(${JSON.stringify(import.meta.resolve('../theme'))}, () => ({ errorText: String }))
    const views = [
      [${JSON.stringify(import.meta.resolve('../KeyboardViewport'))}, ['KeyboardViewport']],
      [${JSON.stringify(import.meta.resolve('../Approval'))}, ['Approval']],
      [${JSON.stringify(import.meta.resolve('../team/TeamPlanCard'))}, ['TeamPlanCard']],
      [${JSON.stringify(import.meta.resolve('../team/TeamPlanSheet'))}, ['TeamPlanSheet']],
      [${JSON.stringify(import.meta.resolve('../ChatComposer'))}, ['ChatComposer']],
      [${JSON.stringify(import.meta.resolve('../Message'))}, ['Message']],
      [${JSON.stringify(import.meta.resolve('../compose/RunSheet'))}, ['RunSheet', 'AntigravitySheet']],
      [${JSON.stringify(import.meta.resolve('../activity/ActivityCapsule'))}, ['ActivityCapsule']],
      [${JSON.stringify(import.meta.resolve('../activity/ActivitySheet'))}, ['ActivitySheet']],
      [${JSON.stringify(import.meta.resolve('./StatusCaption'))}, ['StatusCaption']],
      [${JSON.stringify(import.meta.resolve('../SessionChangesCard'))}, ['SessionChangesCard']],
      [${JSON.stringify(import.meta.resolve('./StepGroup'))}, ['StepGroup', 'TurnFold']],
      [${JSON.stringify(import.meta.resolve('./QueuedMessages'))}, ['QueuedMessages']],
      [${JSON.stringify(import.meta.resolve('./OlderHistoryStatus'))}, ['OlderHistoryStatus']],
      [${JSON.stringify(import.meta.resolve('./MessageMenu'))}, ['MessageMenu']],
      [${JSON.stringify(import.meta.resolve('./sheets'))}, ['ConfirmSheet', 'EditResendSheet', 'RenameSheet', 'SelectTextSheet']],
    ]
    for (const [path, names] of views) mock.module(path, () => Object.fromEntries(names.map(name => [name, name])))
    mock.module(${JSON.stringify(import.meta.resolve('../activity/useNow'))}, () => ({ useNow: () => 1 }))
    const team = { plan: null, pending: null, error: '' }
    mock.module(${JSON.stringify(import.meta.resolve('../team/useTeamPlan'))}, () => ({ useTeamPlan: () => team }))
    mock.module(${JSON.stringify(import.meta.resolve('./ContextSheet'))}, () => ({ ContextMenuHeader: 'ContextMenuHeader', ContextSheet: 'ContextSheet', useContextInspection: () => ({}) }))
    const { default: Chat } = require(${JSON.stringify(import.meta.resolve('../../app/chat/[id]'))})
    const chat = require(${JSON.stringify(import.meta.resolve('../../core/chat'))})
    const { putPendingTask, peekPendingTask } = require(${JSON.stringify(import.meta.resolve('../../core/pendingTask'))})
    const { buildComposerMessage } = require(${JSON.stringify(import.meta.resolve('../../core/chatComposer'))})
    const { ApiError } = require(${JSON.stringify(import.meta.resolve('../../core/client'))})
    const { computerUseReference } = require(${JSON.stringify(import.meta.resolve('../../core/computerUse'))})
    function find(node, type) {
      if (!node || typeof node !== 'object') return
      if (node.type === type) return node
      for (const child of [node.props?.children].flat(Infinity)) { const match = find(child, type); if (match) return match }
    }
    function render() { cursor = 0; effects = []; focuses = []; const page = Chat(); return page.type(page.props) }
    function view(name) { return find(render(), name).props }
    function composer() { return view('ChatComposer') }
    async function flushEffects(renderPage = render) {
      renderPage()
      mountedEffects = effects.map(({ run, deps }, index) => {
        const previous = mountedEffects[index]
        if (deps && previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return previous
        previous?.cleanup?.()
        return { deps, cleanup: run() }
      })
      await Bun.sleep(0)
    }
    function leaveChat() {
      for (const release of focuses.map(focus => focus())) release?.()
      for (const effect of mountedEffects) effect.cleanup?.()
      mountedEffects = []
      slots = []
    }
    async function enterChat() {
      await flushEffects()
      await flushEffects()
    }
    ${scenario}
    for (const effect of mountedEffects) effect.cleanup?.()
  `
  try {
    execFileSync(process.execPath, ['--no-env-file', '-e', script], {
      env,
      cwd: new URL('../../../', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(String((error as { stderr?: Buffer }).stderr || error))
  }
}

// Count decisions on both sides of the resumable stream and at the fake SDK.
const approvalLoopback = `
    globalThis.fetch = () => assert.fail('unexpected HTTP request')
    await import('../preload.ts')
    const { spyOn } = require('bun:test')
    const { AppState } = require('react-native')
    const { conversationService } = await import('../src/server/services/conversationService')
    const { sessionService } = await import('../src/server/services/sessionService')
    const { handleWebSocket, __resetWebSocketHandlerStateForTests } = await import('../src/server/ws/handler')
    const { createResumableSocketHandler, parseResumeRequest } = await import('../src/server/ws/resumableStreams')
    const { redirectSystemPath } = require('./src/app/+native-intent')
    const { queueNotificationApproval } = require('./src/core/approvalHandoff')
    const title = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    host.url = 'http://127.0.0.1:3456'
    initialConnection = 'connecting'
    const events = new Map()
    AppState.addEventListener = (name, fn) => {
      const handlers = events.get(name) ?? new Set()
      events.set(name, handlers)
      handlers.add(fn)
      return { remove: () => handlers.delete(fn) }
    }
    const emit = (name, value) => {
      if (name === 'change') AppState.currentState = value
      for (const fn of events.get(name) ?? []) fn(value)
    }
    const requestId = 'read'
    const card = () => find(render(), 'Approval')?.props
    let cleanups = []
    const focus = () => { cleanups = focuses.map(fn => fn()) }
    const blur = () => { for (const cleanup of cleanups.splice(0)) cleanup?.() }
    function unmount() {
      blur()
      for (const effect of mountedEffects) effect.cleanup?.()
      mountedEffects = []
      slots = []
      assert.ok([...events.values()].every(handlers => !handlers.size))
    }
    async function mount() {
      await flushEffects(() => { render(); focus() })
    }
    const tap = (action, scheme = 'codemobile', initial = true) => {
      const path = scheme + ':///chat/' + route.id + '?host=' + host.id + '&requestId=' + requestId + '&notificationAction=' + action
      const link = new URL(redirectSystemPath({ path, initial }), 'https://fixture.invalid')
      assert.equal(link.pathname, '/chat/' + route.id)
      for (const key of Object.keys(route)) if (key !== 'id') delete route[key]
      Object.assign(route, Object.fromEntries(link.searchParams))
      assert.equal(route.host, host.id)
      assert.equal(route.requestId, requestId)
    }
    async function exercise(scenario) {
      const sessionId = route.id = crypto.randomUUID()
      app.registry.selectedId = host.id
      const wire = [], serverCalls = [], attempts = [], received = []
      const instances = []
      const replace = () => {
        pending.clear()
        conversationService.sessions.set(sessionId, {
          pendingPermissionRequests: pending, sdkMessages: [], sdkSocket, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
        })
        conversationService.handleSdkPayload(sessionId, JSON.stringify({
          type: 'control_request', request_id: requestId,
          request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool', input: { file_path: 'fixture' } },
        }))
        return pending.get(requestId).requestInstanceId
      }
      const pending = new Map([[requestId, { toolName: 'Read', input: { file_path: 'fixture' }, autoAnswerCancelled: true }]])
      const sdkSocket = {
        send(raw) {
          const { request_id, response } = JSON.parse(raw).response
          attempts.push(response.behavior)
          assert.equal(request_id, requestId)
          if (attempts.length === 1 && scenario === 'rejected') return 0
          if (scenario === 'before') throw Error('write failed')
          received.push(response.behavior)
          if (scenario === 'after') throw Error('receipt lost')
          return 1
        },
      }
      const record = (raw, list) => {
        const frame = JSON.parse(raw)
        if (frame.type === 'permission_response') {
          list.push(frame.allowed ? 'allow' : 'deny')
          assert.equal(frame.requestId, requestId)
        }
      }
      const server = createResumableSocketHandler({
        ...handleWebSocket,
        message(peer, raw) {
          record(raw, serverCalls)
          if (JSON.parse(raw).type === 'permission_response') {
            instances.push(JSON.parse(raw).requestInstanceId)
            if (scenario === 'instance in flight') replace()
          }
          return handleWebSocket.message(peer, raw)
        },
      })
      function socketFactory({ url }) {
        const address = new URL(url)
        const socket = {
          readyState: 0,
          send(raw) { record(raw, wire); server.message(peer, raw) },
          close() {
            if (socket.readyState === 3) return
            socket.readyState = 3
            peer.data.terminal = true
            server.close(peer, 1000, 'fixture')
            socket.onclose?.({ code: 1000 })
          },
        }
        const peer = {
          data: {
            sessionId: decodeURIComponent(address.pathname.split('/').at(-1)),
            connectedAt: Date.now(), channel: 'client', clientKind: 'full', sdkToken: null,
            serverPort: 0, serverHost: '127.0.0.1', resume: parseResumeRequest(address.searchParams),
          },
          send(data) {
            queueMicrotask(() => { if (socket.readyState === 1) socket.onmessage?.({ data }) })
            return 1
          },
          close: socket.close,
        }
        queueMicrotask(() => {
          if (socket.readyState !== 0) return
          socket.readyState = 1
          server.open(peer)
          socket.onopen()
        })
        return socket
      }
      const history = Promise.withResolvers()
      let stream = 0
      client = { host, get: async () => ({ id: route.id, checkpoints: [] }), history: () => history.promise, verify: async () => ({ ok: true }) }
      createTransport = options => new RealTransport({
        ...options, socketFactory, newStreamId: () => String(++stream).padStart(22, 'Q'),
      })
      conversationService.sessions.set(sessionId, {
        pendingPermissionRequests: pending, sdkSocket, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
      })
      function verify(sent, accepted = sent) {
        assert.deepEqual([wire, serverCalls, attempts, received], [sent, sent, sent, accepted], scenario)
      }
      try {
        const action = ['deny', 'background', 'switch', 'return'].includes(scenario) ? 'deny' : 'allow'
        tap(action, scenario === 'deny' ? 'agentmates-standalone' : 'codemobile', scenario !== 'deny')
        let instance
        if (scenario.startsWith('instance ')) {
          instance = scenario === 'instance old frame' ? 'new-host' : replace()
          if (scenario !== 'instance old tap') {
            route.notificationTap = queueNotificationApproval({
              hostId: host.id, sessionId, requestId, action, requestInstanceId: instance,
            })
          }
          if (scenario === 'instance before sync') replace()
        }
        if (scenario === 'old') {
          delete route.notificationTap
          route.notificationAction = action
        }
        if (scenario === 'other request') route.requestId = 'other'
        if (scenario === 'shared request') {
          team.plan = { state: 'running', incarnationId: 'live' }
          team.control = { members: ['one', 'two'].map(sessionId => ({
            sessionId, name: 'sam', state: 'waiting_approval', requestIds: [requestId],
          })) }
        }
        const connection = client
        if (scenario === 'credentials') client = null
        if (scenario === 'cold') emit('change', 'inactive')
        if (scenario === 'first focus') await flushEffects()
        else await mount()
        if (client) assert.notEqual(channel.connection, 'ready')
        if (scenario === 'blur' || scenario === 'return') blur()
        if (scenario === 'return') focus()
        if (scenario === 'drawer') emit('blur')
        if (scenario === 'superseded') {
          const original = { ...route }
          tap('deny', 'codemobile', false)
          Object.assign(route, original)
        }
        if (scenario === 'other request') { route.requestId = requestId; await flushEffects() }
        if (scenario === 'background' || scenario === 'credentials') {
          emit('change', 'background')
          emit('change', 'active')
          client = connection
          await flushEffects()
        }
        if (scenario === 'client') { client = { ...client }; await flushEffects() }
        if (scenario === 'network') emitNetwork(cellular)
        if (scenario === 'reconnect') channel.resume(undefined, true)
        if (scenario === 'switch') {
          app.registry.selectedId = 'other'
          await flushEffects()
          app.registry.selectedId = host.id
          await flushEffects()
        }
        if (scenario === 'remount') { unmount(); await mount() }
        // React can tear down effects while retaining refs. Only the synchronous
        // Strict Mode setup/cleanup cycle is still the original mount.
        if (scenario === 'hidden' || scenario === 'strict') {
          for (const effect of mountedEffects) effect.cleanup?.()
          mountedEffects = []
          blur()
          if (scenario === 'hidden') await Bun.sleep(0)
          await mount()
        }
        history.resolve({ messages: [] })
        await Bun.sleep(0)
        await enterChat()
        assert.equal(channel.connection, 'ready')
        if (scenario === 'cold' || scenario === 'first focus') {
          verify([])
          if (scenario === 'cold') emit('change', 'active')
          else focus()
          await enterChat()
        }
        if (scenario === 'instance in flight') {
          assert.deepEqual([wire, serverCalls, attempts, received], [['allow'], ['allow'], [], []])
          assert.deepEqual(instances, [instance])
          assert.notEqual(card().request.requestInstanceId, instance)
          assert.equal(card().ready, true)
        } else if (scenario === 'instance current') {
          verify(['allow'])
          assert.deepEqual(instances, [instance])
        } else if (['allow', 'deny', 'cold', 'first focus', 'strict'].includes(scenario)) {
          verify([action])
          assert.equal(card(), undefined)
        } else if (scenario === 'shared request') {
          verify([])
          assert.equal(card().ready, false)
        } else if (['rejected', 'before', 'after'].includes(scenario)) {
          const accepted = scenario === 'after' ? ['allow'] : []
          verify(['allow'], accepted)
          unmount()
          await mount()
          await enterChat()
          assert.equal(channel.connection, 'ready')
          verify(['allow'], accepted)
          // The native activity can supply the same initial URL to a new navigation tree.
          unmount()
          redirectSystemPath({
            path: 'codemobile:///chat/other?host=fixture&requestId=different&notificationAction=deny',
            initial: false,
          })
          tap('allow')
          await mount()
          await enterChat()
          assert.equal(channel.connection, 'ready')
          verify(['allow'], accepted)
          const retry = scenario === 'rejected'
          assert.equal(card().ready, retry)
          assert.equal(card().send({ type: 'permission_response', requestId, allowed: false }), retry)
          await enterChat()
          if (retry) verify(['allow', 'deny'], ['deny'])
          else verify(['allow'], accepted)
        } else {
          verify([])
          assert.equal(card().ready, true)
          if (scenario === 'return') {
            tap('deny', 'codemobile', false)
            await enterChat()
            verify(['deny'])
          }
        }
      } finally {
        pending.clear()
        channel?.send({ type: 'sync_state' })
        await Bun.sleep(0)
        unmount()
        __resetWebSocketHandlerStateForTests()
        conversationService.sessions.delete(sessionId)
        assert.equal(server.streamCount, 0)
      }
    }
    try {
      for (const scenario of scenarios) await exercise(scenario)
    } finally {
      title.mockRestore()
    }
`

for (const [name, scenarios] of [
  ['foreground and cold taps', ['allow', 'deny', 'cold', 'first focus', 'strict']],
  ['SDK instance replacement', ['instance current', 'instance old tap', 'instance old frame', 'instance before sync', 'instance in flight']],
  ['focus, background and restored routes', ['blur', 'return', 'drawer', 'background', 'credentials', 'remount', 'old', 'hidden']],
  ['replacement taps and changed parameters', ['superseded', 'other request']],
  ['ambiguous member ownership', ['shared request']],
  ['host, connection and network changes', ['switch', 'client', 'network', 'reconnect']],
  ['explicit rejection and manual retry', ['rejected']],
  ['unknown SDK receipts', ['before', 'after']],
] as const) {
  test('notification approval across ' + name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'mobile-notification-'))
    try {
      const env = createSandboxedTestEnvironment(sandbox)
      runChat('const scenarios = ' + JSON.stringify(scenarios) + '\n' + approvalLoopback, 'android', { ...env, NODE_ENV: 'test' })
    } finally {
      removeTestSandbox(sandbox, 'notification approval')
    }
  }, 20000)
}

const networkClock = `
  const { FakeTimers } = require(${JSON.stringify(import.meta.resolve('../../core/p2p/fakeRtc'))})
  const clock = new FakeTimers()
  globalThis.setTimeout = clock.set
  globalThis.clearTimeout = clock.clear
  function network() {
    emitNetwork(currentNetwork === wifi ? cellular : wifi)
    clock.advance(1000)
  }
`

const firstTask = `
  client = { host, async get() { return { id: route.id } } }
  const attachment = { type: 'file', id: 'old', name: 'old.txt', data: 'YQ==', bytes: 1 }
  const reference = { kind: 'session', hostId: host.id, id: 'other', name: 'other', displayName: 'Other', description: '', modelText: '' }
  const task = {
    content: buildComposerMessage('old-draft', [attachment], true).content,
    displayText: 'old-draft', attachments: [attachment], references: [reference],
  }
  const desired = { providerId: 'p', modelId: 'chosen' }
  const key = host.id + ':' + route.id
`

test('a failed first send restores only the corrected draft and sends it once on explicit confirmation', () => {
  runChat(firstTask + `
    putPendingTask(host.id, route.id, task)
    await enterChat()
    assert.equal(sends.length, 1)
    assert.equal(sends[0].content, task.content)
    const replacement = { ...attachment, id: 'new', name: 'new.txt', data: 'Yg==' }
    const box = composer()
    box.onDraft('corrected-draft')
    box.onAttachments([replacement])
    box.onReferences([{ ...reference, id: 'new-source' }])
    box.onTeam(false)
    await flushEffects()
    leaveChat()
    accepted = true
    await enterChat()
    assert.equal(sends.length, 1, 'reopening must not retry the old task')
    const restored = composer()
    assert.equal(restored.draft, 'corrected-draft')
    assert.deepEqual(restored.attachments, [replacement])
    assert.equal(restored.references[0].id, 'new-source')
    assert.equal(restored.team, false)
    assert.equal(restored.onSend(), true)
    assert.equal(restored.onSend(), false)
    assert.deepEqual(sends[1], buildComposerMessage('corrected-draft', [replacement], false, [{ sessionId: 'new-source' }]))
    leaveChat()
    await enterChat()
    assert.equal(sends.length, 2)
    assert.equal(composer().draft, '')
    assert.deepEqual(composer().attachments, [])
    assert.deepEqual(composer().references, [])
    assert.equal(composer().team, false)
    assert.equal(drafts.has(key), false)
  `)
})

test('clearing every part of a failed first draft immediately before leaving stays cleared across devices', () => {
  runChat(firstTask + `
    putPendingTask(host.id, route.id, task)
    putPendingTask('second', route.id, { content: 'another computer', attachments: [] })
    await enterChat()
    const box = composer()
    box.onDraft('')
    box.onReferences([])
    box.onAttachments([])
    box.onTeam(false)
    leaveChat()
    host.id = route.host = 'second'
    accepted = true
    await enterChat()
    assert.deepEqual(sends[1], { type: 'user_message', content: 'another computer' })
    leaveChat()
    host.id = route.host = 'fixture'
    await enterChat()
    assert.equal(sends.length, 2)
    assert.equal(composer().draft, '')
    assert.deepEqual(composer().attachments, [])
    assert.deepEqual(composer().references, [])
    assert.equal(composer().team, false)
    assert.equal(drafts.has(key), false)
  `)
})

test.each(['draft', 'attachments', 'references', 'team'])('editing first task %s cancels automatic delivery before a late summary', field => {
  runChat(firstTask + `
    const summary = Promise.withResolvers()
    client.get = () => summary.promise
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    const box = composer()
    const field = ${JSON.stringify(field)}
    if (field === 'draft') box.onDraft('new')
    if (field === 'attachments') box.onAttachments([])
    if (field === 'references') box.onReferences([])
    if (field === 'team') box.onTeam(false)
    summary.resolve({ id: route.id })
    await enterChat()
    assert.deepEqual(sends, [])
    leaveChat()
    await enterChat()
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, field === 'draft' ? 'new' : 'old-draft')
    assert.deepEqual(composer().attachments, field === 'attachments' ? [] : [attachment])
    assert.deepEqual(composer().references, field === 'references' ? [] : [reference])
    assert.equal(composer().team, field !== 'team')
  `)
})

test.each(['model', 'mode'])('changing the %s before the summary arrives only sends the user selection', field => {
  runChat(firstTask + `
    const summary = Promise.withResolvers()
    client.get = () => summary.promise
    putPendingTask(host.id, route.id, { ...task, runtime: desired })
    accepted = true
    await flushEffects()
    composer().onOpenRun()
    const sheet = view('RunSheet')
    const model = ${JSON.stringify(field)} === 'model'
    const chosen = { ...desired, modelId: 'replacement' }
    if (model) sheet.onRuntime(chosen)
    else sheet.onMode('plan')
    summary.resolve({ id: route.id })
    await enterChat()
    assert.deepEqual(sends, [model ? { type: 'set_runtime_config', ...chosen } : { type: 'set_permission_mode', mode: 'plan' }])
    assert.equal(composer().draft, task.displayText)
  `)
})

test.each(['offline', 'summary', 'timeout', 'blur', 'client', 'network', 'background'])('first task remains editable after %s and late configuration or reconnect', failure => {
  runChat(networkClock + firstTask + `
    const failure = ${JSON.stringify(failure)}
    if (failure === 'summary') client.get = async () => { throw Error('offline summary') }
    putPendingTask(host.id, route.id, { ...task, runtime: desired })
    accepted = true
    await flushEffects()
    const old = channel
    if (failure === 'offline') old.options.onConnection('reconnecting')
    if (failure === 'summary') client.get = async () => ({ id: route.id })
    await flushEffects()
    const attempts = ['offline', 'summary'].includes(failure) ? [] : [{ type: 'set_runtime_config', ...desired }]
    assert.deepEqual(sends, attempts)
    if (failure === 'timeout') old.options.onError(Object.assign(Error('timeout'), { code: 'CONFIG_TIMEOUT' }))
    if (failure === 'blur') focuses.map(focus => focus()).forEach(release => release?.())
    if (failure === 'network') network()
    if (failure === 'background') listeners.get('change')('background')
    if (failure === 'client') {
      client = { ...client }
      await flushEffects()
    }
    old.options.onState({ ...old.state, configPending: false, runtime: desired })
    old.options.onConnection('ready')
    await enterChat()
    assert.deepEqual(sends, attempts)
    listeners.get('change')('background')
    network()
    listeners.get('change')('active')
    network()
    await enterChat()
    assert.deepEqual(sends, attempts)
    leaveChat()
    await enterChat()
    assert.deepEqual(sends, attempts)
    assert.equal(composer().draft, task.displayText)
    assert.deepEqual(composer().attachments, task.attachments)
    assert.deepEqual(composer().references, task.references)
    assert.equal(composer().team, true)
  `)
})

test.each([
  'ready', 'edited', 'network', 'second failure', 'after subscription', 'summary failure', 'summary failure without message',
  'left', 'resuming', 'address', 'consumed', 'manual', 'phone retry', 'client error',
])('first read-only history failure followed by %s', outcome => {
  runChat(networkClock + firstTask + `
    const outcome = ${JSON.stringify(outcome)}
    if (outcome === 'phone retry') host.id = route.host = reference.hostId = '@phone'
    let rejectSummary
    initialConnection = 'connecting'
    if (outcome.startsWith('summary failure')) client.get = () => new Promise((resolve, reject) => { rejectSummary = reject })
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    const historyFailure = () => {
      channel.options.onError(new ApiError('history unavailable', outcome === 'client error' ? 400 : 500, 'HISTORY_UNAVAILABLE'))
      channel.failures = (channel.failures ?? 0) + 1
      channel.options.onConnection('reconnecting')
      channel.options.onConnection('reconnecting')
    }
    if (outcome === 'after subscription') channel.options.onConnection('syncing')
    historyFailure()
    await flushEffects()
    assert.deepEqual(sends, [])
    if (outcome === 'edited') composer().onDraft('revised')
    if (outcome === 'network') network()
    if (outcome === 'second failure') historyFailure()
    if (outcome === 'resuming') channel.options.onConnection('resuming')
    if (outcome === 'manual') view('ActionMenu').items.find(item => item.key === 'sync').onPress()
    if (outcome === 'phone retry') {
      const later = Date.now() + 11000
      Date.now = () => later
      const retry = find(composer().above, 'Button').props
      assert.equal(retry.title, '重新连接本机')
      retry.onPress()
      assert.equal(phoneStarts, 1)
    }
    if (outcome === 'consumed') items = [{ id: 'saved', type: 'user', text: task.content, delivery: 'confirmed' }]
    if (outcome === 'address') {
      client = { ...client, host: { ...host, url: 'http://127.0.0.1:4567' } }
      await flushEffects()
    }
    if (outcome.startsWith('summary failure')) {
      rejectSummary(new Error(outcome === 'summary failure' ? 'summary failed' : ''))
      await Bun.sleep(0)
      client.get = async () => ({ id: route.id })
    }
    if (outcome === 'left') {
      leaveChat()
      initialConnection = 'ready'
      await enterChat()
    }
    channel.options.onConnection('syncing')
    channel.options.onConnection('ready')
    await enterChat()
    const expected = outcome === 'ready' ? [buildComposerMessage('old-draft', [attachment], true, [{ sessionId: reference.id }])] : []
    assert.deepEqual(sends, expected)
    assert.ok(!find(composer().above, 'InlineError'))
    assert.doesNotMatch(JSON.stringify(composer().above ?? ''), /history unavailable|summary failed/)
    assert.equal(composer().draft, outcome === 'ready' ? '' : outcome === 'edited' ? 'revised' : 'old-draft')
    channel.options.onConnection('reconnecting')
    channel.options.onConnection('ready')
    await enterChat()
    assert.deepEqual(sends, expected)
  `)
})

const firstHistoryRetry = networkClock + `
    initialConnection = 'connecting'
    const sockets = []
    const retry = Promise.withResolvers()
    let reads = 0
    client = {
      host,
      async get(path) {
        if (path === '/api/providers') return { activeId: null, providers: [] }
        return { id: route.id }
      },
      async history() {
        if (++reads === 1) throw new ApiError('history down', 503)
        if (reads === 2) return retry.promise
        return { messages: [] }
      },
    }
    createTransport = options => new RealTransport({
      ...options,
      clock: () => clock.now,
      socketFactory() {
        const socket = {
          readyState: 1, close() { this.readyState = 3 },
          send(data) { sends.push(JSON.parse(data)) },
          receive(frame) { this.onmessage({ data: JSON.stringify(frame) }) },
        }
        sockets.push(socket)
        return socket
      },
    })
    if (!peekPendingTask(host.id, route.id)) putPendingTask(host.id, route.id, { content: 'first', attachments: [] })
    await enterChat()
    assert.equal(reads, 1)
    assert.deepEqual(sends, [])
    const messages = () => sends.filter(frame => frame.type === 'user_message')
    const stream = { type: 'stream_attached', epoch: 'phone', cack: 0 }
    async function sync(connected = {}) {
      await flushEffects()
      assert.equal(sockets.length, 1)
      const socket = sockets[0]
      socket.onopen()
      socket.receive({ ...stream, resumed: false, next: 1, last: 0 })
      socket.receive({ seq: 1, type: 'connected', sessionId: route.id, ...connected })
      socket.receive({ seq: 2, type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
      socket.receive({ seq: 3, type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
      await enterChat()
      assert.equal(channel.connection, 'ready')
    }
`

test('a paired chat sends once after a 503 when the network only reports its initial snapshot', () => {
  runChat(`
    host.url = 'http://192.168.1.10:3457'
    ${firstHistoryRetry}
    emitNetwork(wifi)
    clock.advance(500)
    retry.resolve({ messages: [] })
    await sync()
    clock.advance(500)
    await enterChat()
    assert.deepEqual(messages().map(frame => frame.content), ['first'])
    assert.equal(composer().draft, '')
  `, 'android')
})

test.each(['Wi-Fi', 'cellular', 'unreadable baseline'])('a paired chat waits for a delayed network baseline after a 503: %s', report => {
  runChat(`
    host.url = 'http://192.168.1.10:3457'
    const baseline = Promise.withResolvers()
    currentNetwork = baseline.promise
    ${firstHistoryRetry}
    const sameNetwork = ${report === 'Wi-Fi'}
    emitNetwork(sameNetwork ? wifi : cellular)
    clock.advance(500)
    retry.resolve({ messages: [] })
    await sync()
    assert.deepEqual(messages(), [])
    assert.equal(composer().draft, 'first')
    if (${report === 'unreadable baseline'}) baseline.reject(Error('network state unavailable'))
    else baseline.resolve(wifi)
    await enterChat()
    if (!sameNetwork) {
      assert.deepEqual(messages(), [])
      assert.equal(composer().draft, 'first')
      composer().onDraft('revised')
      await enterChat()
      const box = composer()
      assert.equal(box.onSend(), true)
      assert.equal(box.onSend(), false)
    }
    await enterChat()
    assert.deepEqual(messages().map(frame => frame.content), [sameNetwork ? 'first' : 'revised'])
    assert.equal(composer().draft, '')
  `, 'android')
})

test('a paired chat retains the editable first draft when the network read fails before a switch during a 503', () => {
  runChat(`
    host.url = 'http://192.168.1.10:3457'
    const baseline = Promise.withResolvers()
    currentNetwork = baseline.promise
    ${firstHistoryRetry}
    baseline.reject(Error('network state unavailable'))
    await Bun.sleep(0)
    emitNetwork(cellular)
    clock.advance(500)
    retry.resolve({ messages: [] })
    await sync()
    clock.advance(500)
    await enterChat()
    assert.deepEqual(messages(), [])
    assert.equal(composer().draft, 'first')
    composer().onDraft('revised')
    await enterChat()
    const box = composer()
    assert.equal(box.onSend(), true)
    assert.equal(box.onSend(), false)
    await enterChat()
    assert.deepEqual(messages().map(frame => frame.content), ['revised'])
    assert.equal(composer().draft, '')
  `, 'android')
})

test.each(['history first', 'network first', 'disconnect and reconnect'])('a paired chat keeps its first draft after a 503 and network change: %s', order => {
  runChat(`
    host.url = 'http://192.168.1.10:3457'
    ${firstHistoryRetry}
    const order = ${JSON.stringify(order)}
    const disconnected = order === 'disconnect and reconnect'
    emitNetwork(disconnected ? { type: 'NONE', isConnected: false } : cellular)
    clock.advance(499)
    assert.equal(reads, 1)
    clock.advance(1)
    await flushEffects()
    assert.equal(reads, 2)
    if (order === 'network first') {
      clock.advance(499)
      assert.equal(reads, 2)
      clock.advance(1)
      await sync()
      retry.resolve({ messages: [] })
      await enterChat()
      assert.equal(sockets.length, 1)
    } else {
      retry.resolve({ messages: [] })
      await sync()
      assert.deepEqual(messages(), [])
      if (disconnected) emitNetwork(wifi)
      clock.advance(disconnected ? 999 : 499)
      assert.equal(sends.some(frame => frame.type === 'ping'), false)
      clock.advance(1)
      assert.equal(sends.filter(frame => frame.type === 'ping').length, 1)
      await enterChat()
    }
    assert.deepEqual(messages(), [])
    assert.equal(composer().draft, 'first')
    composer().onDraft('revised')
    await enterChat()
    assert.deepEqual(messages(), [])
    const box = composer()
    assert.equal(box.onSend(), true)
    assert.equal(box.onSend(), false)
    await enterChat()
    assert.deepEqual(messages().map(frame => frame.content), ['revised'])
    assert.equal(composer().draft, '')
  `, 'android')
})

test('the phone chat retries one read before sending and restores the draft on unconfirmed stream resume', () => {
  runChat(`
    host.id = route.host = '@phone'
    host.url = 'http://127.0.0.1:3457'
    ${firstHistoryRetry}
    clock.advance(500)
    assert.equal(reads, 2)
    retry.resolve({ messages: [] })
    await sync()
    assert.equal(messages().length, 1)
    const { clientMessageId, ...sent } = messages()[0]
    assert.match(clientMessageId, /^[A-Za-z0-9_-]{22}-[1-9][0-9]*$/)
    assert.deepEqual(sent, { cseq: 1, type: 'user_message', content: 'first' })
    assert.equal(composer().draft, '')
    assert.ok(!find(composer().above, 'Callout'))
    sockets[0].onclose({ code: 1001 })
    clock.advance(500)
    const resumed = sockets[1]
    resumed.onopen()
    resumed.receive({ ...stream, resumed: true, next: 4, last: 3 })
    await enterChat()
    assert.equal(messages().length, 1)
    assert.equal(composer().draft, 'first')
    resumed.receive({ seq: 4, type: 'user_message_replay', content: 'first' })
    await enterChat()
    assert.equal(composer().draft, '')
    assert.equal(messages().length, 1)
  `, 'android')
})

test.each(['desktop replay', 'old completion'])('the phone restores the unconfirmed first image on resume (%s)', outcome => {
  runChat(`
    host.id = route.host = '@phone'
    host.url = 'http://127.0.0.1:3457'
    const attachment = { type: 'image', id: 'mine', name: 'mine.png', data: 'YQ==', mimeType: 'image/png', bytes: 1 }
    putPendingTask(host.id, route.id, { content: 'Review', attachments: [attachment] })
    ${firstHistoryRetry}
    clock.advance(500)
    retry.resolve({ messages: [] })
    await sync({ stopTurnId: null, inputAttemptIds: true })
    client.get = async () => ({ id: route.id, checkpoints: [] })
    const { clientMessageId, ...sent } = messages()[0]
    assert.equal(typeof clientMessageId, 'string')
    assert.deepEqual(sent, { cseq: 1, ...buildComposerMessage('Review', [attachment], false) })
    assert.equal(composer().draft, '')
    assert.deepEqual(composer().attachments, [])
    sockets[0].onclose({ code: 1001 })
    clock.advance(500)
    const resumed = sockets[1]
    resumed.onopen()
    resumed.receive({ ...stream, resumed: true, next: 4, last: 4, cack: 0 })
    const desktop = { type: 'user_message_replay', content: 'Review', messageUuid: 'desktop' }
    resumed.receive(${outcome === 'desktop replay'} ? { seq: 4, ...desktop }
      : { seq: 4, type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
    await enterChat()
    assert.equal(composer().draft, 'Review')
    assert.deepEqual(composer().attachments, [attachment])
    assert.equal(channel.state.error?.code, 'DELIVERY_UNCONFIRMED')
    resumed.receive({ ...desktop, seq: 5, messageUuid: 'another' })
    resumed.receive({ seq: 6, type: 'status', state: 'idle' })
    await enterChat()
    assert.equal(composer().draft, 'Review')
    assert.deepEqual(composer().attachments, [attachment])
    assert.equal(messages().length, 1)
    assert.equal(composer().onSend(), true)
    await enterChat()
    assert.equal(messages().length, 2)
    const { clientMessageId: retryId, ...resent } = messages()[1]
    assert.equal(typeof retryId, 'string')
    assert.notEqual(retryId, clientMessageId)
    assert.deepEqual(resent, { ...sent, cseq: 2 })
  `, 'android')
})

test.each(['changed address', 'nonempty summary', 'wrong session'])('first task stays in the composer with a %s', outcome => {
  runChat(firstTask + `
    const outcome = ${JSON.stringify(outcome)}
    host.url = 'http://127.0.0.1:3457'
    client = null
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    if (outcome === 'changed address') host.url = 'http://127.0.0.1:3458'
    client = { host, async get() {
      return { id: outcome === 'wrong session' ? 'other' : route.id, messageCount: outcome === 'nonempty summary' ? 1 : 0 }
    } }
    await enterChat()
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, task.displayText)
    assert.equal(peekPendingTask(host.id, route.id), undefined)
  `)
})

test.each(['uncertain', 'rejected', 'confirmed', 'late', 'edited', 'cleared', 'edited after recovery'])('first delivery (%s) never replays or overwrites a later draft', outcome => {
  runChat(firstTask + `
    const outcome = ${JSON.stringify(outcome)}
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    function publish(state) {
      channel.state = state
      items = state.items
      channel.options.onState(state)
    }
    channel.send = message => {
      const sent = native.send(message)
      publish(chat.appendPendingUserMessage(channel.state, message.content, message.attachments, message.sessionReferences))
      return sent
    }
    await flushEffects()
    assert.equal(sends.length, 1)
    assert.equal(composer().draft, '')
    if (outcome === 'edited' || outcome === 'cleared') composer().onDraft('next')
    if (outcome === 'cleared') composer().onDraft('')
    function confirm() {
      publish(chat.chatReducer(channel.state, {
        type: 'user_message_replay', content: task.content, sessionReferences: [{ sessionId: reference.id }],
      }))
      assert.equal(items[0].delivery, 'confirmed')
    }
    if (outcome === 'confirmed') confirm()
    publish(chat.chatReducer(channel.state, outcome === 'rejected'
      ? { type: 'error', code: 'SEND_FAILED', message: 'server rejected' }
      : { type: 'status', state: 'idle' }))
    await flushEffects()
    if (outcome === 'late' || outcome === 'edited after recovery') {
      assert.equal(composer().draft, task.displayText)
      if (outcome === 'edited after recovery') composer().onDraft('next')
      confirm()
      await flushEffects()
    }
    const restored = outcome === 'uncertain' || outcome === 'rejected'
    const expected = restored ? 'old-draft' : outcome.startsWith('edited') ? 'next' : ''
    assert.equal(composer().draft, expected)
    leaveChat()
    await enterChat()
    assert.equal(composer().draft, expected)
    const kept = restored || outcome === 'edited after recovery'
    assert.deepEqual(composer().attachments, kept ? [attachment] : [])
    assert.deepEqual(composer().references, kept ? [reference] : [])
    assert.equal(composer().team, kept)
    assert.equal(sends.length, 1)
  `)
})

test.each(['missing', 'saved', 'other', 'unbound', 'different UUID', 'corrected', 'confirmed'])('client replacement after first send keeps only the unconfirmed draft (%s)', outcome => {
  runChat(firstTask + `
    const outcome = ${JSON.stringify(outcome)}
    host.url = 'http://127.0.0.1:3457'
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    channel.send = message => {
      native.send(message)
      channel.state = chat.appendPendingUserMessage(channel.state, message.content, message.attachments, message.sessionReferences)
      channel.options.onState(channel.state)
      return true
    }
    await flushEffects()
    assert.equal(sends.length, 1)
    assert.equal(composer().draft, '')
    const old = channel
    const submitted = old.state.items[0]
    if (outcome !== 'unbound' && outcome !== 'confirmed') {
      old.options.onState({ ...old.state, items: [{ ...submitted, expectedReplayUuid: 'phone' }] })
    }
    const saved = {
      ...submitted, id: 'saved:first', pending: false, awaitingReplay: false, delivery: undefined,
      sourceMessageId: outcome === 'different UUID' ? 'desktop' : 'phone',
    }
    if (outcome === 'confirmed') old.receive({
      type: 'user_message_replay', content: task.content, sessionReferences: [{ sessionId: reference.id }],
    })
    host.url = 'http://127.0.0.1:3458'
    client = { ...client }
    await enterChat()
    assert.notEqual(old, channel)
    channel.options.onState(channel.state)
    if (outcome === 'corrected') composer().onDraft('corrected')
    if (['saved', 'unbound', 'different UUID', 'corrected'].includes(outcome)) channel.options.onState({ ...channel.state, items: [saved] })
    if (outcome === 'other') channel.options.onState({ ...channel.state, items: [{ ...saved, sessionReferences: [] }] })
    old.options.onState({ ...old.state, items: [saved] })
    await flushEffects()
    const expected = outcome === 'saved' || outcome === 'confirmed' ? '' : outcome === 'corrected' ? 'corrected' : task.displayText
    assert.equal(composer().draft, expected)
    assert.deepEqual(composer().attachments, expected ? [attachment] : [])
    assert.deepEqual(composer().references, expected ? [reference] : [])
    assert.equal(composer().team, Boolean(expected))
    leaveChat()
    await enterChat()
    assert.equal(composer().draft, expected)
    assert.equal(sends.length, 1)
  `)
})

test('a successful initial configuration delivers once and immediate departure cannot restore the submitted draft', () => {
  runChat(firstTask + `
    putPendingTask(host.id, route.id, { ...task, runtime: desired })
    accepted = true
    await enterChat()
    assert.deepEqual(sends, [{ type: 'set_runtime_config', ...desired }])
    channel.runtimeConfirmed = true
    channel.receive({ type: 'runtime_config_applied', ...desired })
    await flushEffects()
    assert.deepEqual(sends[1], buildComposerMessage('old-draft', [attachment], true, [{ sessionId: reference.id }]))
    assert.equal(peekPendingTask(host.id, route.id), undefined)
    leaveChat()
    await enterChat()
    assert.equal(sends.length, 2)
    assert.equal(composer().draft, '')
    assert.deepEqual(composer().references, [])
    assert.deepEqual(composer().attachments, [])
    assert.equal(composer().team, false)
  `)
})

test('initial effect cleanup and setup on the same chat still deliver the new task exactly once', () => {
  runChat(firstTask + `
    putPendingTask(host.id, route.id, task)
    accepted = true
    await flushEffects()
    const cleanups = focuses.map(focus => focus())
    mountedEffects.forEach(effect => effect.cleanup?.())
    cleanups.forEach(release => release?.())
    mountedEffects = []
    await enterChat()
    assert.deepEqual(sends, [buildComposerMessage('old-draft', [attachment], true, [{ sessionId: reference.id }])])
    assert.equal(composer().draft, '')
  `)
})

test('the real chat page preserves failed selections, consumes sent or queued selections and restores withdrawn ones', () => {
  runChat(firstTask + `
    await enterChat()
    let box = composer()
    box.onDraft('用电脑检查')
    box.onReferences([computerUseReference])
    box.onTeam(true)
    box = composer()
    box.onSend()
    box = composer()
    assert.equal(box.draft, '用电脑检查')
    assert.equal(box.references[0].id, 'computer-use', 'a failed socket send must keep the current message selection')
    accepted = true
    box.onSend()
    box = composer()
    assert.equal(box.draft, '')
    assert.deepEqual(box.references, [])
    assert.equal(box.team, false)
    assert.ok(sends.at(-1).content.includes(computerUseReference.modelText))
    assert.ok(sends.at(-1).content.includes('<agent-team-request>'))
    running = true
    box.onDraft('下一轮继续检查')
    box.onReferences([computerUseReference])
    box = composer()
    const sentBeforeQueue = sends.length
    box.onSend()
    box = composer()
    assert.deepEqual(box.references, [])
    assert.equal(box.draft, '')
    assert.equal(sends.length, sentBeforeQueue, 'busy turns keep the message local until it can be sent')
    const queued = find(box.above, 'QueuedMessages').props
    assert.equal(queued.items[0].references[0].id, 'computer-use')
    assert.ok(queued.items[0].message.content.includes(computerUseReference.modelText))
    queued.onWithdraw(queued.items[0].id)
    box = composer()
    assert.equal(box.draft, '下一轮继续检查')
    assert.equal(box.references[0].id, 'computer-use')
    assert.equal(box.computer.enabled, true)
    assert.equal(sends.length, sentBeforeQueue)
  `)
})

const runtimeScenario = `
  client = { host, async get() { return { id: route.id } } }
  accepted = true
  await flushEffects()
  const runtime = {
    sessionId: route.id, runId: 'run', turnId: '00000000-0000-4000-8000-000000000001',
    eventId: 'fixture', seq: 1, at: 100, source: 'engine', origin: 'user',
  }
  function event(fields) { channel.receive({ type: 'runtime_turn', runtime: { ...runtime, ...fields } }) }
`

test('a background phone approval and completion refresh activity without sending a decision', () => {
  runChat(`
    host.id = route.host = '@phone'
    ${runtimeScenario}
    channel.options.onState(channel.state = { ...channel.state, turnActive: true })
    listeners.get('change')('background')
    assert.equal(channel.pauses ?? 0, 0)
    const request = { type: 'permission_request', requestId: 'write', toolName: 'Write', input: {} }
    channel.receive(request)
    channel.receive(request)
    assert.equal(dashboardReads, 1)
    channel.receive({ type: 'permission_resolved', permissionType: 'tool', requestId: 'write' })
    channel.receive({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
    assert.equal(dashboardReads, 3)
    const waiting = { ...request, requestId: 'first', requestInstanceId: 'old', submitting: true }
    channel.receive(waiting)
    channel.receive({ ...request, requestId: 'second' })
    assert.equal(find(render(), 'Approval').props.request.requestId, 'second')
    assert.equal(dashboardReads, 4)
    channel.receive({ ...waiting, requestInstanceId: 'new' })
    channel.receive({ ...waiting, requestInstanceId: 'new' })
    assert.equal(dashboardReads, 5)
    channel.receive({ type: 'permission_resolved', permissionType: 'tool', requestId: 'first', requestInstanceId: 'new' })
    assert.equal(dashboardReads, 6)
    assert.deepEqual(sends, [])
  `, 'android')
})

test('chat resumes once on real unlock, ignores background network and transient foreground interruptions', () => {
  runChat(networkClock + runtimeScenario + `
    const change = listeners.get('change')
    change('inactive')
    change('active')
    change('background')
    change('background')
    assert.equal(channel.pauses, 1)
    network()
    change('inactive')
    network()
    listeners.get('memoryWarning')()
    assert.deepEqual(resumes, [])
    change('active')
    change('active')
    assert.equal(resumes.length, 1)
    assert.equal(typeof resumes[0], 'number')
    network()
    assert.equal(resumes.length, 2)
    assert.equal(connections, 1)
  `)
})

test('AGY chat discovers missing commands once, discards late results and uses the runtime settings owner', () => {
  runChat(runtimeScenario + `
    const requests = []
    client.get = (path, options) => path.endsWith('/slash-commands')
      ? new Promise(resolve => requests.push({ path, signal: options.signal, resolve }))
      : Promise.resolve({})
    const snapshot = { runId: 'run', seq: 1, configuration: { revision: 'r1', permissionModes: ['plan'],
      model: { current: 'm', options: [{ name: 'Agent', value: 'm' }, { name: 'Next', value: 'next' }] } } }
    channel.receive({ type: 'antigravity_session', state: 'active', snapshot, canConfigure: true })
    await flushEffects()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].path, '/api/sessions/' + route.id + '/slash-commands')
    requests[0].resolve({ commands: [{ name: 'ok', description: 'Task' }] })
    await Bun.sleep(0)
    assert.equal(composer().runtimeCommands[0].name, 'ok')
    composer().onOpenRun()
    const sheet = view('AntigravitySheet')
    assert.equal(sheet.visible, true)
    assert.equal(sheet.view.configuration.model.current, 'm')
    assert.equal(find(render(), 'RunSheet'), undefined)
    sheet.onChange({ type: 'set_antigravity_config', key: 'model', value: 'next', revision: 'r1' })
    assert.equal(sends.length, 1)
    channel.receive({ type: 'antigravity_session', state: 'active', snapshot: { ...snapshot, runId: 'replacement' } })
    await flushEffects()
    assert.equal(requests.length, 2)
    assert.deepEqual(composer().runtimeCommands, [])
    sheet.onChange({ type: 'set_permission_mode', mode: 'plan' })
    assert.equal(sends.length, 1)
    event({ runId: 'replacement', kind: 'commands.changed', seq: 2, commands: [] })
    await flushEffects()
    requests[1].resolve({ commands: [{ name: 'late', description: 'Late' }] })
    await Bun.sleep(0)
    assert.ok(requests[1].signal.aborted)
    assert.deepEqual(composer().runtimeCommands, [])
    channel.receive({ type: 'antigravity_session', state: 'resume' })
    assert.equal(composer().disabled, true)
  `)
})

test('switching to AGY withdraws queued Claude selections and keeps unsupported drafts for correction', () => {
  runChat(runtimeScenario + `
    running = true
    composer().onDraft('keep')
    composer().onReferences([computerUseReference])
    composer().onSend()
    await flushEffects()
    running = false
    channel.receive({ type: 'antigravity_session', state: 'active', snapshot: { runId: 'run', seq: 1, commands: [] } })
    await flushEffects()
    assert.equal(composer().draft, 'keep')
    assert.equal(composer().onSend(), false)
    assert.equal(sends.length, 0)
    composer().onReferences([])
    composer().onAttachments([{ type: 'image', id: 'attachment', data: 'YWJj' }])
    assert.equal(composer().onSend(), false)
    assert.equal(composer().draft, 'keep')
    assert.equal(sends.length, 0)
  `)
})

test('a chat losing focus after unpairing cannot park the removed device draft and attachments again', () => {
  runChat(runtimeScenario + `
    const { clearHostComposers, parkedComposer } = require(${JSON.stringify(import.meta.resolve('./queue'))})
    const key = host.id + ':' + route.id
    composer().onDraft('private')
    composer().onAttachments([{ type: 'file', name: 'private', id: 'file' }])
    running = true
    const leave = focuses.map(focus => focus())
    composer().onSend()
    await flushEffects()
    clearHostComposers(host.id)
    drafts.delete(key)
    leave.forEach(release => release?.())
    find(composer().above, 'QueuedMessages').props.onWithdraw('queued-1')
    assert.equal(drafts.has(key), false)
    assert.equal(parkedComposer(key), undefined)
  `)
})

test.each(['binding', 'directory'])('a changed first task %s cannot transfer a command to manual recovery', reason => {
  runChat(firstTask + `
    const content = '/audit 检查代码'
    const selectedCommand = { kind: 'workflow', name: 'audit' }
    const original = client
    original.sameConnection = other => other === original
    const reason = ${JSON.stringify(reason)}
    if (reason === 'binding') client = { ...original }
    client.get = async () => ({ id: route.id, messageCount: 0, workDir: reason === 'directory' ? '/other' : '/project' })
    const target = { client: original, workDir: '/project', permissionMode: 'default', agentProfile: 'standard' }
    putPendingTask(host.id, route.id, { content, selectedCommand, target, attachments: [attachment] })
    accepted = true
    await enterChat()
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, content)
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [buildComposerMessage(content, [attachment], false)])
  `)
})

test('replacing the chat binding retires the previous send callback for a picked command', () => {
  runChat(runtimeScenario + `
    const original = client
    original.sameConnection = other => other === original
    const content = '/audit 检查代码'
    composer().onDraft(content, { kind: 'workflow', name: 'audit' })
    const oldSend = composer().onSend
    client = { ...original }
    await enterChat()
    assert.equal(oldSend(), false)
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, content)
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [{ type: 'user_message', content }])
  `)
})

test('changing the connection while busy withdraws a picked command before the next automatic send', () => {
  runChat(runtimeScenario + `
    const original = client
    original.sameConnection = other => other === original
    const release = focuses.map(focus => focus())
    const content = '/audit 检查代码'
    running = true
    composer().onDraft(content, { kind: 'workflow', name: 'audit' })
    assert.equal(composer().onSend(), true)
    await flushEffects()
    running = false
    client = { ...original }
    await enterChat()
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, content)
    composer().onDraft(content + ' 增补')
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [{ type: 'user_message', content: content + ' 增补' }])
    for (const cleanup of release) cleanup?.()
  `)
})

test('withdrawing a picked command before the scheduled flush cancels automatic delivery', () => {
  runChat(runtimeScenario + `
    const release = focuses.map(focus => focus())
    const selectedCommand = { kind: 'workflow', name: 'audit' }
    const content = '/audit 检查代码'
    running = true
    composer().onDraft(content, selectedCommand)
    assert.equal(composer().onSend(), true)
    await flushEffects()
    const queued = find(composer().above, 'QueuedMessages').props
    running = false
    const idle = flushEffects()
    queued.onWithdraw(queued.items[0].id)
    await idle
    assert.deepEqual(sends, [])
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [{ type: 'user_message', content, selectedCommand }])
    for (const cleanup of release) cleanup?.()
  `)
})

test('leaving a busy chat parks a single picked message for manual delivery after reopening', () => {
  runChat(runtimeScenario + `
    running = true
    const selectedCommand = { kind: 'agent', name: 'reviewer' }
    const content = '/agent reviewer 检查代码'
    composer().onDraft(content, selectedCommand)
    assert.equal(composer().onSend(), true)
    await flushEffects()
    leaveChat()
    running = false
    await enterChat()
    assert.deepEqual(sends, [])
    assert.equal(composer().draft, content)
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [{ type: 'user_message', content, selectedCommand }])
    leaveChat()
    await enterChat()
    assert.equal(composer().draft, '')
    assert.equal(sends.length, 1)
  `)
})

test('native command picks stay with one draft through argument edits, busy queues and withdrawal', () => {
  runChat(runtimeScenario + `
    const { applyBringSelection, agentBringItems, workflowBringItems } = require('./src/ui/compose/bringModel')
    const reference = { kind: 'session', hostId: host.id, id: 'prior', name: 'prior', displayName: 'Private', modelText: '', description: '' }
    const file = { id: 'fixture', type: 'file', name: 'note.txt', data: 'YQ==', mimeType: 'text/plain', bytes: 1 }
    const pick = item => {
      const next = applyBringSelection({ draft: '检查代码', initial: [], selected: [item] })
      composer().onDraft(next.draft, next.selectedCommand)
      composer().onReferences([reference])
      composer().onAttachments([file])
    }
    running = true
    pick(agentBringItems([{ agentType: 'reviewer' }])[0])
    composer().onDraft('/agent reviewer 修改正文')
    assert.equal(composer().onSend(), true)
    assert.equal(sends.length, 0)
    const queued = find(composer().above, 'QueuedMessages').props
    const frame = queued.items[0].message
    assert.deepEqual(frame.selectedCommand, { kind: 'agent', name: 'reviewer' })
    assert.equal(frame.content, '/agent reviewer 修改正文')
    assert.deepEqual(frame.sessionReferences, [{ sessionId: 'prior' }])
    assert.equal(frame.attachments[0].data, 'YQ==')
    queued.onWithdraw(queued.items[0].id)
    running = false
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends, [frame])
    composer().onDraft(frame.content)
    assert.equal(composer().onSend(), true)
    assert.equal(sends.at(-1).selectedCommand, undefined)

    const workflow = workflowBringItems([{ name: 'audit' }])[0]
    pick(workflow)
    const editor = composer()
    editor.onDraft('/audit-more 修改')
    editor.onDraft('/audit 检查代码')
    assert.equal(composer().onSend(), true)
    assert.equal(sends.at(-1).selectedCommand, undefined)
    running = true
    pick(workflow)
    assert.equal(composer().onSend(), true)
    const queuedFlow = find(composer().above, 'QueuedMessages').props
    running = false
    composer().onDraft('下一条')
    const sendNow = find(composer().above, 'QueuedMessages').props.onSendNow
    sendNow(queuedFlow.items[0].id)
    sendNow(queuedFlow.items[0].id)
    assert.equal(sends.length, 4)
    assert.deepEqual(sends.at(-1).selectedCommand, { kind: 'workflow', name: 'audit' })
    assert.equal(composer().draft, '下一条')
  `)
})

test('a busy native chat flushes the original command once and never applies it to a merged draft', () => {
  runChat(runtimeScenario + `
    const release = focuses.map(focus => focus())
    const selection = { kind: 'workflow', name: 'audit' }
    const content = '/audit 检查代码'
    running = true
    composer().onDraft(content, selection)
    composer().onSend()
    composer().onDraft('下一条')
    await flushEffects()
    assert.deepEqual(sends, [])
    running = false
    await flushEffects()
    await flushEffects()
    assert.deepEqual(sends, [{ type: 'user_message', content, selectedCommand: selection }])
    assert.equal(composer().draft, '下一条')
    running = true
    composer().onDraft(content, selection)
    composer().onSend()
    composer().onDraft('单独的草稿')
    const queued = find(composer().above, 'QueuedMessages').props
    queued.onWithdraw(queued.items[0].id)
    running = false
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends[1], { type: 'user_message', content: content + '\\n\\n单独的草稿' })
    for (const cleanup of release) cleanup?.()
  `)
})

test('session references stay separate from prompts through enqueue and withdrawal and cannot cross computers', () => {
  runChat(runtimeScenario + `
    const reference = { kind: 'session', hostId: host.id, id: 'other', displayName: 'Private title', name: 'other', modelText: 'unsafe', description: '' }
    accepted = true
    composer().onDraft('Continue')
    composer().onReferences([{ ...reference, hostId: 'wrong' }])
    assert.equal(composer().onSend(), false)
    assert.equal(sends.length, 0)
    composer().onReferences([reference])
    running = true
    composer().onSend()
    const queued = find(composer().above, 'QueuedMessages').props
    assert.deepEqual(queued.items[0].message, { type: 'user_message', content: 'Continue', sessionReferences: [{ sessionId: 'other' }] })
    queued.onWithdraw(queued.items[0].id)
    running = false
    assert.equal(composer().onSend(), true)
    assert.deepEqual(sends.at(-1), queued.items[0].message)
  `)
})

test('chat Git opens the selected log and copies a repair note without touching a pending composer or sending', () => {
  runChat(runtimeScenario + `
    const { GitSheet } = require(${JSON.stringify(import.meta.resolve('./ChatDetails'))})
    const head = { state: 'ok', branch: 'feature/chat', headSha: 'a'.repeat(40), revision: 'b'.repeat(64), repository: 'org/repo' }
    const url = 'https://ci.example.org/chat'
    client.get = async path => path.includes('?pr=') ? { ...head, pr: {
      state: 'ok', number: 42, review: 'approved', merge: 'blocked',
      checks: { passed: 0, failed: 1, pending: 0, unknown: 0 },
      checkDetails: [{ name: 'chat tests', status: 'failed', url }],
    } } : head
    composer().onDraft('keep my draft')
    find(view('ActionMenu').header, 'Pressable').props.onPress()
    await flushEffects()
    const details = () => GitSheet(view(GitSheet))
    await flushEffects(details)
    const link = find(details(), 'Pressable')
    assert.equal(link?.props.accessibilityRole, 'link')
    await link.props.onPress()
    assert.deepEqual(opened, [url])
    const copy = find(details(), 'Button')
    assert.equal(copy.props.title, '复制修复说明')
    await copy.props.onPress()
    assert.equal(copied.length, 1)
    for (const field of ['chat tests', head.branch, head.headSha]) assert.ok(copied[0].includes(field))
    assert.equal(composer().draft, 'keep my draft')
    assert.deepEqual(sends, [])
  `)
})

test('chat on this phone never queries or offers a computer Git checkout', () => {
  runChat(`
    host.id = route.host = '@phone'
    const requests = []
    client = { host, async get(path) { requests.push(path); return { id: route.id } } }
    await flushEffects()
    await flushEffects()
    assert.ok(composer().catalogEpoch > 0)
    assert.equal(requests.some(path => path.endsWith('/workspace/git')), false)
    assert.doesNotMatch(JSON.stringify(view('ActionMenu').header), /查看 Git/)
  `, 'android')
})

test('chat reconnects open workbench panels on stream resume and drops the previous host capabilities', () => {
  runChat(runtimeScenario + `
    const { GitSheet, WorkflowSheet } = require(${JSON.stringify(import.meta.resolve('./ChatDetails'))})
    const requests = []
    client.get = async (path, options) => {
      if (!path.endsWith('/workspace/git')) return { id: route.id }
      return new Promise(resolve => requests.push({ signal: options.signal, resolve }))
    }
    const browser = () => view('ActionMenu').items.find(item => item.key === 'browser')
    assert.equal(browser(), undefined)
    assert.equal(composer().onBrowser, undefined)
    channel.receive({ type: 'browser_activity', sessionId: route.id, activities: [] })
    assert.ok(browser())
    const epoch = composer().catalogEpoch
    find(view('ActionMenu').header, 'Pressable').props.onPress()
    await flushEffects()
    assert.equal(view(GitSheet).client, client)
    const late = requests.at(-1)
    channel.options.onConnection('offline')
    await flushEffects()
    assert.ok(late.signal.aborted)
    assert.equal(view(GitSheet).client, null)
    assert.equal(browser(), undefined)
    channel.options.onConnection('ready')
    await flushEffects()
    assert.ok(composer().catalogEpoch > epoch)
    assert.notEqual(requests.at(-1), late)
    assert.equal(view(GitSheet).client, client)
    view(GitSheet).onClose()
    view('ActionMenu').items.find(item => item.key === 'workflows').onPress()
    const before = view(WorkflowSheet).syncEpoch
    channel.options.onConnection('offline')
    assert.equal(view(WorkflowSheet).client, null)
    channel.options.onConnection('ready')
    assert.ok(view(WorkflowSheet).syncEpoch > before)
    client = { ...client }
    assert.equal(view(WorkflowSheet).client, null)
    assert.equal(composer().onBrowser, undefined)
    late.resolve({ state: 'not_git_repo' })
    await flushEffects()
    assert.equal(browser(), undefined)
    assert.equal(sends.length, 0)
  `)
})

const archiveChat = `
  const writes = []
  client = {
    host, async get() { return { id: route.id } },
    request(path, options) {
      return new Promise((resolve, reject) => writes.push({ path, ...options, resolve, reject }))
    },
  }
  await enterChat()
  const focus = () => {
    const releases = focuses.map(start => start())
    return () => releases.forEach(release => release?.())
  }
  const blur = focus()
  const archive = () => {
    find(view('NavBar').right, 'FloatingButton').props.onPress()
    const menu = view('ActionMenu')
    const item = menu.items.find(item => item.key === 'archive')
    assert.ok(item, 'the session menu offers archive')
    menu.onClose()
    return item
  }
`

test('archiving a phone chat waits for one matching receipt, refreshes and returns with the draft intact', () => {
  runChat(`host.id = route.host = '@phone'` + archiveChat + `
    composer().onDraft('留给下次')
    running = true
    assert.equal(archive().disabled, true)
    running = false
    const action = archive()
    assert.ok(!action.disabled)
    action.onPress()
    action.onPress()
    const menuWhileSaving = find(view('NavBar').right, 'FloatingButton')
    assert.equal(archive().disabled, true)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].method, 'PATCH')
    assert.equal(writes[0].path, '/api/sessions/computer-lifecycle/archive')
    assert.deepEqual(writes[0].body, { archived: true })
    assert.deepEqual([dashboardReads, backs], [0, 0])
    writes[0].resolve({ success: true, archived: true })
    await Bun.sleep(0)
    assert.deepEqual([dashboardReads, backs], [1, 1])
    action.onPress()
    assert.equal(writes.length, 1, 'the completed action stays consumed during navigation')
    assert.equal(menuWhileSaving.props.disabled, true)
    blur()
    assert.equal(drafts.get(host.id + ':' + route.id), '留给下次')
    assert.deepEqual(sends, [])
  `)
})

test('old, mismatched and active-session replies keep chat open and allow an explicit retry', () => {
  runChat(archiveChat + `
    for (const response of [{ ok: true }, { success: true, archived: false }, new ApiError('wait', 409, 'SESSION_ACTIVE')]) {
      const action = archive()
      assert.ok(!action.disabled)
      action.onPress()
      const write = writes.at(-1)
      if (response instanceof Error) write.reject(response)
      else write.resolve(response)
      await Bun.sleep(0)
      assert.match(JSON.stringify(composer().above), /归档/)
      assert.deepEqual([dashboardReads, backs], [0, 0])
    }
    assert.equal(writes.length, 3)
    blur()
  `)
})

test('a disconnected or replaced chat discards old archive clicks and late replies', () => {
  runChat(archiveChat + `
    const stale = archive()
    stale.onPress()
    channel.options.onConnection('reconnecting')
    assert.equal(archive().disabled, true)
    blur()
    client = { ...client, host: { ...host, url: 'http://127.0.0.1:3458' } }
    await enterChat()
    const leave = focus()
    stale.onPress()
    assert.equal(writes.length, 1)
    assert.ok(writes[0].signal.aborted)
    writes[0].resolve({ success: true, archived: true })
    await Bun.sleep(0)
    assert.deepEqual([dashboardReads, backs], [0, 0])
    assert.ok(!archive().disabled)
    leave()
  `)
})

test('chat connects native snapshot, command removal, title, actual context and both detail sheets', () => {
  runChat(runtimeScenario + `
    const { WorkflowSheet, GitSheet } = require(${JSON.stringify(import.meta.resolve('./ChatDetails'))})
    const commands = [{ name: 'verify', description: 'Review' }]
    const plan = [{ content: 'Read', status: 'in_progress' }]
    channel.receive({ type: 'antigravity_session', state: 'active', modelId: 'agy', snapshot: {
      runId: 'run', seq: 1, commands, plan, planId: 'p', contextUsed: 15, contextSize: 30,
    } })
    assert.deepEqual(composer().runtimeCommands, commands)
    event({ kind: 'commands.changed', seq: 2, commands: [] })
    event({ kind: 'session.title', seq: 3, title: 'AGY task' })
    assert.deepEqual(composer().runtimeCommands, [])
    assert.equal(view('NavBar').title, 'AGY task')
    const menu = view('ActionMenu')
    menu.items.find(item => item.key === 'workflows').onPress()
    assert.deepEqual(view(WorkflowSheet).plan, plan)
    view(WorkflowSheet).onClose()
    find(menu.header, 'Pressable').props.onPress()
    assert.equal(typeof view(GitSheet).reload, 'function')
    view(GitSheet).onClose()
    const { BrowserSheet } = require(${JSON.stringify(import.meta.resolve('./BrowserSheet'))})
    const tab = {
      hostId: 'local', runId: 'b', tabId: 't', turnId: 'turn', messageId: 'm', sessionId: route.id,
      driver: 'builtin', sequence: 1, state: 'active', revision: 1, action: 'open', timestamp: 10,
    }
    channel.receive({ type: 'browser_activity', sessionId: route.id, activities: [tab] })
    const browser = view('ActionMenu').items.find(item => item.key === 'browser')
    assert.equal(browser.count, 1)
    browser.onPress()
    assert.deepEqual(view(BrowserSheet).tabs, [tab])
    view(BrowserSheet).onClose()
    items = [
      { type: 'user', id: 'other:0', sourceMessageId: 'other', text: 'same text' },
      { type: 'user', id: 'm:0', sourceMessageId: 'm', text: 'same text' },
    ]
    const list = view('FlatList')
    const row = id => list.renderItem({ item: list.data.find(row => row.item?.sourceMessageId === id) }).props
    assert.equal(row('other').browserActions, undefined)
    row('m').browserActions[0].props.onPress()
    assert.deepEqual(JSON.parse(view(BrowserSheet).initialKey), ['local', route.id, 'b', 'turn', 'm', 't', 'builtin'])
    assert.equal(sends.length, 0)
  `, 'android')
})

test('a refused team Stop reloads the plan and waits for a fresh action on Android', () => {
  runChat(`
    client = { host, async get() { return { id: route.id } } }
    const identity = { sessionId: route.id, planId: 'addition', parentPlanId: 'original', incarnationId: 'team' }
    const approval = { requestId: 'approve-writer', revision: 4 }
    team.plan = { ...identity, state: 'review_pending', members: [], tasks: [] }
    let reads = 0
    team.reload = () => {
      reads++
      team.plan = { ...team.plan, state: 'running', approvedSnapshot: approval }
    }
    running = true
    accepted = true
    await enterChat()
    channel.receive({ type: 'connected', sessionId: route.id, stopTurnId: 'turn', teamStopApproval: true })
    view('ActivitySheet').onStopTurn()
    assert.equal(sends.length, 1)
    channel.options.onError(new ApiError('changed', 0, 'STOP_TARGET_CHANGED'))
    await flushEffects()
    assert.equal(reads, 1)
    assert.equal(sends.length, 1)
    view('ActivitySheet').onStopTurn()
    assert.deepEqual(sends.map(frame => frame.target.team.approval), [null, approval])
  `, 'android')
})

test('chat invalidates member replies and stop confirmations on stream resume, even before the next render', () => {
  runChat(`
    const { ApiClient } = require(${JSON.stringify(import.meta.resolve('../../core/client'))})
    const { captureSessionSender, memberQuestion, registerSessionSender, sessionDecisions } = require(${JSON.stringify(import.meta.resolve('../../core/sessionSender'))})
    host.url = 'http://127.0.0.1:3457'
    const connect = () => new ApiClient(host, 'fixture', { fetch: async () => Response.json({ id: route.id }) })
    client = connect()
    accepted = true
    team.plan = { state: 'running', incarnationId: 'live' }
    team.control = { members: [{ sessionId: 'worker', state: 'waiting_approval', requestIds: ['ask'] }] }
    await enterChat()
    channel.receive({ type: 'permission_request', requestId: 'ask', toolName: 'AskUserQuestion', input: {} })
    await flushEffects()
    const ask = () => memberQuestion(sessionDecisions(host.id, route.id), 'live', 'worker')
    const child = connect()
    const capture = () => captureSessionSender(child, route.id)
    const stop = { type: 'stop_background_task', taskId: 'task' }
    const activity = { type: 'ask_user_question_activity', requestId: 'ask' }
    const previous = ask()
    const confirm = capture()
    assert.ok(previous.ready)
    channel.options.onConnection('resuming')
    channel.options.onConnection('ready')
    assert.equal(previous.send(activity), false)
    assert.equal(confirm(stop), false)
    await flushEffects()
    assert.ok(sessionDecisions(host.id, route.id).owns(child))
    assert.equal(confirm(stop), false)
    assert.equal(previous.send(activity), false)
    assert.deepEqual(sends, [])
    assert.ok(ask().send(activity))
    assert.ok(capture()(stop))
    const revoked = capture()
    const successor = registerSessionSender(host.id, route.id, () => true, undefined, child)
    const latest = capture()
    channel.options.onConnection('resuming')
    channel.options.onConnection('ready')
    await flushEffects()
    assert.ok(latest(stop), 'a reconnecting older chat must not take over a newer registration')
    successor()
    client = null
    await flushEffects()
    assert.equal(revoked(stop), false)
    assert.equal(ask(), undefined)
    assert.deepEqual(sends, [activity, stop])
  `, 'android')
})

const approvalChat = networkClock + `
  initialConnection = 'connecting'
  host.url = 'http://192.168.1.10:3457'
  client = { host, async get() { return { id: route.id } }, async history() { return { messages: [] } } }
  const socket = {
    readyState: 1, close() { this.readyState = 3 },
    send(data) { sends.push(JSON.parse(data)) },
    receive(frame) { this.onmessage({ data: JSON.stringify(frame) }) },
  }
  createTransport = options => new RealTransport({ ...options, socketFactory: () => socket })
  await enterChat()
  socket.onopen()
  socket.receive({ type: 'connected', sessionId: route.id })
  socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
  socket.receive({ type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
  await enterChat()
  assert.equal(channel.connection, 'ready')
  const card = () => find(render(), 'Approval')?.props
  const request = { type: 'permission_request', requestId: 'a', toolName: 'Read', input: {} }
  const answer = { type: 'permission_response', requestId: 'a', allowed: true }
  const second = { ...answer, requestId: 'b' }
  const rejected = { type: 'error', code: 'PERMISSION_RESPONSE_DROPPED', message: 'retry',
    requestId: 'a', permissionType: 'tool', approvalOutcome: 'rejected' }
  const resolved = { type: 'permission_resolved', requestId: 'a', permissionType: 'tool' }
  const decisions = () => sends.filter(frame => frame.type === 'permission_response')
`

test.each(['restored', 'sent', 'uncertain'])('Android skips the %s approval and answers the next request exactly once', status => {
  runChat(approvalChat + `
    const status = ${JSON.stringify(status)}
    socket.receive({ ...request, submitting: status === 'restored' })
    const first = card()
    if (status !== 'restored') assert.equal(first.send(answer), true)
    if (status === 'uncertain') socket.receive({ ...rejected, approvalOutcome: 'uncertain' })
    socket.receive({ ...request, requestId: 'b' })
    const next = card()
    assert.equal(next.request.requestId, 'b')
    assert.deepEqual(next.position, { index: 2, total: 2 })
    assert.equal(next.ready, true)
    assert.equal(first.send(answer), false)
    assert.equal(next.send(second), true)
    assert.equal(next.send(second), false)
    assert.equal(card().request.requestId, 'a')
    assert.equal(card().ready, false)
    socket.receive(resolved)
    assert.equal(card().request.requestId, 'b')
    assert.equal(card().ready, false)
    socket.receive({ ...rejected, requestId: 'b' })
    assert.equal(card().ready, true)
    assert.equal(next.send(second), false, 'a rejection needs a fresh decision')
    assert.equal(card().send({ ...second, allowed: false }), true)
    socket.receive({ ...resolved, requestId: 'b' })
    assert.equal(card(), undefined)
    assert.deepEqual(decisions(), [...(status === 'restored' ? [] : [answer]), second, { ...second, allowed: false }])
  `, 'android')
})

test('overlapping page subscriptions retire the earlier SDK card before its own replacement arrives', () => {
  runChat(approvalChat + `
    const other = new ApprovalHandoff(host.id, route.id)
    try {
      other.beginStream()
      const first = { ...request, requestInstanceId: 'old' }
      const fresh = { ...request, requestInstanceId: 'new' }
      socket.receive(first)
      const old = card()
      old.draft.current.note = 'old note'
      assert.equal(other.observe(fresh), true)
      assert.equal(old.send({ ...answer, requestInstanceId: 'old' }), false)
      assert.equal(card().ready, false)
      assert.deepEqual(decisions(), [])
      socket.receive(fresh)
      assert.equal(card().draft.current.note, '')
      assert.equal(card().ready, true)
      assert.equal(old.send({ ...answer, requestInstanceId: 'old' }), false)
      const response = { ...answer, requestInstanceId: 'new' }
      assert.equal(card().send(response), true)
      assert.deepEqual(decisions(), [response])
    } finally {
      socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
      other.dispose()
    }
  `, 'android')
})

test('a numbered plan snapshot unlocks the current card once without repeating its decision', () => {
  runChat(approvalChat + `
    socket.receive({ type: 'connected', sessionId: route.id, inputAttemptIds: true })
    const plan = { ...request, toolName: 'ExitPlanMode', input: { plan: 'Do it' }, requestInstanceId: 'current' }
    const response = { ...answer, requestInstanceId: 'current' }
    socket.receive(plan)
    const old = card()
    assert.equal(old.send(response), true)
    const id = decisions()[0].inputAttemptId
    assert.equal(typeof id, 'string')
    socket.receive({ ...rejected, requestInstanceId: 'current', inputAttemptId: 'desktop' })
    assert.equal(card().ready, false)
    const refusal = { ...plan, rejectedInputAttemptIds: ['desktop', id] }
    socket.receive({ ...refusal, submitting: true })
    socket.receive({ ...plan, rejectedInputAttemptIds: ['desktop'] })
    assert.equal(card().ready, false)
    socket.receive(refusal)
    await enterChat()
    assert.equal(decisions().length, 1)
    assert.equal(card().submitted, false)
    assert.equal(card().ready, true)
    assert.equal(old.send(response), false)
    assert.equal(card().send({ ...response, allowed: false, denyMessage: 'adjust' }), true)
    assert.notEqual(decisions()[1].inputAttemptId, id)
    socket.receive(refusal)
    assert.equal(card().ready, false)
    assert.equal(decisions().length, 2)
    socket.receive({ ...resolved, requestInstanceId: 'current' })
  `, 'android')
})

test('a replacement SDK instance retires a card on another page and keeps the new submission locked', () => {
  runChat(approvalChat + `
    const other = new ApprovalHandoff(host.id, route.id)
    try {
      const first = { ...request, requestInstanceId: 'old' }
      const fresh = { ...request, requestInstanceId: 'new' }
      socket.receive(first)
      socket.receive({ ...request, requestId: 'b' })
      const old = card()
      other.observe(first)
      other.observe(fresh)
      assert.equal(card().request.requestId, 'b')
      assert.equal(old.send({ ...answer, requestInstanceId: 'old' }), false)
      socket.receive(fresh)
      assert.equal(card().request.requestInstanceId, 'new')
      assert.equal(card().send({ ...answer, requestInstanceId: 'old' }), false)
      const response = { ...answer, requestInstanceId: 'new' }
      assert.equal(card().send(response), true)
      socket.receive({ ...rejected, requestInstanceId: 'old' })
      assert.equal(card().request.requestId, 'b')
      assert.deepEqual(decisions(), [response])
    } finally {
      socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
      other.dispose()
    }
  `, 'android')
})

test('a late owner rejection restores the earlier request and invalidates the other card', () => {
  runChat(approvalChat + `
    socket.receive({ ...request, submitting: true })
    socket.receive({ ...request, requestId: 'b', toolName: 'AskUserQuestion' })
    const old = card()
    assert.equal(old.request.requestId, 'b')
    const activity = { type: 'ask_user_question_activity', requestId: 'b' }
    assert.equal(old.send(activity), true)
    socket.receive(rejected)
    assert.equal(old.send(activity), false)
    assert.equal(old.send(second), false)
    assert.equal(card().request.requestId, 'a')
    assert.equal(card().send(answer), true)
    assert.equal(card().request.requestId, 'b')
    assert.equal(old.send(second), false, 'returning to the same request must not reactivate an old callback')
    socket.receive({ ...request, requestId: 'b', input: { updated: true } })
    assert.equal(old.send(second), false)
    assert.equal(card().send(second), true)
    assert.deepEqual(decisions(), [answer, second])
    socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
    assert.equal(card(), undefined)
  `, 'android')
})

test('a different page can release an undelivered answer without a new chat frame', () => {
  runChat(approvalChat + `
    const sender = new ApprovalHandoff(host.id, route.id)
    try {
      socket.receive(request)
      socket.receive({ ...request, requestId: 'b' })
      sender.observe(request)
      sender.submitted(answer, 3)
      assert.equal(card().request.requestId, 'b')
      assert.equal(sender.releaseUndelivered('tool', 'a', 3, 2), true)
      assert.equal(card().request.requestId, 'a')
      assert.equal(card().send(answer), true)
      assert.deepEqual(decisions(), [answer])
    } finally {
      socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
      sender.dispose()
    }
  `, 'android')
})

test('a resolution on a second page lets Android answer the next request before the local receipt', () => {
  runChat(approvalChat + `
    const other = new ApprovalHandoff(host.id, route.id)
    try {
      socket.receive(request)
      socket.receive({ ...request, requestId: 'b' })
      const old = card()
      other.observe(request)
      other.observe(resolved)
      assert.equal(old.send(answer), false)
      assert.equal(card().request.requestId, 'b')
      assert.equal(card().send(second), true)
      socket.receive(resolved)
      assert.equal(card().ready, false)
      assert.deepEqual(decisions(), [second])
    } finally {
      socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
      other.dispose()
    }
  `, 'android')
})

test('Android requires a new card callback after the same channel resumes', () => {
  runChat(runtimeScenario + `
    const requestId = 'approval'
    channel.receive({ type: 'permission_request', requestId, toolName: 'Read', input: {} })
    const old = view('Approval')
    const answer = { type: 'permission_response', requestId, allowed: true }
    channel.options.onConnection('resuming')
    channel.options.onConnection('ready')
    assert.equal(old.send(answer), false)
    assert.equal(view('Approval').send(answer), true)
    assert.deepEqual(sends, [answer])
  `, 'android')
})

test('a desktop-only runtime card yields to a question that can be answered on Android', () => {
  runChat(approvalChat + `
    const { RuntimeToolDecision } = require(${JSON.stringify(import.meta.resolve('./RuntimeToolDecision'))})
    socket.receive({ ...request, requestId: 'runtime:turn:missing', toolName: 'RuntimeTool' })
    assert.equal(view(RuntimeToolDecision).choices, undefined)
    socket.receive({ ...request, requestId: 'b', toolName: 'AskUserQuestion' })
    assert.equal(card()?.request.requestId, 'b')
    const reply = { ...second, updatedInput: { answers: { Choice: 'Text' } } }
    assert.equal(card().send(reply), true)
    assert.equal(view(RuntimeToolDecision).request.requestId, 'runtime:turn:missing')
    assert.deepEqual(decisions(), [reply])
    socket.receive({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false })
  `, 'android')
})

test('chat blocks ambiguous team approvals and stale activity without guessing from display names', () => {
  runChat(runtimeScenario + `
    const requestId = 'same'
    const card = () => view('Approval')
    const response = { type: 'permission_response', requestId, allowed: true }
    const activity = { type: 'ask_user_question_activity', requestId }
    const request = { type: 'permission_request', requestId, toolName: 'AskUserQuestion', displayName: 'sam', input: {} }
    const first = { name: 'sam', sessionId: 'one', state: 'waiting_approval', requestIds: [requestId] }
    team.plan = { state: 'running', incarnationId: 'live' }
    team.control = { members: [first] }
    channel.receive(request)
    await flushEffects()
    const legacy = card()
    assert.equal(legacy.ready, true)
    team.control = { members: [first, { ...first, sessionId: 'two' }] }
    await flushEffects()
    assert.equal(card().ready, false)
    assert.equal(card().send(activity), false)
    assert.equal(legacy.send(response), false)
    team.control = { members: [first] }
    await flushEffects()
    assert.equal(legacy.send(activity), false, 'resolving a collision cannot revive an old callback')
    const beforeResume = card()
    channel.options.onConnection('resuming')
    channel.options.onConnection('ready')
    assert.equal(beforeResume.send(activity), false, 'reconnecting invalidates the prior card immediately')
    await flushEffects()
    assert.equal(beforeResume.send(response), false)
    assert.equal(card().ready, true)
    channel.receive({ ...request, agentId: 7 })
    await flushEffects()
    assert.equal(card().ready, false)
    assert.equal(card().send(response), false)
    channel.receive({ ...request, agentId: 'sam@alpha' })
    await flushEffects()
    const original = card()
    assert.equal(original.ready, true)
    team.control = { members: [] }
    await flushEffects()
    assert.equal(card().ownerKey, original.ownerKey, 'a delayed control snapshot for a known agent keeps the draft')
    channel.receive({ ...request, agentId: 'sam@beta', submitting: true })
    assert.equal(original.send(activity), false)
    assert.equal(card().send(response), false)
    assert.deepEqual(sends, [])
  `, 'android')
})

test('a queued team approval needs a fresh card after the same worker regains ownership', () => {
  runChat(runtimeScenario + `
    const requestId = 'second'
    const worker = { name: 'sam', sessionId: 'worker', state: 'waiting_approval', requestIds: [requestId] }
    team.plan = { state: 'running', incarnationId: 'live' }
    team.control = { members: [worker] }
    channel.receive({ type: 'permission_request', requestId: 'first', toolName: 'Read', input: {}, submitting: true })
    channel.receive({ type: 'permission_request', requestId, toolName: 'AskUserQuestion', input: {} })
    await flushEffects()
    const old = view('Approval')
    assert.deepEqual(old.position, { index: 2, total: 2 })
    assert.equal(old.ready, true)
    team.control = { members: [worker, { ...worker, sessionId: 'another' }] }
    await flushEffects()
    assert.equal(view('Approval').ready, false)
    team.control = { members: [worker] }
    await flushEffects()
    const activity = { type: 'ask_user_question_activity', requestId }
    assert.equal(old.send(activity), false)
    const current = view('Approval')
    assert.equal(current.send(activity), true)
    team.plan = { ...team.plan, incarnationId: 'replacement' }
    await flushEffects()
    const answer = { type: 'permission_response', requestId, allowed: false }
    assert.equal(current.send(answer), false)
    assert.equal(view('Approval').send(answer), true)
    assert.equal(view('Approval').ready, false)
    assert.deepEqual(sends, [activity, answer])
  `, 'android')
})

test('a restored pending tool decision waits for the owner before the Android card can answer', () => {
  runChat(runtimeScenario + `
    const requestId = 'restored'
    const card = () => find(render(), 'Approval')?.props
    const response = { type: 'permission_response', requestId, allowed: true }
    channel.receive({ type: 'permission_request', requestId, toolName: 'Read', input: {}, submitting: true })
    assert.equal(card().ready, false)
    assert.equal(card().send(response), false)
    assert.deepEqual(sends, [])
    channel.receive({ type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'retry', requestId,
      permissionType: 'tool', approvalOutcome: 'rejected' })
    assert.equal(card().ready, true)
    assert.equal(card().send(response), true)
    channel.receive({ type: 'permission_resolved', requestId, permissionType: 'tool' })
    assert.equal(card(), undefined)
    assert.deepEqual(sends, [response])
  `, 'android')
})

test('runtime questions use the answer form, require matching options and retire when another client responds', () => {
  runChat(runtimeScenario + `
    const { decisionResponse } = require(${JSON.stringify(import.meta.resolve('../approvalData'))})
    const { notificationPermissionResponse } = require(${JSON.stringify(import.meta.resolve('../../core/chatActions'))})
    const requestId = 'runtime:' + runtime.turnId + ':answer'
    const input = { questions: [{ question: 'Where?', multiSelect: false, options: [{ label: 'Local' }] }] }
    const request = { type: 'permission_request', toolName: 'AskUserQuestion', requestId, input }
    const offer = { kind: 'approval.requested', requestId: 'answer', approval: {
      title: 'Choose', kind: 'user-input', options: [
        { id: 'accept', label: 'Submit', effect: 'allow-once' },
        { id: 'decline', label: 'Decline', effect: 'deny' },
      ],
    } }
    event(offer)
    channel.receive(request)
    const form = find(render(), 'Approval')?.props
    assert.ok(form?.ready, 'a runtime AskUserQuestion must open the existing form')
    assert.deepEqual(form.request.input, input)
    assert.equal(notificationPermissionResponse(channel.state, 'allow', requestId), null)
    assert.equal(notificationPermissionResponse(channel.state, 'deny', requestId), null)
    const reply = decisionResponse({ ...request, allowed: true, answers: { 'Where?': 'Local' } })
    assert.equal(form.send({ type: 'permission_response', requestId, allowed: true }), false)
    assert.equal(form.send({ ...reply, rule: 'always' }), false)
    assert.equal(form.send(reply), true)
    assert.deepEqual(sends, [{ type: 'permission_response', requestId, allowed: true,
      updatedInput: { ...input, answers: { 'Where?': 'Local' } } }])
    channel.receive({ type: 'permission_resolved', permissionType: 'tool', requestId })
    assert.equal(form.send(reply), false)
    assert.ok(composer())
    event({ ...offer, requestId: 'second', approval: { ...offer.approval, kind: 'tool' } })
    channel.receive({ ...request, requestId: 'runtime:' + runtime.turnId + ':second' })
    assert.ok(!find(render(), 'Approval')?.props.ready)
    assert.equal(sends.length, 1)
  `)
})

test('a projected edit displays the supplied diff, offers only the negotiated rule and ignores an old card after withdrawal', () => {
  runChat(runtimeScenario + `
    const { RuntimeToolDecision } = require(${JSON.stringify(import.meta.resolve('./RuntimeToolDecision'))})
    const requestId = 'runtime:' + runtime.turnId + ':edit'
    const label = 'Authorise these edits'
    const request = { type: 'permission_request', requestId, toolName: 'Edit', allowAlwaysLabel: label,
      input: { file_path: 'file.ts', old_string: 'old', new_string: 'new' } }
    event({ kind: 'approval.requested', requestId: 'edit', approval: { title: 'Edit file', kind: 'tool', options: [
      { id: 'once', label: 'OK', effect: 'allow-once' }, { id: 'always', label, effect: 'allow-always' },
      { id: 'no', label: 'No', effect: 'deny' },
    ] } })
    channel.receive(request)
    const draw = () => RuntimeToolDecision(view(RuntimeToolDecision))
    const row = draw()
    assert.match(JSON.stringify(row), /file.ts/)
    assert.deepEqual(find(row, 'DiffView').props.lines.map(line => line.text), ['old', 'new'])
    const always = row.props.children.flat(Infinity).find(child => child?.props?.title === label)
    assert.ok(always)
    channel.receive({ ...request, allowAlwaysLabel: null })
    always.props.onPress()
    assert.equal(sends.length, 0)
    assert.doesNotMatch(JSON.stringify(draw()), /Authorise these edits/)
    channel.receive(request)
    view(RuntimeToolDecision).respond('always')
    assert.deepEqual(sends, [{ type: 'permission_response', requestId, allowed: true, rule: 'always' }])
    channel.receive({ type: 'permission_resolved', requestId, permissionType: 'tool' })
    always.props.onPress()
    assert.equal(sends.length, 1)
  `)
})

test('the Android runtime header and action follow the second approval until the first one resolves', () => {
  runChat(runtimeScenario + `
    const { RuntimeToolDecision } = require(${JSON.stringify(import.meta.resolve('./RuntimeToolDecision'))})
    const first = { type: 'permission_request', toolName: 'Read', requestId: 'first', input: {}, submitting: true }
    channel.receive(first)
    const requestId = 'runtime:' + runtime.turnId + ':next'
    event({ kind: 'approval.requested', requestId: 'next', approval: {
      title: 'Apply patch', kind: 'tool', options: [{ id: 'yes', label: 'Once', effect: 'allow-once' }],
    } })
    channel.receive({ type: 'permission_request', toolName: 'RuntimeTool', requestId, input: {} })
    const draw = () => RuntimeToolDecision(view(RuntimeToolDecision))
    const header = () => find(draw(), 'Text').props.children.join('')
    assert.equal(header(), '工具审批 · 2 / 2')
    const accept = find(draw(), 'Button').props.onPress
    accept()
    accept()
    assert.equal(view('Approval').request.requestId, 'first')
    channel.receive({ type: 'permission_resolved', permissionType: 'tool', requestId: 'first' })
    assert.equal(header(), '工具审批')
    assert.ok(view(RuntimeToolDecision).waiting)
    assert.deepEqual(sends, [{ type: 'permission_response', requestId, allowed: true }])
  `, 'android')
})

test('the runtime card sends only one-shot decisions, unlocks on rejection, and retires old callbacks', () => {
  runChat(runtimeScenario + `
    const { RuntimeToolDecision } = require(${JSON.stringify(import.meta.resolve('./RuntimeToolDecision'))})
    const requestId = 'runtime:' + runtime.turnId + ':native'
    event({ kind: 'approval.requested', requestId: 'native', approval: {
      title: 'Apply patch', kind: 'tool', options: [
        { id: 'yes', label: 'Once', effect: 'allow-once' },
        { id: 'always', label: 'Always', effect: 'allow-always' },
        { id: 'no', label: 'No', effect: 'deny' },
      ],
    } })
    channel.receive({ type: 'permission_request', toolName: 'RuntimeTool', requestId, input: {}, description: 'Apply patch' })
    const card = () => view(RuntimeToolDecision)
    const decide = card().respond
    decide('allow')
    assert.deepEqual(sends, [{ type: 'permission_response', requestId, allowed: true }])
    assert.ok(card().waiting)
    const failure = { type: 'error', requestId, permissionType: 'tool', message: 'Sync', code: 'RUNTIME_APPROVAL_SYNC_REQUIRED' }
    channel.receive({ ...failure, approvalOutcome: 'rejected' })
    assert.ok(!card().waiting)
    card().respond('deny')
    assert.deepEqual(sends[1], { type: 'permission_response', requestId, allowed: false })
    channel.receive({ ...failure, approvalOutcome: 'uncertain' })
    assert.ok(card().waiting)
    channel.receive({ type: 'permission_resolved', permissionType: 'tool', requestId })
    decide('allow')
    assert.equal(sends.length, 2)
    assert.ok(composer())
  `, 'android')
})

const forkFixture = `
  const requests = [], visits = []
  require('expo-router').router.push = location => visits.push(location)
  client = {
    host,
    async get() { return { id: route.id, title: 'Fixture' } },
    post(path, body, options) {
      return new Promise((resolve, reject) => requests.push({ path, body, signal: options?.signal, resolve, reject }))
    },
  }
  const [question, reply] = chat.normalizeHistory([
    { id: 'question', type: 'user', content: 'hello', timestamp: '' },
    { id: 'reply', type: 'assistant', content: 'answer', timestamp: '' },
  ])
  const receipt = { sourceSessionId: route.id, targetMessageId: 'question', sessionId: 'child' }
  const menu = () => view('MessageMenu')
  function show(item) {
    const list = view('FlatList')
    const row = list.data.find(row => row.item === item)
    list.renderItem({ item: row }).props.onLongPress(item, {})
    return menu()
  }
  function history(next) {
    items = next
    channel.options.onState(channel.state = { ...channel.state, items })
  }
  const action = () => menu().actions.find(item => item.key === 'fork')
  await enterChat()
  const releases = focuses.map(start => start())
  history([question, reply])
`

test('native fork requires an answer to this question and checks the running transport again on press', () => {
  runChat(forkFixture + `
    history([question])
    show(question).onAction('fork')
    assert.equal(requests.length, 0)
    assert.equal(action().disabled, true)
    history([question, reply])
    const press = show(question).onAction
    assert.equal(action().disabled, false)
    running = true
    channel.receive({ type: 'status', state: 'thinking' })
    press('fork')
    assert.equal(action().disabled, true)
    assert.equal(requests.length, 0)
    running = false
    channel.receive({ type: 'status', state: 'idle' })
    history([question, reply])
    const beforeChange = show(question).onAction
    history([question])
    beforeChange('fork')
    assert.equal(requests.length, 0)
    assert.deepEqual(sends, [])
  `)
})

test('native fork posts the selected cutoff only once and accepts a standalone historical assistant', () => {
  runChat(forkFixture + `
    const press = show(question).onAction
    press('fork')
    press('fork')
    assert.equal(requests.length, 1)
    assert.equal(action().busy, true)
    assert.equal(requests[0].path, '/api/sessions/computer-lifecycle/branch')
    assert.deepEqual(requests[0].body, { targetMessageId: question.sourceMessageId })
    requests[0].resolve(receipt)
    await Bun.sleep(0)
    press('fork')
    assert.equal(requests.length, 1)
    assert.deepEqual(visits, [{ pathname: '/chat/[id]', params: { id: 'child', host: host.id } }])
    history([reply])
    show(reply).onAction('fork')
    assert.deepEqual(requests[1].body, { targetMessageId: reply.sourceMessageId })
    requests[1].resolve({ sessionId: 'legacy-child' })
    await Bun.sleep(0)
    assert.equal(visits[1].params.id, 'legacy-child')
    assert.deepEqual(sends, [])
  `)
})

test('native fork accepts a completed reply without its own UUID but idle alone cannot confirm partial output', () => {
  runChat(forkFixture + `
    for (const complete of [false, true]) {
      history([question])
      channel.receive({ type: 'content_start', blockType: 'text' })
      channel.receive({ type: 'content_delta', text: 'reply without a UUID' })
      if (complete) channel.receive({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
      else channel.receive({ type: 'status', state: 'idle' })
      items = channel.state.items
      show(items[1])
      assert.equal(action().disabled, true)
      show(question).onAction('fork')
      assert.equal(requests.length, complete ? 1 : 0)
    }
    assert.deepEqual(requests[0].body, { targetMessageId: 'question' })
    requests[0].resolve(receipt)
    await Bun.sleep(0)
    assert.equal(visits.length, 1)
  `)
})

test('native fork rechecks execution, pending decisions and the current menu before any write', () => {
  runChat(forkFixture + `
    const initial = channel.state
    for (const patch of [{ turnActive: true }, { activeTextId: 'streaming' }, { activeToolId: 'running' },
      { permissions: [{}] }, { computerUsePermissions: [{}] },
      { backgroundTaskIds: ['running'] }, { configPending: true }, { antigravity: { state: 'active' } }]) {
      const press = show(question).onAction
      channel.state = { ...initial, ...patch }
      press('fork')
      assert.equal(requests.length, 0)
      channel.state = initial
    }
    const closed = show(question)
    closed.onClose()
    closed.onAction('fork')
    const old = show(reply).onAction
    app.registry.selectedId = 'other'
    await flushEffects()
    old('fork')
    assert.equal(requests.length, 0)
    assert.deepEqual(sends, [])
  `)
})

test.each(['selection', 'client', 'reconnect', 'blur'])('native fork retires old buttons and late results after %s changes', change => {
  runChat(forkFixture + `
    const old = show(question).onAction
    old('fork')
    const change = ${JSON.stringify(change)}
    if (change === 'selection') {
      app.registry.selectedId = 'other'
      await flushEffects()
      app.registry.selectedId = host.id
    } else if (change === 'client') {
      client = { ...client }
    } else if (change === 'reconnect') {
      channel.options.onConnection('reconnecting')
      channel.options.onConnection('ready')
    } else {
      releases.forEach(release => release?.())
      focuses.forEach(start => start())
    }
    await enterChat()
    history([question, reply])
    assert.equal(requests[0].signal.aborted, true)
    old('fork')
    assert.equal(requests.length, 1)
    assert.equal(menu().item, null)
    const fresh = show(reply).onAction
    fresh('fork')
    assert.equal(requests.length, 2)
    if (change === 'client') requests[0].reject(new Error('old connection error'))
    else requests[0].resolve(receipt)
    await Bun.sleep(0)
    assert.deepEqual(visits, [])
    assert.equal(find(composer().above, 'InlineError'), undefined)
    assert.equal(menu().item, reply)
    assert.equal(action().busy, true)
    requests[1].resolve({ ...receipt, targetMessageId: 'reply', sessionId: 'current-child' })
    await Bun.sleep(0)
    assert.deepEqual(visits.map(visit => visit.params.id), ['current-child'])
    assert.equal(requests.length, 2)
    assert.deepEqual(sends, [])
  `)
})

test('native fork never replays an uncertain request or opens a mismatched child', () => {
  runChat(forkFixture + `
    const results = [null, { ...receipt, sourceSessionId: 'other' }, { ...receipt, targetMessageId: 'other' },
      { ...receipt, sessionId: route.id }, { ...receipt, sessionId: '' }]
    for (const [index, result] of results.entries()) {
      const press = show(question).onAction
      press('fork')
      if (result) requests[index].resolve(result)
      else requests[index].reject(new ApiError('timeout', 0, 'TIMEOUT'))
      await Bun.sleep(0)
      press('fork')
      assert.equal(requests.length, index + 1)
      assert.match(find(composer().above, 'InlineError').props.text, result ? /分叉回执/ : /timeout/)
      assert.deepEqual(visits, [])
    }
    assert.deepEqual(sends, [])
  `)
})

function editFixture(teamRequest = false, teamsEnabled = true, previewToken?: string) {
  return `
  host.auth = 'remote'
  const writes = [], previews = []
  const references = ${teamRequest} ? [{ sessionId: 'source' }] : undefined
  const originalText = buildComposerMessage('original', [], ${teamRequest}, references).content
  const target = { targetUserMessageId: 'user-1' }
  const result = { target, conversation: { messagesRemoved: 2, removedMessageIds: ['user-1', 'reply'] }, mode: 'conversation' }
  let execute = async () => result
  client = {
    host,
    async get(path) {
      if (path === '/api/settings/user') return { agentTeamsEnabled: ${teamsEnabled} }
      return { id: 'computer-lifecycle', title: 'Fixture' }
    },
    async post(path, body) {
      if (body.dryRun) {
        previews.push(body)
        return { ...result, previewToken: ${JSON.stringify(previewToken)} }
      }
      writes.push({ path, body })
      return execute()
    },
  }
  items = [{ id: 'user-1:0', sourceMessageId: 'user-1', type: 'user', text: originalText, editableText: originalText, sessionReferences: references }]
  await flushEffects()
  focuses.forEach(start => start())
  channel.state = { ...channel.state, items }
  const box = composer()
  box.onDraft('unrelated draft')
  box.onAttachments([{ id: 'file', type: 'file', name: 'notes', bytes: 1 }])
  box.onReferences([computerUseReference])
  const list = view('FlatList')
  list.renderItem({ item: list.data[0] }).props.onLongPress(items[0], {})
  view('MessageMenu').onAction('edit')
  await Bun.sleep(0)
  if (references) await flushEffects()
  const editor = () => view('EditResendSheet')
  assert.equal(editor().visible, true)
  assert.equal(editor().value, 'original')
  assert.deepEqual(previews, [{ ...target, expectedContent: originalText, mode: 'conversation', dryRun: true }])
  function checkDraft() {
    assert.equal(composer().draft, 'unrelated draft')
    assert.equal(composer().attachments[0].id, 'file')
    assert.equal(composer().references[0].id, 'computer-use')
  }
`
}

const editScenario = editFixture()

const mutationSetup = networkClock + `
  initialConnection = 'connecting'
  host.url = 'http://192.168.1.10:3457'
  route.id = '5c48c5e4-a8e3-4087-aecc-0d07649272e1'
  const key = host.id + ':' + route.id
  const writes = []
  const pending = Promise.withResolvers()
  const receipt = { target: { targetUserMessageId: 'turn' }, mode: 'conversation',
    conversation: { messagesRemoved: 1, removedMessageIds: ['turn'] } }
  let history = [{ id: 'turn', type: 'user', timestamp: '', content: 'original' }]
  let historyUnavailable = false
  client = {
    host, sameConnection(other) { return this === other },
    async get(path) {
      if (path === '/api/providers') return { activeId: null, providers: [] }
      return path.endsWith('/turn-checkpoints') ? { checkpoints: [] } : { id: route.id }
    },
    async history() {
      if (historyUnavailable) throw new ApiError('history down', 503)
      return { messages: history }
    },
    async post(path, body) {
      if (body.dryRun) return receipt
      writes.push(path)
      return pending.promise
    },
    async delete(path) { writes.push(path); return pending.promise },
  }
  const { createResumableSocketHandler, parseResumeRequest } = require('../src/server/ws/resumableStreams')
  const sockets = [], executed = []
  let socket, streamId = 0
  const server = createResumableSocketHandler({
    open(session) {
      session.send(JSON.stringify({ type: 'connected', sessionId: route.id }))
      session.send(JSON.stringify({ type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false }))
      session.send(JSON.stringify({ type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] }))
    },
    message(_, data) {
      const frame = JSON.parse(data)
      if (frame.type === 'user_message') executed.push(frame.content)
    },
  }, { epoch: 'host' })
  createTransport = options => new RealTransport({
    ...options, clock: () => clock.now,
    newStreamId: () => String(++streamId).padStart(22, 's'),
    socketFactory({ url }) {
      const params = new URL(url).searchParams
      const frames = []
      const peer = {
        data: { channel: 'client', sessionId: route.id, resume: parseResumeRequest(params) },
        send(data) { frames.push(JSON.parse(data)); return data.length },
        close() {},
      }
      socket = {
        params, frames, readyState: 1,
        attach() {
          server.open(peer)
          const attached = frames.shift()
          assert.equal(attached.type, 'stream_attached')
          assert.equal(attached.stream, params.get('stream'))
          return attached
        },
        close() { this.readyState = 3; server.close(peer, 1001, 'closed') },
        send(data) {
          sends.push(JSON.parse(data))
          if (!this.lost) server.message(peer, data)
        },
        accept(frame) { server.message(peer, JSON.stringify(frame)) },
        receive(frame) { this.onmessage({ data: JSON.stringify(frame) }) },
      }
      sockets.push(socket)
      return socket
    },
  })
  const messages = () => sends.filter(frame => frame.type === 'user_message')
  const queued = () => find(composer().above, 'QueuedMessages')?.props
  const editor = () => view('EditResendSheet')
  const complete = () => socket.receive({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
  async function sync() {
    await flushEffects()
    assert.equal(socket.params.has('epoch'), false)
    const attached = socket.attach()
    assert.equal(attached.resumed, false)
    socket.onopen()
    socket.receive(attached)
    for (const frame of socket.frames.splice(0)) socket.receive(frame)
    await enterChat()
    // A fresh legacy stream resolves the active provider before a pending edit can leave.
    await flushEffects()
    assert.equal(channel.connection, 'ready')
  }
`

const mountMutationSession = `
  await sync()
  const releases = focuses.map(start => start())
  const blur = () => releases.splice(0).forEach(release => release?.())
  const focus = () => releases.push(...focuses.map(start => start()))
  const { beginSessionMutation, takeSessionStale } = require('./src/core/sessionStale')
`

const mutationSession = mutationSetup + mountMutationSession

test('从聊天活动面板点入成员详情时携带选中执行，旧成员保留原路由', () => {
  runChat(mutationSession + `
    const visits = []
    require('expo-router').router.push = next => visits.push(next)
    const open = view('ActivitySheet').onOpenMember
    const board = { incarnationId: 'run' }
    open(board, { id: 'qa', sessionId: 'child' })
    open(board, { id: 'legacy' })
    const params = { host: host.id, id: route.id, incarnationId: 'run' }
    assert.deepEqual(visits, [
      { pathname: '/member', params: { ...params, agent: 'qa', memberSessionId: 'child' } },
      { pathname: '/member', params: { ...params, agent: 'legacy' } },
    ])
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

const interruptedTeam = mutationSession + `
  team.plan = { state: 'interrupted', planId: 'p', incarnationId: 'run', teamName: 'Board', revision: 4, sessionId: route.id }
  const teamCard = () => find(composer().above, 'TeamPlanCard').props
  const recovery = () => teamCard().workspace
  assert.equal(teamCard().hostId, host.id)
  assert.equal(recovery(), undefined)
  app.workspaceAvailable = true
  await flushEffects()
  const original = recovery()
  assert.equal(original?.client, client)
  assert.equal(original.sessionId, route.id)
  assert.equal(original.isCurrent(), true)
  assert.equal(recovery(), original)
`

test('中断团队交接保留原生草稿、材料和仍在聊天页的待提交队列', () => {
  runChat(interruptedTeam + `
    composer().onDraft('草稿')
    assert.equal(original.isCurrent(), false)
    assert.equal(recovery(), undefined)
    assert.equal(drafts.get(key), '草稿')
    composer().onDraft('')
    composer().onReferences([computerUseReference])
    assert.equal(recovery(), undefined)
    composer().onReferences([])
    composer().onAttachments([{ type: 'file', id: 'f', name: 'f.txt', bytes: 1 }])
    assert.equal(recovery(), undefined)
    composer().onAttachments([])
    await flushEffects()
    assert.equal(recovery().isCurrent(), true)
    assert.equal(original.isCurrent(), false)
    socket.receive({ type: 'status', state: 'thinking' })
    composer().onDraft('Q')
    assert.equal(composer().onSend(), true)
    assert.equal(drafts.has(key), false)
    assert.equal(recovery(), undefined)
    assert.deepEqual(queued().items.map(item => item.text), ['Q'])
    assert.deepEqual(messages(), [])
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

test('中断团队交接在失焦、设备切换和同号连接重建后拒绝旧点击', () => {
  runChat(interruptedTeam + `
    blur()
    assert.equal(original.isCurrent(), false)
    focus()
    await flushEffects()
    assert.equal(original.isCurrent(), false)
    const refocused = recovery()
    assert.equal(refocused.isCurrent(), true)
    app.registry = { ...app.registry }
    await flushEffects()
    assert.equal(refocused.isCurrent(), false)
    const reselected = recovery()
    assert.equal(reselected.isCurrent(), true)
    app.registry.selectedId = 'other'
    await flushEffects()
    assert.equal(recovery(), undefined)
    app.registry.selectedId = host.id
    await flushEffects()
    assert.equal(reselected.isCurrent(), false)
    const previous = recovery()
    app.registry = { ...app.registry, hosts: [{ ...host }] }
    await flushEffects()
    assert.equal(previous.isCurrent(), false)
    assert.equal(recovery(), undefined)
    app.registry.hosts = [host]
    await flushEffects()
    const beforeChange = recovery()
    assert.equal(beforeChange.isCurrent(), true)
    client = { ...client }
    await sync()
    blur()
    focus()
    await flushEffects()
    assert.equal(beforeChange.isCurrent(), false)
    assert.equal(recovery().client, client)
    assert.equal(recovery().isCurrent(), true)
    host.auth = 'remote'
    await flushEffects()
    assert.equal(recovery(), undefined)
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

test.each(['changed', 'deleted'])('回退或删除中同步撤销中断团队交接，旧点击不能跨过 %s', outcome => {
  runChat(interruptedTeam + `
    const finish = beginSessionMutation(client, route.id)
    assert.equal(original.isCurrent(), false)
    assert.equal(recovery(), undefined)
    finish(${JSON.stringify(outcome)})
    assert.equal(original.isCurrent(), false)
    assert.equal(recovery(), undefined)
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

test('中断团队点击不能越过本页删除确认或待确认的发送', () => {
  runChat(interruptedTeam + `
    view('ActionMenu').items.find(item => item?.key === 'delete').onPress()
    assert.equal(original.isCurrent(), false)
    assert.equal(recovery(), undefined)
    await flushEffects()
    view('ConfirmSheet').onClose()
    await flushEffects()
    const current = recovery()
    assert.equal(current.isCurrent(), true)
    assert.equal(original.isCurrent(), false)
    socket.lost = true
    composer().onDraft('pending')
    assert.equal(composer().onSend(), true)
    assert.equal(current.isCurrent(), false)
    assert.equal(recovery(), undefined)
    // 回合错误可以清掉 pending 气泡，发送仍在等确认。
    socket.receive({ type: 'error', code: 'CLI_ERROR', message: 'failed turn' })
    const unconfirmed = channel.state.items.find(item => item.text === 'pending')
    assert.equal(unconfirmed.pending, false)
    assert.equal(unconfirmed.delivery, 'pending')
    assert.equal(recovery(), undefined)
    assert.equal(messages().length, 1)
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

const coveredStream = mutationSession + `
  const material = { type: 'file', id: 'old', name: 'old.txt', data: 'YQ==', bytes: 1 }
  socket.lost = true
  composer().onDraft('old input')
  composer().onAttachments([material])
  assert.equal(composer().onSend(), true)
  assert.equal(messages()[0].cseq, 1)
  composer().onDraft('queued')
  composer().onAttachments([{ ...material, id: 'queued', name: 'queued.txt' }])
  assert.equal(composer().onSend(), true)
  composer().onDraft('new draft')
  composer().onReferences([computerUseReference])
  blur()
  const checkDraft = () => {
    assert.equal(composer().draft, 'queued\\n\\nnew draft')
    assert.equal(composer().attachments[0].name, 'queued.txt')
    assert.deepEqual(composer().references, [computerUseReference])
    assert.equal(queued(), undefined)
  }
  checkDraft()
  function reconnect() {
    socket.onclose({ code: 1001 })
    clock.advance(500)
    assert.equal(socket.params.get('epoch'), 'host')
    const attached = socket.attach()
    assert.equal(attached.resumed, true)
    assert.equal(attached.cack, 0)
    socket.onopen()
    const receive = socket.onmessage
    return () => receive({ data: JSON.stringify(attached) })
  }
`

test.each(['pending', 'changed', 'deleted'])('a covered native stream discards an old resume during %s', outcome => {
  runChat(coveredStream + `
    const outcome = ${JSON.stringify(outcome)}
    const resume = reconnect()
    const previous = channel
    const finish = beginSessionMutation(client, route.id)
    if (outcome !== 'pending') {
      finish(outcome)
      // Another route can take the shared marker before this page regains focus.
      takeSessionStale(host.id, route.id, client)
    }
    resume()
    previous.resume(undefined, true)
    clock.advance(500)
    await flushEffects()
    assert.deepEqual(messages().map(frame => frame.content), ['old input'])
    assert.deepEqual(executed, [])
    assert.equal(previous.connection, 'offline')
    assert.equal(sockets.length, 2)
    assert.equal(backs, 0)
    focus()
    if (outcome === 'pending') {
      await flushEffects()
      assert.equal(sockets.length, 2)
      finish()
    }
    if (outcome === 'deleted') {
      assert.equal(backs, 1)
      assert.equal(sockets.length, 2)
    } else {
      await sync()
      assert.notEqual(socket.params.get('stream'), sockets[0].params.get('stream'))
      const old = view('FlatList').data.find(row => row.item?.text === 'old input')?.item
      assert.equal(old?.delivery, 'uncertain')
      assert.equal(old.attachments[0].name, 'old.txt')
      checkDraft()
      blur()
      focus()
      await enterChat()
      assert.equal(sockets.length, 3)
      assert.equal(messages().length, 1)
    }
    blur()
  `, 'android')
})

test('a covered native stream keeps ordinary retry for unrelated sessions, hosts and connections', () => {
  runChat(coveredStream + `
    const resume = reconnect()
    beginSessionMutation(client, 'other')()
    beginSessionMutation({ ...client, host: { ...host, id: 'other' } }, route.id)('deleted')
    beginSessionMutation({ ...client }, route.id)()
    resume()
    assert.equal(messages().length, 1, 'replay waits for the provider directory')
    await Bun.sleep(0)
    assert.deepEqual(messages(), [messages()[0], messages()[0]])
    assert.deepEqual(executed, ['old input'])
    assert.equal(channel.connection, 'ready')
    checkDraft()
    focus()
    await enterChat()
    assert.equal(sockets.length, 2)
    blur()
  `, 'android')
})

test('a replacement native binding ignores the covered stream and a late delete receipt', () => {
  runChat(coveredStream + `
    const remove = beginSessionMutation(client, route.id)
    client = { ...client }
    await sync()
    focus()
    composer().onDraft('new connection')
    const replacement = socket
    remove('deleted')
    await enterChat()
    assert.equal(socket, replacement)
    assert.equal(replacement.readyState, 1)
    assert.equal(backs, 0)
    assert.equal(composer().draft, 'new connection')
    assert.equal(view('FlatList').data.some(row => row.item?.text === 'old input'), false)
    assert.equal(messages().length, 1)
    blur()
  `, 'android')
})

test.each(['empty', 'newer'])('retiring a covered first submission respects the %s draft slot', slot => {
  runChat(mutationSession + `
    blur()
    leaveChat()
    history = []
    const first = { type: 'image', id: 'first', name: 'first.png', mimeType: 'image/png', data: 'YQ==', bytes: 1 }
    putPendingTask(host.id, route.id, { content: 'first', attachments: [first] })
    await sync()
    focus()
    assert.equal(messages().length, 1)
    assert.equal(composer().draft, '')
    blur()
    const { parkedComposer, saveComposerDraft } = require('./src/ui/chat/queue')
    const newer = ${slot === 'newer'}
    const replacement = { ...first, id: 'second', name: 'second.png' }
    if (newer) saveComposerDraft(key, { draft: 'fresh', attachments: [replacement], team: false }, drafts)
    beginSessionMutation(client, route.id)()
    focus()
    await sync()
    assert.equal(drafts.get(key), newer ? 'fresh' : 'first')
    assert.deepEqual(parkedComposer(key).attachments, [newer ? replacement : first])
    const old = view('FlatList').data.find(row => row.item?.text === 'first')
    assert.equal(old?.item.delivery, newer ? 'uncertain' : undefined)
    assert.equal(messages().length, 1)
    blur()
  `, 'android')
})

test.each(['edit', 'delete', 'delete 503'])('a second native chat retires the covered socket before %s', action => {
  runChat(coveredStream + `
    const action = ${JSON.stringify(action)}
    socket.onclose({ code: 1001 })
    const hidden = { slots, mountedEffects, channel }
    slots = []
    mountedEffects = []
    await sync()
    focus()
    checkDraft()
    const writer = socket
    if (action === 'edit') {
      const list = view('FlatList')
      const original = channel.state.items[0]
      list.renderItem({ item: list.data.find(row => row.item === original) }).props.onLongPress(original, {})
      view('MessageMenu').onAction('edit')
      await Bun.sleep(0)
      editor().onChange('replacement')
      editor().onConfirm()
    } else {
      view('ActionMenu').items.find(item => item?.key === 'delete').onPress()
      view('ConfirmSheet').onConfirm()
    }
    assert.equal(writes.length, 1)
    assert.equal(writer.readyState, 3)
    clock.advance(500)
    assert.equal(hidden.channel.connection, 'offline')
    assert.equal(sockets.length, 2)
    if (action === 'delete 503') pending.reject(new ApiError('unknown receipt', 503))
    else {
      history = []
      pending.resolve(action === 'edit' ? receipt : { ok: true })
    }
    await Bun.sleep(0)
    if (action !== 'delete') {
      await sync()
      checkDraft()
      if (action === 'edit') complete()
      composer().onDraft('a newer draft')
    }
    blur()
    for (const effect of mountedEffects) effect.cleanup?.()
    ;({ slots, mountedEffects, channel } = hidden)
    render()
    focus()
    if (action === 'delete') {
      assert.equal(backs, 2)
      assert.equal(sockets.length, 2)
      assert.equal(drafts.has(key), false)
    } else {
      await sync()
      assert.equal(sockets.length, 4)
      assert.equal(drafts.get(key), 'a newer draft')
    }
    assert.deepEqual(messages().map(frame => frame.content), action === 'edit' ? ['old input', 'replacement'] : ['old input'])
    assert.deepEqual(executed, action === 'edit' ? ['replacement'] : [])
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test.each(['ack', 'confirmed'])('retiring a native stream keeps only uncertain material after %s', receipt => {
  runChat(coveredStream + `
    const confirmed = ${receipt === 'confirmed'}
    socket.accept(messages()[0])
    const ack = socket.frames.shift()
    assert.deepEqual(ack, { type: 'command_ack', cseq: 1 })
    socket.receive(ack)
    if (confirmed) socket.receive({ type: 'user_message_replay', messageUuid: 'saved', content: 'old input' })
    channel.migrate()
    const attached = socket.attach()
    assert.equal(attached.resumed, true)
    assert.equal(attached.cack, 1)
    const migrating = socket.onmessage
    beginSessionMutation(client, route.id)()
    migrating({ data: JSON.stringify(attached) })
    history = []
    focus()
    await sync()
    const old = view('FlatList').data.filter(row => row.item?.text === 'old input')
    assert.deepEqual(old.map(row => row.item.delivery), confirmed ? [] : ['uncertain'])
    assert.equal(messages().length, 1)
    assert.deepEqual(executed, ['old input'])
    checkDraft()
    assert.equal(composer().onSend(), true)
    socket.receive({ seq: 4, type: 'user_message_replay', content: messages()[1].content, messageUuid: 'new' })
    composer().onDraft('new tail')
    assert.equal(composer().onSend(), true)
    complete()
    await enterChat()
    assert.equal(messages().length, 3)
    assert.equal(messages()[2].content, 'new tail')
    blur()
  `, 'android')
})

test.each(['own', 'other'])('a fresh native history reconciles an announced input only with the %s turn', source => {
  runChat(mutationSession + `
    composer().onDraft('same text')
    assert.equal(composer().onSend(), true)
    socket.receive({ type: 'status', seq: 4, state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'own' })
    const finish = beginSessionMutation(client, route.id)
    history = [{ type: 'user', id: '${source}', timestamp: '', content: 'same text' }]
    finish()
    await sync()
    const matching = view('FlatList').data.filter(row => row.item?.text === 'same text')
    assert.equal(matching.length, ${source === 'own' ? 1 : 2})
    assert.equal(matching.filter(row => row.item?.delivery === 'uncertain').length, ${source === 'own' ? 0 : 1})
    assert.equal(messages().length, 1)
    blur()
  `, 'android')
})

const mutationComposer = `
  socket.receive({ type: 'status', state: 'thinking' })
  const file = { type: 'file', id: 'queued', name: 'q.txt', data: 'YQ==', bytes: 1 }
  composer().onDraft('Q')
  composer().onAttachments([file])
  assert.equal(composer().onSend(), true)
  composer().onDraft('D')
  composer().onAttachments([{ ...file, id: 'draft', name: 'd.txt' }])
  composer().onReferences([computerUseReference])
  await flushEffects()
  const checkDraft = () => {
    assert.equal(composer().draft, 'D')
    assert.deepEqual(composer().attachments.map(item => item.name), ['d.txt'])
    assert.deepEqual(composer().references.map(item => item.id), ['computer-use'])
    assert.equal(queued().items[0].text, 'Q')
    assert.deepEqual(queued().items[0].attachments, [file])
  }
  const checkRecovery = () => {
    assert.deepEqual(messages(), [])
    checkDraft()
    assert.deepEqual(queued().items.map(item => item.text), ['Q', 'E'])
    assert.ok(queued().paused)
  }
  function confirmDelete() {
    view('ActionMenu').items.find(item => item?.key === 'delete').onPress()
    const sheet = view('ConfirmSheet')
    assert.equal(sheet.visible, true)
    assert.equal(sheet.confirmLabel, '删除')
    sheet.onConfirm()
    return sheet.onConfirm
  }
  async function openEdit() {
    socket.receive({ type: 'error', code: 'CLI_ERROR', message: 'failed turn' })
    complete()
    await flushEffects()
    assert.ok(queued().paused)
    const list = view('FlatList')
    const original = channel.state.items[0]
    list.renderItem({ item: list.data.find(row => row.item === original) }).props.onLongPress(original, {})
    view('MessageMenu').onAction('edit')
    await Bun.sleep(0)
  }
  async function edit() {
    await openEdit()
    assert.equal(editor().visible, true)
    editor().onChange('E')
    const confirm = editor().onConfirm
    confirm()
    confirm()
    assert.deepEqual(writes, ['/api/sessions/' + route.id + '/rewind'])
  }
`

const mutationChat = mutationSession + mutationComposer

const materialSetup = mutationSetup + `
  const raw = '@"/uploads/first/same.txt" @"/uploads/second/same.txt" Compare'
  const metadata = '[Image: source: /uploads/session/shot.png]'
  const expectedContent = raw + '\\n' + metadata
  const picture = { type: 'image', source: { type: 'base64', data: 'Yw==', media_type: 'image/png' } }
  const record = { ...history[0], content: [{ type: 'text', text: raw }, picture, { type: 'text', text: metadata }] }
  history = [record]
  const previewToken = 'v1.conversation.' + 'a'.repeat(64) + '.' + 'b'.repeat(64)
  receipt.target = { ...receipt.target, userMessageIndex: 0, userMessageCount: 1 }
  receipt.lastUserMessageId = 'turn'
  const requests = []
  let preview = { target: receipt.target, lastUserMessageId: 'turn', previewToken, conversation: { messagesRemoved: 1 } }
  client.post = async (path, body) => {
    requests.push(body)
    if (body.dryRun) return preview
    writes.push(path)
    return pending.promise
  }
  const pick = (id, data) => ({ id, type: 'file', name: 'same.txt', data, bytes: 1, mimeType: 'text/plain', uri: 'file:///private' })
  const first = pick('one', 'YQ=='), second = pick('two', 'Yg==')
  let choose = async () => []
  mock.module(${JSON.stringify(import.meta.resolve('../chatMaterials'))}, () => ({
    pickChatMaterial: (kind, signal) => choose(kind, signal),
  }))
  async function replace(index, file) {
    choose = async kind => {
      assert.equal(kind, index === 2 ? 'photos' : 'file')
      return [file]
    }
    await editor().onReplace(index)
  }
  async function prepare() {
    await openEdit()
    assert.equal(editor().visible, true)
    assert.equal(editor().value, 'Compare')
    assert.deepEqual(requests, [{ targetUserMessageId: 'turn', mode: 'conversation', expectedContent, dryRun: true }])
    await replace(1, second)
    await replace(0, first)
    assert.equal(editor().disabled, false)
  }
  const expectedFiles = [
    { type: 'file', name: 'same.txt', data: 'YQ==', mimeType: 'text/plain' },
    { type: 'file', name: 'same.txt', data: 'Yg==', mimeType: 'text/plain' },
    { type: 'image', name: 'shot.png', data: 'Yw==', mimeType: 'image/png' },
  ]
`

const materialChat = materialSetup + mountMutationSession + mutationComposer

test('native material edit checks the original record and sends all same-name slots once after a confirmed rewind', () => {
  runChat(materialChat + `
    await prepare()
    editor().onChange('')
    const confirm = editor().onConfirm
    confirm()
    confirm()
    assert.deepEqual(requests[1], { targetUserMessageId: 'turn', expectedContent, mode: 'conversation', previewToken })
    assert.equal(writes.length, 1)
    assert.deepEqual(messages(), [])
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.equal(messages().length, 1)
    assert.equal(messages()[0].content, '')
    assert.ok(messages()[0].clientMessageId)
    assert.deepEqual(messages()[0].attachments, expectedFiles)
    assert.ok(queued().paused)
    checkDraft()
    blur()
  `, 'android')
})

test('native material edit blocks missing bytes, a cancelled pick and a partial or ambiguous replacement', () => {
  runChat(materialChat + `
    await openEdit()
    assert.equal(editor().visible, true)
    assert.match(editor().disabledReason, /材料内容缺失/)
    await replace(1, second)
    for (const invalid of [[], [first, second], [{ ...first, data: 'a' }], [{ ...first, bytes: 2 }],
      [{ ...first, data: undefined, path: '/uploads/first/same.txt' }], [{ ...first, type: 'image', mimeType: 'image/png' }]]) {
      choose = async () => invalid
      await editor().onReplace(0)
      assert.equal(editor().disabled, true)
      editor().onConfirm()
      assert.deepEqual(writes, [])
      assert.equal(editor().materials[1].attachment.id, 'two')
      assert.equal(editor().materials[0].attachment, undefined)
    }
    choose = async () => { throw new Error('cancelled') }
    await editor().onReplace(0)
    assert.ok(editor().error)
    await replace(0, first)
    editor().onChange('/audit')
    editor().onConfirm()
    assert.match(editor().error, /命令/)
    assert.deepEqual(writes, [])
    assert.deepEqual(messages(), [])
    checkDraft()
    blur()
  `, 'android')
})

test('native material edit ignores stale picks, replaced bytes under the same ID and a captured older confirmation', () => {
  runChat(materialChat + `
    await prepare()
    const old = editor()
    await replace(1, pick('manual', 'ZA=='))
    old.onConfirm()
    const response = Promise.withResolvers()
    choose = async () => response.promise
    const selecting = editor().onReplace(0)
    await Bun.sleep(0)
    editor().onConfirm()
    editor().onClose()
    await openEdit()
    response.resolve([second])
    await selecting
    assert.equal(editor().materials[0].attachment, undefined)
    await replace(0, first)
    await replace(1, second)
    const confirm = editor().onConfirm
    channel.state.items[0].attachments[2].data = 'ZA=='
    confirm()
    assert.match(editor().error || editor().disabledReason, /目标已变化/)
    assert.deepEqual(writes, [])
    assert.deepEqual(messages(), [])
    checkDraft()
    blur()
  `, 'android')
})

test('native material edit requires a bound preview and a confirmed deletion list', () => {
  runChat(materialChat + `
    const valid = preview
    for (const change of [{ previewToken: undefined }, { previewToken: '   ' }, { mode: 'code' }, { sessionId: 'elsewhere' }]) {
      preview = { ...valid, ...change }
      await openEdit()
      assert.equal(editor().visible, false)
      assert.deepEqual(writes, [])
    }
    requests.length = 0
    preview = valid
    await prepare()
    editor().onChange('')
    const confirm = editor().onConfirm
    confirm()
    history = []
    pending.resolve({ ...receipt, conversation: { messagesRemoved: 1 } })
    await Bun.sleep(0)
    await sync()
    confirm()
    assert.equal(writes.length, 1)
    assert.ok(editor().error)
    assert.deepEqual(messages(), [])
    editor().onClose()
    const restored = queued().items[1]
    assert.equal(restored.text, '')
    assert.ok(restored.pausedFor === client)
    assert.deepEqual(restored.message.attachments, expectedFiles)
    assert.deepEqual(restored.attachments.map(file => file.data), ['YQ==', 'Yg==', 'Yw=='])
    checkDraft()
    blur()
  `, 'android')
})

test.each(['503', 'disconnect', 'replace', 'mismatch', 'unchanged', 'new turn'])('native material edit parks one full correction after %s', failure => {
  runChat(materialChat + `
    const failure = ${JSON.stringify(failure)}
    await prepare()
    await replace(1, pick('manual', 'ZA=='))
    editor().onChange('E')
    const confirm = editor().onConfirm
    confirm()
    if (failure === 'disconnect') {
      listeners.get('change')('background')
      listeners.get('change')('active')
    }
    if (failure === 'replace') {
      client = { ...client }
      await flushEffects()
    }
    if (failure !== 'unchanged') history = []
    if (failure === 'new turn') history = [{ ...record, id: 'new', content: 'Someone else sent a message.' }]
    if (failure === '503') pending.reject(new ApiError('rewind failed', 503))
    else if (failure === 'mismatch') pending.resolve({ ...receipt, conversation: { messagesRemoved: 2, removedMessageIds: ['turn', 'other'] } })
    else pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    confirm()
    if (editor().visible) editor().onClose()
    checkRecovery()
    const correction = queued().items[1]
    assert.deepEqual(correction.attachments.map(file => file.data), ['YQ==', 'ZA==', 'Yw=='])
    assert.equal(correction.attachments[1].id, 'manual')
    assert.equal(correction.message.attachments[1].data, 'ZA==')
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test('native material edit rejects an unseen tail or a changed retained prompt with matching counts', () => {
  runChat(materialSetup + `
    history.push({ id: 'later', type: 'user', timestamp: '', content: 'later' })
    receipt.target.userMessageCount = 2
    preview.conversation.messagesRemoved = 2
  ` + mountMutationSession + mutationComposer + `
    await openEdit()
    if (editor().visible) {
      await replace(0, first)
      await replace(1, second)
      editor().onConfirm()
    }
    assert.deepEqual(writes, [])
    assert.deepEqual(messages(), [])
    checkDraft()
    blur()
  `, 'android')
  runChat(materialSetup + `
    history.unshift({ id: 'earlier', type: 'user', timestamp: '', content: 'one' })
    receipt.target.userMessageCount = 2
    receipt.target.userMessageIndex = 1
  ` + mountMutationSession + mutationComposer + `
    complete()
    const list = view('FlatList')
    const row = list.data.find(item => item.item?.sourceMessageId === 'turn')
    list.renderItem({ item: row }).props.onLongPress(row.item, {})
    view('MessageMenu').onAction('edit')
    await Bun.sleep(0)
    await replace(0, first)
    await replace(1, second)
    assert.match(editor().disabledReason, /核对原会话的服务商/)
    await flushEffects()
    editor().onConfirm()
    assert.equal(writes.length, 1)
    history = [{ ...history[0], id: 'replacement' }]
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.deepEqual(messages(), [])
    assert.ok(editor().error)
    checkDraft()
    blur()
  `, 'android')
})

test('native material edit retries the corrected attachments after a targeted refusal without a second rewind', () => {
  runChat(materialChat + `
    await prepare()
    const prior = editor()
    prior.onConfirm()
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    const refused = { type: 'error', code: 'CLI_NOT_RUNNING', message: 'stopped', clientMessageId: messages()[0].clientMessageId }
    socket.receive({ ...refused, clientMessageId: 'other' })
    assert.equal(editor().visible, false)
    socket.receive(refused)
    socket.receive({ type: 'status', state: 'idle' })
    prior.onChange('obsolete')
    prior.onClose()
    assert.equal(editor().retryOnly, true)
    assert.equal(editor().value, 'Compare')
    await replace(0, pick('new', 'ZA=='))
    editor().onChange('edited')
    const retry = editor().onConfirm
    retry()
    retry()
    socket.receive(refused)
    assert.equal(editor().visible, false)
    assert.equal(messages().length, 2)
    assert.equal(messages()[1].content, 'edited')
    assert.notEqual(messages()[0].clientMessageId, messages()[1].clientMessageId)
    assert.deepEqual(messages()[1].attachments, [{ ...expectedFiles[0], data: 'ZA==' }, ...expectedFiles.slice(1)])
    assert.equal(writes.length, 1)
    checkDraft()
    blur()
  `, 'android')
})

test('native material edit retains a refused send and the manual photo selection when the picker suspends the socket', () => {
  runChat(materialChat + `
    await prepare()
    editor().onConfirm()
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    socket.receive({ type: 'error', code: 'CLI_NOT_RUNNING', message: 'refused', clientMessageId: messages()[0].clientMessageId })
    socket.receive({ type: 'status', state: 'idle' })
    editor().onChange('corrected')
    const result = Promise.withResolvers()
    choose = kind => {
      assert.equal(kind, 'photos')
      return result.promise
    }
    const selecting = editor().onReplace(2)
    await Bun.sleep(0)
    listeners.get('change')('background')
    listeners.get('change')('active')
    result.resolve([{ ...pick('chosen-photo', 'ZA=='), type: 'image', name: 'shot.png', mimeType: 'image/png' }])
    await selecting
    const correction = queued().items[1]
    assert.equal(correction.text, 'corrected')
    assert.equal(correction.attachments[2].id, 'chosen-photo')
    assert.equal(correction.message.attachments[2].data, 'ZA==')
    assert.equal(correction.pausedFor, client)
    checkDraft()
    assert.equal(writes.length, 1)
    assert.equal(messages().length, 1)
    blur()
  `, 'android')
})

test('native material edit reuses the same identified turn bytes from a live handset upload', () => {
  runChat(materialSetup + `
    history = []
    host.id = route.host = app.registry.selectedId = '@phone'
    app.phoneInstance = 'local'
  ` + mountMutationSession + `
    composer().onDraft('Compare')
    composer().onAttachments([first, second])
    assert.equal(composer().onSend(), true)
    const { clientMessageId } = messages()[0]
    socket.receive({ type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'turn' })
    socket.receive({ type: 'user_message_replay', content: raw, messageUuid: 'turn' })
    complete()
    await enterChat()
    const original = channel.state.items[0]
    assert.equal(original.materialEditContent, raw)
    const list = view('FlatList')
    list.renderItem({ item: list.data.find(row => row.item === original) }).props.onLongPress(original, {})
    const menu = view('MessageMenu')
    assert.equal(menu.actions.find(action => action.key === 'edit').disabled, false)
    menu.onAction('edit')
    await Bun.sleep(0)
    assert.equal(editor().disabled, false)
    assert.equal(requests[0].expectedContent, raw)
    editor().onChange('Compare again')
    editor().onConfirm()
    assert.equal(writes.length, 1)
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.equal(messages().length, 2)
    assert.deepEqual(messages()[1].attachments, expectedFiles.slice(0, 2))
    assert.equal(messages()[1].content, 'Compare again')
    blur()
  `, 'android')
})

test('native material edit cannot follow a replaced local instance even under the same route ID', () => {
  runChat(materialSetup + `
    host.id = route.host = app.registry.selectedId = '@phone'
    app.phoneInstance = 'first'
  ` + mountMutationSession + mutationComposer + `
    await prepare()
    const confirm = editor().onConfirm
    app.phoneInstance = 'replacement'
    await enterChat()
    confirm()
    editor().onConfirm()
    assert.deepEqual(writes, [])
    assert.deepEqual(messages(), [])
    assert.match(editor().disabledReason, /连接/)
    checkDraft()
    blur()
  `, 'android')
})

test.each(['lan', 'remote'])('native material edit counts the entire %s frame before rewind', auth => {
  runChat(materialChat + `
    host.auth = ${JSON.stringify(auth)}
    await prepare()
    const { MESSAGE_LIMIT_BYTES } = require('./src/core/chatComposer')
    const clientMessageId = 'x'.repeat(22) + '-' + Number.MAX_SAFE_INTEGER
    const message = buildComposerMessage('文', expectedFiles, false)
    const used = new TextEncoder().encode(JSON.stringify({ cseq: Number.MAX_SAFE_INTEGER, ...message, clientMessageId })).length
    const value = '文' + 'X'.repeat(MESSAGE_LIMIT_BYTES[host.auth] - used)
    editor().onChange(value)
    editor().onConfirm()
    assert.match(editor().error, host.auth === 'lan' ? /8 MB/ : /1 MB/)
    assert.deepEqual(writes, [])
    assert.deepEqual(messages(), [])
    checkDraft()
    editor().onChange(value.slice(0, -1))
    editor().onConfirm()
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test.each(['available', 'missing', 'changed', 'interrupted'])('native material edit rechecks the referenced session and team when %s', outcome => {
  runChat(materialSetup + `
    const outcome = ${JSON.stringify(outcome)}
    const reference = { sessionId: 'prior' }
    record.sessionReferences = [reference]
    record.content[0].text = buildComposerMessage('Compare', [], true).content
    const ref = Promise.withResolvers()
    let checks = 0
    const read = client.get
    client.get = async path => {
      if (path === '/api/settings/user') return { agentTeamsEnabled: true }
      if (path === '/api/sessions/prior/summary') {
        checks++
        return ref.promise
      }
      return read(path)
    }
  ` + mountMutationSession + mutationComposer + `
    await openEdit()
    await enterChat()
    assert.equal(editor().value, 'Compare')
    assert.equal(requests[0].expectedContent, record.content[0].text + '\\n' + metadata)
    editor().onChange('Team correction')
    const confirm = editor().onConfirm
    confirm()
    confirm()
    assert.equal(checks, 1)
    assert.deepEqual(writes, [])
    if (outcome === 'interrupted') blur()
    if (outcome === 'missing') ref.reject(new ApiError('gone', 404))
    else ref.resolve({ id: outcome === 'changed' ? 'other' : 'prior' })
    await Bun.sleep(0)
    if (outcome === 'available') {
      assert.equal(writes.length, 1)
      history = []
      pending.resolve(receipt)
      await Bun.sleep(0)
      await sync()
      await enterChat()
      assert.equal(messages().length, 1)
      assert.equal(messages()[0].content, buildComposerMessage('Team correction', [], true).content)
      assert.deepEqual(messages()[0].sessionReferences, [reference])
      assert.deepEqual(messages()[0].attachments, [expectedFiles[2]])
    } else {
      if (outcome !== 'interrupted') assert.match(editor().error, /引用/)
      assert.deepEqual(writes, [])
      assert.deepEqual(messages(), [])
    }
    if (outcome === 'interrupted') {
      // Before any mutation, leaving the chat restores the ordinary queue into the draft.
      assert.equal(composer().draft, 'Q\\n\\nD')
      assert.deepEqual(composer().attachments.map(file => file.id), ['queued', 'draft'])
      assert.deepEqual(composer().references.map(ref => ref.id), ['computer-use'])
      assert.equal(editor().value, 'Team correction')
    } else checkDraft()
    blur()
  `, 'android')
})

test('native material edit requires a new dry run after a system picker backgrounds the chat', () => {
  runChat(materialChat + `
    await prepare()
    const original = editor().onConfirm
    const result = Promise.withResolvers()
    choose = () => result.promise
    const selecting = editor().onReplace(1)
    await Bun.sleep(0)
    listeners.get('change')('background')
    listeners.get('change')('active')
    result.resolve([pick('chosen', 'ZA==')])
    await selecting
    const attached = socket.attach()
    socket.onopen()
    socket.receive(attached)
    for (const frame of socket.frames.splice(0)) socket.receive(frame)
    await enterChat()
    assert.equal(channel.connection, 'ready')
    original()
    editor().onConfirm()
    assert.deepEqual(writes, [])
    assert.equal(editor().materials[1].attachment.id, 'chosen')
    const nextToken = previewToken.replaceAll('a'.repeat(64), 'c'.repeat(64))
    preview = { ...preview, previewToken: nextToken }
    editor().onReview()
    await Bun.sleep(0)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].dryRun, true)
    assert.equal(editor().disabled, false)
    editor().onConfirm()
    assert.equal(requests[2].previewToken, nextToken)
    assert.equal(writes.length, 1)
    checkDraft()
    blur()
  `, 'android')
})

const accountSession = mutationSetup + `
  let available = true
  let revision = 'selected'
  let reads = 0
  const get = client.get
  client.get = async path => {
    if (path === '/api/providers') {
      reads++
      const row = { id: 'account', hasModelCatalog: true, accountRoute: 'dedicated-oauth', editRevision: revision }
      return { activeId: 'paid', providers: available ? [row] : [] }
    }
    if (path === '/api/models/catalog?provider=account') return { hasAuth: true, models: [{ id: 'model' }] }
    return { ...await get(path), runtimeProviderId: 'account', runtimeModelId: 'model', effortLevel: 'high' }
  }
  const configs = () => sends.filter(frame => frame.type === 'set_runtime_config')
  const confirm = runtimeRequestId => socket.receive({
    type: 'runtime_config_applied', providerId: 'account', modelId: 'model', effortLevel: 'high', runtimeRequestId,
  })
  function request(index) {
    const frame = configs()[index]
    assert.equal(frame?.providerId, 'account')
    assert.equal(frame.modelId, 'model')
    assert.equal(frame.effortLevel, 'high')
    assert.equal(frame.preserveProvider, true)
    assert.equal(frame.editRevision, 'selected')
    assert.ok(frame.runtimeRequestId)
    return frame.runtimeRequestId
  }
`

test('an account edit reserves both request IDs before rewinding the conversation', () => {
  runChat(accountSession + mountMutationSession + `
    await flushEffects()
    confirm(request(0))
    await enterChat()
    const list = view('FlatList')
    const original = channel.state.items[0]
    list.renderItem({ item: list.data.find(row => row.item === original) }).props.onLongPress(original, {})
    view('MessageMenu').onAction('edit')
    await Bun.sleep(0)
    const { MESSAGE_LIMIT_BYTES } = require('./src/core/chatComposer')
    const id = 'x'.repeat(22) + '-' + Number.MAX_SAFE_INTEGER
    const frame = { cseq: Number.MAX_SAFE_INTEGER, ...buildComposerMessage('文', [], false), clientMessageId: id, runtimeRequestId: id }
    const used = new TextEncoder().encode(JSON.stringify(frame)).length
    const content = '文' + 'x'.repeat(MESSAGE_LIMIT_BYTES[host.auth] - used)
    editor().onChange(content)
    editor().onConfirm()
    assert.equal(writes.length, 0)
    assert.match(editor().error, /8 MB/)
    assert.equal(editor().value, content)
    editor().onChange(content.slice(0, -1))
    editor().onConfirm()
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test.each(['missing', 'removed', 'replaced', 'available'])('an account edit checks the original provider before rewind and after reload (%s)', outcome => {
  runChat(accountSession + `
    const outcome = ${JSON.stringify(outcome)}
    available = outcome !== 'missing'
  ` + mountMutationSession + `
    await flushEffects()
    if (available) {
      confirm(request(0))
      await enterChat()
    }
    const list = view('FlatList')
    const original = channel.state.items[0]
    list.renderItem({ item: list.data.find(row => row.item === original) }).props.onLongPress(original, {})
    view('MessageMenu').onAction('edit')
    await Bun.sleep(0)
    editor().onChange('keep my correction')
    editor().onConfirm()
    assert.equal(writes.length, available ? 1 : 0)
    if (available) {
      available = outcome !== 'removed'
      if (outcome === 'replaced') revision = 'other-account'
      history = []
      pending.resolve(receipt)
      await Bun.sleep(0)
      await sync()
      await enterChat()
      assert.ok(reads >= 2)
      assert.deepEqual(messages(), [])
      if (outcome === 'available') {
        const current = request(1)
        assert.notEqual(current, request(0))
        confirm(request(0))
        confirm(undefined)
        await enterChat()
        assert.deepEqual(messages(), [])
        confirm(current)
        await enterChat()
        assert.equal(messages()[0]?.runtimeRequestId, current)
        assert.ok(!('editRevision' in messages()[0]))
      } else {
        assert.equal(configs().length, 1)
      }
    }
    assert.deepEqual(messages().map(message => message.content), outcome === 'available' ? ['keep my correction'] : [])
    if (outcome !== 'available') {
      assert.equal(editor().value, 'keep my correction')
      assert.ok(editor().error || editor().disabledReason)
    }
    blur()
  `, 'android')
})

test.each(['same', 'changed', 'removed', 'invalid', 'picker'])('a protected account rechecks the selected revision before more input (%s)', outcome => {
  runChat(accountSession + mountMutationSession + `
    const outcome = ${JSON.stringify(outcome)}
    await enterChat()
    const previous = request(0)
    confirm(previous)
    await enterChat()
    composer().onDraft('keep this')
    const old = composer().onSend
    if (outcome === 'changed') revision = 'changed'
    if (outcome === 'removed') available = false
    const sheet = view('RunSheet')
    const readsBeforeInvalidation = reads
    assert.equal(sheet.editRevision, 'selected')
    assert.equal(sheet.ordinaryProvider, false)
    if (outcome === 'picker') {
      revision = 'changed'
      sheet.onRuntimeInvalid()
    } else if (outcome === 'invalid') {
      socket.receive({ type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'please reselect' })
    } else {
      channel.migrate()
      const attached = socket.attach()
      assert.equal(attached.resumed, true)
      socket.receive(attached)
      for (const frame of socket.frames.splice(0)) socket.receive(frame)
    }
    await enterChat()
    await enterChat()
    assert.ok(reads >= 2)
    if (outcome === 'invalid' || outcome === 'picker') assert.equal(reads, readsBeforeInvalidation + 1)
    assert.notEqual(view('RunSheet').refreshEpoch, sheet.refreshEpoch)
    confirm(previous)
    old()
    composer().onSend()
    assert.deepEqual(messages(), [])
    assert.equal(composer().draft, 'keep this')
    if (outcome === 'same') {
      const current = request(1)
      assert.notEqual(current, previous)
      confirm(current)
      await enterChat()
      old()
      assert.deepEqual(messages(), [])
      composer().onSend()
      assert.deepEqual(messages().map(message => message.content), ['keep this'])
      assert.equal(messages()[0].runtimeRequestId, current)
    } else {
      assert.equal(configs().length, 1)
    }
    blur()
  `, 'android')
})

test('a late native rewind preview cannot reopen an editor in a later visit', () => {
  runChat(mutationChat + `
    const preview = Promise.withResolvers()
    client.post = async (_, body) => {
      assert.equal(body.dryRun, true)
      return preview.promise
    }
    await openEdit()
    blur()
    focus()
    preview.resolve(receipt)
    await Bun.sleep(0)
    assert.equal(editor().visible, false)
    assert.deepEqual(messages(), [])
    blur()
  `, 'android')
})

test('a 503 on native rewind cannot flush a failed turn queue after a successful reread', () => {
  runChat(mutationChat + `
    await edit()
    pending.reject(new ApiError('rewind unavailable', 503))
    await Bun.sleep(0)
    await sync()
    assert.deepEqual(messages(), [])
    assert.ok(editor().error)
    assert.equal(editor().value, 'E')
    checkDraft()
    editor().onClose()
    checkRecovery()
    blur()
  `, 'android')
})

test('a successful native rewind sends only the edit and keeps the previous queue paused across completion', () => {
  runChat(mutationChat + `
    await edit()
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.deepEqual(messages().map(message => message.content), ['E'])
    complete()
    await enterChat()
    assert.equal(messages().length, 1)
    checkDraft()
    assert.equal(queued().items.length, 1)
    assert.ok(queued().paused)
    blur()
  `, 'android')
})

test.each(['post', 'sync', 'history 503', 'disconnect', 'background'])('interrupted native edit recovers once in its original chat after %s', interruption => {
  runChat(mutationChat + `
    const when = ${JSON.stringify(interruption)}
    await edit()
    if (when === 'post') blur()
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    if (when === 'sync') blur()
    if (when === 'history 503') {
      historyUnavailable = true
      await flushEffects()
      assert.equal(channel.connection, 'reconnecting')
      historyUnavailable = false
      clock.advance(500)
    }
    if (when === 'disconnect') {
      await flushEffects()
      socket.onclose({ code: 1001 })
      clock.advance(500)
    }
    if (when === 'background') {
      listeners.get('change')('background')
      listeners.get('change')('active')
    }
    await sync()
    if (when === 'post' || when === 'sync') focus()
    if (editor().visible) editor().onClose()
    checkRecovery()
    blur()
    leaveChat()
    const original = route.id
    route.id = 'other'
    await sync()
    assert.equal(queued(), undefined)
    assert.equal(composer().draft, '')
    leaveChat()
    route.id = original
    await sync()
    focus()
    await enterChat()
    checkRecovery()
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test('manual delivery after rewind keeps rejected material separate and consumes a paused item only once', () => {
  runChat(mutationChat + `
    await edit()
    pending.reject(new ApiError('rewind unavailable', 503))
    await Bun.sleep(0)
    await sync()
    editor().onClose()
    const first = queued()
    const id = first.items[0].id
    first.onSendNow(id)
    first.onSendNow(id)
    assert.deepEqual(messages(), [], 'the paused input must wait for the directory check')
    await enterChat()
    assert.deepEqual(messages().map(item => item.content), ['Q'])
    const refused = { type: 'error', code: 'CLI_NOT_RUNNING', message: 'not running', clientMessageId: messages()[0].clientMessageId }
    socket.receive(refused)
    socket.receive(refused)
    socket.receive({ type: 'status', state: 'idle' })
    await enterChat()
    checkDraft()
    assert.deepEqual(queued().items.map(item => item.text), ['Q', 'E'])
    assert.equal(queued().items[0].id, id)
    queued().onSendNow(id)
    await enterChat()
    complete()
    await enterChat()
    assert.deepEqual(messages().map(item => item.content), ['Q', 'Q'])
    assert.notEqual(messages()[0].clientMessageId, messages()[1].clientMessageId)
    blur()
    leaveChat()
    await sync()
    assert.equal(composer().draft, 'D')
    assert.deepEqual(queued().items.map(item => item.text), ['E'])
    assert.equal(messages().length, 2)
  `, 'android')
})

test('a refused native edit keeps the latest correction and never repeats the rewind', () => {
  runChat(mutationChat + `
    await edit()
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.deepEqual(messages().map(item => item.content), ['E'])
    socket.receive({ type: 'error', code: 'CLI_NOT_RUNNING', message: 'refused', clientMessageId: messages()[0].clientMessageId })
    view('Input').onChangeText('corrected edit')
    blur()
    focus()
    await enterChat()
    checkDraft()
    assert.deepEqual(queued().items.map(item => item.text), ['Q', 'corrected edit'])
    assert.equal(queued().items[1].message.content, 'corrected edit')
    assert.equal(messages().length, 1)
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test('a matching native rewind still waits for overlapping mutations and never sends on a later focus', () => {
  runChat(mutationChat + `
    await edit()
    const other = beginSessionMutation(client, route.id)
    history = []
    pending.resolve(receipt)
    await Bun.sleep(0)
    await sync()
    assert.deepEqual(messages(), [])
    blur()
    other('changed')
    focus()
    await sync()
    checkRecovery()
    blur()
  `, 'android')
})

test('a captured native delete button retires before a replacement connection becomes ready', () => {
  runChat(mutationChat + `
    view('ActionMenu').items.find(item => item?.key === 'delete').onPress()
    const confirm = view('ConfirmSheet').onConfirm
    client = { ...client }
    await flushEffects()
    confirm()
    assert.deepEqual(writes, [])
    blur()
  `, 'android')
})

test('native delete fences a scheduled flush and rechecks history after 503 without replaying either write', () => {
  runChat(mutationChat + `
    complete()
    const idle = flushEffects()
    const oldQueue = queued()
    const confirm = confirmDelete()
    await idle
    oldQueue.onSendNow(oldQueue.items[0].id)
    oldQueue.onWithdraw(oldQueue.items[0].id)
    assert.deepEqual(messages(), [])
    confirm()
    assert.deepEqual(writes, ['/api/sessions/' + route.id])
    const old = socket
    pending.reject(new ApiError('delete down', 503))
    await Bun.sleep(0)
    confirm()
    assert.equal(writes.length, 1)
    await sync()
    assert.notEqual(socket, old)
    assert.ok(view('ConfirmSheet').error)
    assert.equal(backs, 0)
    checkDraft()
    assert.ok(queued().paused)
    assert.deepEqual(messages(), [])
    assert.equal(writes.length, 1)
    blur()
  `, 'android')
})

test.each(['focused', 'covered', 'replaced'])('a confirmed native delete retires only its original session when %s', context => {
  runChat(mutationChat + `
    const context = ${JSON.stringify(context)}
    const { parkedComposer } = require('./src/ui/chat/queue')
    const oldQueue = queued()
    const confirm = confirmDelete()
    if (context === 'covered') blur()
    if (context === 'replaced') {
      client = { ...client }
      await sync()
      composer().onDraft('replacement')
    }
    pending.resolve({ ok: true })
    await Bun.sleep(0)
    assert.equal(backs, context === 'focused' ? 1 : 0)
    assert.equal(takeSessionStale(host.id, route.id, client), context !== 'replaced')
    confirm()
    oldQueue.onSendNow(oldQueue.items[0].id)
    await flushEffects()
    assert.equal(writes.length, 1)
    assert.deepEqual(messages(), [])
    blur()
    if (context === 'replaced') {
      assert.equal(drafts.get(key), 'replacement')
      assert.equal(socket.readyState, 1)
    } else {
      assert.equal(drafts.has(key), false)
      assert.equal(parkedComposer(key), undefined)
      assert.equal(socket.readyState, 3)
    }
  `, 'android')
})

test('a late native delete cannot clear a newer draft after the original route unmounts', () => {
  runChat(mutationChat + `
    confirmDelete()
    blur()
    leaveChat()
    await sync()
    focus()
    composer().onDraft('same route, new visit')
    const fresh = { ...file, id: 'fresh', name: 'fresh.txt' }
    composer().onAttachments([fresh])
    pending.resolve({ ok: true })
    await Bun.sleep(0)
    assert.equal(backs, 0)
    assert.equal(drafts.get(key), 'same route, new visit')
    assert.deepEqual(require('./src/ui/chat/queue').parkedComposer(key).attachments, [fresh])
    assert.deepEqual(messages(), [])
    blur()
  `, 'android')
})

test.each(['agent', 'audit'])('native /%s edit checks raw history and resends only explicit references once', name => {
  const body = name === 'agent' ? 'debugger 检查代码 @prior' : '检查代码 @prior <agent-team-request>示例</agent-team-request>'
  const prompt = `/${name} ${body}`
  const envelope = '\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"prior"}]\n</session_references>'
  const xml = ` <command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args>${body}${envelope}</command-args> `
  const selected = name === 'audit' ? { sessionReferences: [{ sessionId: 'selected' }] } : {}
  runChat(`
    const raw = ${JSON.stringify(xml)}
    const prompt = ${JSON.stringify(prompt)}
    const selected = ${JSON.stringify(selected)}
    const target = { targetUserMessageId: 'turn' }
    const writes = []
    client = {
      host,
      async get() { return { id: route.id, title: 'Fixture' } },
      async post(path, body) {
        writes.push({ path, body })
        return { target, mode: 'conversation', conversation: { messagesRemoved: 1 }, previewToken: 'preview' }
      },
    }
    accepted = true
    items = chat.normalizeHistory([{ id: 'turn', type: 'user', timestamp: '', content: raw, ...selected }])
    await flushEffects()
    focuses.forEach(start => start())
    channel.state = { ...channel.state, items }
    const list = view('FlatList')
    list.renderItem({ item: list.data[0] }).props.onLongPress(items[0], {})
    view('MessageMenu').onAction('edit')
    await Bun.sleep(0)
    const editor = () => view('EditResendSheet')
    assert.equal(editor().value, prompt)
    assert.deepEqual(sends, [])
    editor().onChange(prompt + ' 修改')
    const submit = editor().onConfirm
    submit()
    submit()
    await Bun.sleep(0)
    const path = '/api/sessions/computer-lifecycle/rewind'
    const expected = { ...target, expectedContent: raw, mode: 'conversation' }
    assert.deepEqual(writes, [
      { path, body: { ...expected, dryRun: true } },
      { path, body: { ...expected, previewToken: 'preview' } },
    ])
    assert.deepEqual(sends, [])
    items = []
    await flushEffects()
    await flushEffects()
    await flushEffects()
    assert.deepEqual(sends, [{ type: 'user_message', content: prompt + ' 修改', ...selected }])
  `, 'android')
})

test('an edit confirms the exact preview once and preserves drafts on a history conflict', () => {
  runChat(editFixture(true, true, 'history-preview') + `
    execute = async () => { throw new ApiError('history changed', 409) }
    editor().onChange('replacement')
    const confirm = editor().onConfirm
    confirm()
    await Bun.sleep(0)
    confirm()
    assert.deepEqual(writes, [{
      path: '/api/sessions/computer-lifecycle/rewind',
      body: { ...target, expectedContent: originalText, mode: 'conversation', previewToken: 'history-preview' },
    }])
    assert.equal(editor().value, 'replacement')
    assert.equal(editor().disabled, true)
    assert.ok(editor().error)
    assert.deepEqual(sends, [])
    checkDraft()
  `, 'android')
})

test('a disabled Agent Team setting blocks the edit and preserves the original draft', () => {
  runChat(editFixture(true, false) + `
    await flushEffects()
    editor().onChange('replacement')
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(editor().value, 'replacement')
    assert.match(editor().disabledReason || editor().error, /团队/)
    checkDraft()
  `, 'android')
})

test('checks the same complete team edit again against a smaller post-rewind limit', () => {
  runChat(editFixture(true) + `
    accepted = true
    host.auth = 'lan'
    const text = 'a'.repeat(1024 * 1024 - 220)
    editor().onChange(text)
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 1)
    host.auth = 'remote'
    items = []
    await flushEffects()
    await flushEffects()
    await flushEffects()
    assert.equal(sends.length, 0)
    assert.match(editor().error, /1 MB/)
    checkDraft()
  `, 'android')
})

test('resends the team instruction and session references once after a matching edit receipt', () => {
  runChat(editFixture(true) + `
    accepted = true
    editor().onChange('  改写任务  ')
    const submit = editor().onConfirm
    submit()
    submit()
    await Bun.sleep(0)
    assert.deepEqual(writes, [{
      path: '/api/sessions/computer-lifecycle/rewind',
      body: { ...target, expectedContent: originalText, mode: 'conversation' },
    }])
    assert.equal(sends.length, 0)
    items = []
    await flushEffects()
    await flushEffects()
    await flushEffects()
    assert.deepEqual(sends, [buildComposerMessage('改写任务', [], true, references)])
    assert.equal(editor().visible, false)
    checkDraft()
  `, 'android')
})

test.each(['remote', 'lan'])('a team edit reaching the exact %s frame limit preserves both drafts', auth => {
  runChat(editFixture(true) + `
    host.auth = ${JSON.stringify(auth)}
    const { MESSAGE_LIMIT_BYTES, validateMessageSize } = require(${JSON.stringify(import.meta.resolve('../../core/chatComposer'))})
    const frame = buildComposerMessage('a', [], true, references)
    const clientMessageId = 'x'.repeat(22) + '-' + Number.MAX_SAFE_INTEGER
    const bytes = new TextEncoder().encode(JSON.stringify({ cseq: Number.MAX_SAFE_INTEGER, ...frame, clientMessageId })).length
    const text = 'a'.repeat(MESSAGE_LIMIT_BYTES[host.auth] - bytes + 1)
    validateMessageSize(buildComposerMessage(text, [], false, references), host.auth)
    editor().onChange(text)
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(editor().value, text)
    assert.match(editor().error, host.auth === 'remote' ? /1 MB/ : /8 MB/)
    checkDraft()
    editor().onChange(text.slice(1))
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 1)
  `, 'android')
})

test.each(['engine', 'model', 'approval', 'references', 'background', 'reconnect'])('a captured team edit checks live %s before rollback', change => {
  runChat(editFixture(true) + `
    editor().onChange('replacement')
    const submit = editor().onConfirm
    const change = ${JSON.stringify(change)}
    if (change === 'engine') channel.receive({ type: 'antigravity_session', state: 'resume' })
    if (change === 'model') channel.state = { ...channel.state, runtime: { providerId: 'other', modelId: 'another' } }
    if (change === 'approval') channel.state = { ...channel.state, permissions: [{ requestId: 'pending' }] }
    if (change === 'references') channel.state = { ...channel.state, items: [{ ...items[0], sessionReferences: [] }] }
    if (change === 'background') channel.state = { ...channel.state, backgroundTaskIds: ['other-task'] }
    if (change === 'reconnect') {
      channel.options.onConnection('reconnecting')
      channel.options.onConnection('ready')
    }
    submit()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(editor().value, 'replacement')
    assert.ok(editor().error || editor().disabledReason)
    checkDraft()
  `, 'android')
})

test('a runtime switch during history refresh cannot receive a committed team edit', () => {
  runChat(editFixture(true) + `
    accepted = true
    editor().onChange('replacement')
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 1)
    items = []
    await flushEffects()
    channel.receive({ type: 'antigravity_session', state: 'active', snapshot: { runId: 'new', seq: 1, commands: [] } })
    await flushEffects()
    await flushEffects()
    assert.equal(sends.length, 0)
    assert.equal(editor().value, 'replacement')
    assert.ok(editor().error)
    checkDraft()
  `, 'android')
})

test.each(['remote', 'lan'])('an oversized encoded %s edit makes zero destructive rewind requests', auth => {
  runChat(editScenario + `
    host.auth = ${JSON.stringify(auth)}
    const edit = '"'.repeat(host.auth === 'remote' ? 524288 : 4194304)
    editor().onChange(edit)
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    assert.match(editor().error, host.auth === 'remote' ? /1 MB/ : /8 MB/)
    assert.equal(editor().value, edit)
    checkDraft()
    assert.equal(sends.length, 0)
    editor().onChange('corrected')
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 1)
  `, 'android')
})

test('changing the selected record or connection invalidates an edit before rewind', () => {
  runChat(editScenario + `
    const original = items[0]
    items = [{ ...original, editableText: 'changed since preview' }]
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    items = [original]
    client = { ...client }
    editor().onConfirm()
    await Bun.sleep(0)
    assert.equal(writes.length, 0)
    checkDraft()
  `, 'android')
})

test('unknown or mismatched rewind receipts keep the edit and cannot trigger another write', () => {
  for (const response of [
    "throw new Error('timeout')",
    "return { ...result, target: { targetUserMessageId: 'other' } }",
    "return { ...result, conversation: { messagesRemoved: 1, removedMessageIds: ['other'] } }",
    'return undefined',
  ]) {
    runChat(editScenario + `
      execute = async () => { ${response} }
      editor().onChange('edit')
      const confirm = editor().onConfirm
      confirm()
      confirm()
      await Bun.sleep(0)
      assert.equal(writes.length, 1)
      assert.equal(editor().visible, true)
      assert.equal(editor().value, 'edit')
      assert.equal(editor().disabled, true)
      assert.ok(editor().error)
      confirm()
      items = []
      accepted = true
      await flushEffects()
      await flushEffects()
      assert.equal(connections, 2, 'the old history controller must be replaced even when the receipt is lost')
      editor().onConfirm()
      await Bun.sleep(0)
      assert.equal(writes.length, 1)
      assert.equal(sends.length, 0)
      checkDraft()
    `, 'android')
  }
})

test('only a matching rewind followed by refreshed history sends the edited message once', () => {
  runChat(editScenario + `
    accepted = true
    editor().onChange('  replacement  ')
    editor().onConfirm()
    await Bun.sleep(0)
    assert.deepEqual(writes, [{
      path: '/api/sessions/computer-lifecycle/rewind',
      body: { targetUserMessageId: 'user-1', expectedContent: 'original', mode: 'conversation' },
    }])
    assert.equal(sends.length, 0)
    items = []
    await flushEffects()
    await flushEffects()
    await flushEffects()
    assert.deepEqual(sends, [{ type: 'user_message', content: 'replacement' }])
    assert.equal(editor().visible, false)
    checkDraft()
  `, 'android')
})

test('resync with a stale target, switched client or failed socket leaves the edit available', () => {
  for (const scenario of ['stale', 'switched', 'offline', 'cancel']) {
    runChat(editScenario + `
      const scenario = ${JSON.stringify(scenario)}
      accepted = scenario !== 'offline'
      editor().onChange('replacement')
      editor().onConfirm()
      await Bun.sleep(0)
      if (scenario !== 'stale') items = []
      if (scenario === 'switched') client = { ...client }
      if (scenario === 'cancel') editor().onClose()
      await flushEffects()
      await flushEffects()
      await flushEffects()
      assert.equal(writes.length, 1)
      assert.equal(sends.length, scenario === 'offline' ? 1 : 0)
      if (scenario !== 'cancel') {
        assert.equal(editor().visible, true, scenario)
        assert.equal(editor().value, 'replacement')
        assert.ok(editor().error)
      }
      if (scenario === 'switched') {
        assert.equal(editor().disabled, true)
        editor().onConfirm()
        await flushEffects()
        assert.equal(writes.length, 1)
        assert.equal(sends.length, 0)
        assert.equal(editor().value, 'replacement')
      }
      checkDraft()
    `, 'android')
  }
})
