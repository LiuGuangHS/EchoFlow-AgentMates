import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

function runChat(scenario: string, platform = 'ios') {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require(${JSON.stringify(import.meta.resolve('react'))})
    const drafts = new Map(), sends = [], copied = [], opened = []
    const host = { id: 'fixture', name: 'Fixture', auth: 'lan' }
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
    mock.module(${JSON.stringify(import.meta.resolve('../../state/AppContext'))}, () => ({ useApp: () => ({ drafts, startPhone() { phoneStarts++ } }), useConnection: () => ({ client, host, credential: 'fixture' }) }))
    const { SessionTransport: RealTransport, equivalentChatItem } = require(${JSON.stringify(import.meta.resolve('../../core/sessionTransport'))})
    mock.module(${JSON.stringify(import.meta.resolve('../../core/sessionTransport'))}, () => ({
      equivalentChatItem,
      SessionTransport: class {
        constructor(options) {
          if (createTransport) return channel = createTransport(options)
          this.options = options
          this.state = chat.createChatState(options.sessionId)
          channel = this
        }
        receive(frame) {
          const event = chat.parseServerEvent(frame)
          if (event) this.options.onState(this.state = chat.chatReducer(this.state, event))
        }
        start() { connections++; this.options.onConnection(initialConnection) }
        reconnect() { this.options.onConnection('reconnecting') }
        pause() { this.pauses = (this.pauses ?? 0) + 1 }
        resume(time) { resumes.push(time) }
        send(message) { return native.send(message) }
        dispose() {}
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
      cwd: new URL('../../../', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(String((error as { stderr?: Buffer }).stderr || error))
  }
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
      async get() { return { id: route.id } },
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
    putPendingTask(host.id, route.id, { content: 'first', attachments: [] })
    await enterChat()
    assert.equal(reads, 1)
    assert.deepEqual(sends, [])
    const messages = () => sends.filter(frame => frame.type === 'user_message')
    const stream = { type: 'stream_attached', epoch: 'phone', cack: 0 }
    async function sync() {
      await flushEffects()
      assert.equal(sockets.length, 1)
      const socket = sockets[0]
      socket.onopen()
      socket.receive({ ...stream, resumed: false, next: 1, last: 0 })
      socket.receive({ seq: 1, type: 'connected', sessionId: route.id })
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
    assert.deepEqual(messages(), [{ cseq: 1, type: 'user_message', content: 'first' }])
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

test.each(['missing', 'saved', 'other', 'corrected', 'confirmed'])('client replacement after first send keeps only the unconfirmed draft (%s)', outcome => {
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
    const saved = { ...submitted, id: 'saved:first', pending: false, awaitingReplay: false, delivery: undefined }
    if (outcome === 'confirmed') old.receive({
      type: 'user_message_replay', content: task.content, sessionReferences: [{ sessionId: reference.id }],
    })
    host.url = 'http://127.0.0.1:3458'
    client = { ...client }
    await enterChat()
    assert.notEqual(old, channel)
    channel.options.onState(channel.state)
    if (outcome === 'corrected') composer().onDraft('corrected')
    if (outcome === 'saved' || outcome === 'corrected') channel.options.onState({ ...channel.state, items: [saved] })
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
    channel.options.onState({ ...channel.state, configPending: false, runtime: desired })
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
  runChat(`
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

const editScenario = `
  host.auth = 'remote'
  const writes = []
  const target = { targetUserMessageId: 'user-1' }
  const result = { target, conversation: { messagesRemoved: 2, removedMessageIds: ['user-1', 'reply'] }, mode: 'conversation' }
  let execute = async () => result
  client = {
    host,
    async get() { return { id: 'computer-lifecycle', title: 'Fixture' } },
    async post(path, body) {
      if (body.dryRun) return result
      writes.push({ path, body })
      return execute()
    },
  }
  items = [{ id: 'user-1:0', sourceMessageId: 'user-1', type: 'user', text: 'original', editableText: 'original' }]
  await flushEffects()
  const box = composer()
  box.onDraft('unrelated draft')
  box.onAttachments([{ id: 'file', type: 'file', name: 'notes', bytes: 1 }])
  box.onReferences([computerUseReference])
  const list = view('FlatList')
  list.renderItem({ item: list.data[0] }).props.onLongPress(items[0], {})
  view('MessageMenu').onAction('edit')
  await Bun.sleep(0)
  const editor = () => view('EditResendSheet')
  assert.equal(editor().visible, true)
  function checkDraft() {
    assert.equal(composer().draft, 'unrelated draft')
    assert.equal(composer().attachments[0].id, 'file')
    assert.equal(composer().references[0].id, 'computer-use')
  }
`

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
        assert.equal(editor().visible, true)
        assert.equal(editor().value, 'replacement')
        assert.ok(editor().error)
      }
      checkDraft()
    `, 'android')
  }
})
