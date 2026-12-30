import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'
import { expoNavigation } from '../test/routeParams'

const setup = `
  const phone = { id: '@phone', name: '此手机', url: 'http://127.0.0.1:41877', auth: 'lan' }
  const desk = { id: 'desk', name: '书房电脑', url: 'https://desk.example.org', auth: 'remote' }
  const sessionId = 'e46a17fc-a381-42af-bab6-ed9d2135661b'
  let starts = 0, holds = 0, focused = true, loads = 0, viewAvailable = true
  const app = {
    ready: true, workspaceAvailable: true, registry: {}, phoneProject: '/private/project',
    drafts: new (require('./src/state/storage').Drafts)(),
    startPhone: async () => { starts++; return true },
  }
  const connection = {}
  function select(host, credential) {
    app.registry.selectedId = host.id
    Object.assign(connection, { host, credential, client: { host } })
  }
  select(phone, 'fixture-phone')
  mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => connection, pushTokens: {} }))
  const dashboard = { holdActivityScope() { holds++; return () => holds-- } }
  mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
  stub('./src/ui/home/Dashboard', 'Dashboard')
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), Button: 'Button', Loading: 'Loading', ScreenView: 'ScreenView', NavBar: 'NavBar',
    DangerRowButton: 'DangerRowButton',
    ListRow: 'ListRow', Group: 'Group', SectionHeader: 'SectionHeader', Segmented: 'Segmented', Separator: 'Separator',
    Icon: 'Icon', Mono: 'Mono', LargeTitle: 'LargeTitle', InlineError: 'InlineError', Footnote: 'Footnote', Switch: 'Switch',
    Sheet: 'Sheet', TextButton: 'TextButton', Spinner: 'Spinner', Callout: 'Callout', Card: 'Card', Input: 'TextInput',
  }))
  const back = new Set()
  const BackHandler = {
    addEventListener(name, fn) {
      assert.equal(name, 'hardwareBackPress')
      back.add(fn)
      return { remove: () => back.delete(fn) }
    },
  }
  const links = []
  const Linking = { async openURL(url) { links.push(url) } }
  mock.module('react-native', () => ({
    BackHandler, Linking, AppState, Image: 'Image', Pressable: 'Pressable', Alert: { alert: text => alerts.push(text) },
    View: 'View', ScrollView: 'ScrollView', Platform: { OS: 'android' },
  }))
  mock.module('expo-router', () => ({
    Redirect: 'Redirect',
    router: { push: target => navigation.push(target), dismissTo: target => navigation.push(target) },
    useLocalSearchParams: () => route,
    useRoute: () => route,
    useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]),
  }))
  mock.module('expo', () => ({
    requireNativeView(name) {
      assert.equal(name, 'EchoFlowLocalRuntime')
      if (!viewAvailable) throw Error('view missing')
      loads++
      return 'WorkspaceView'
    },
  }))
  const sockets = []
  const factory = via => options => {
    const socket = {
      via, options, readyState: 1, sent: [], closes: 0,
      send(data) { this.sent.push(data) },
      close() { this.closes++ },
    }
    sockets.push(socket)
    return socket
  }
  const wifi = { type: 'WIFI', isConnected: true }
  const cellular = { type: 'CELLULAR', isConnected: true }
  const networks = new Set()
  let readNetwork = async () => wifi
  mock.module('expo-network', () => ({
    getNetworkStateAsync: () => readNetwork(),
    addNetworkStateListener(listener) {
      networks.add(listener)
      return { remove: () => networks.delete(listener) }
    },
  }))
  mock.module('expo/fetch', () => ({ fetch: () => assert.fail('unexpected network request') }))
  const Directory = {}
  mock.module('expo-file-system', () => ({ Directory, File: 'File', Paths: {} }))
  globalThis.WebSocket = class {
    constructor(url, protocols, options) { return factory('native')({ url, ...options }) }
  }
  mock.module('./src/core/hostLink', () => ({
    HostLink: class {},
    hostLinks: { get: host => host.auth === 'remote' ? { socketFactory: factory(host.url) } : undefined },
  }))
  const entry = screen(require('./src/app/index').default)
  const home = screen(entry.render().type)
  const attach = tree => {
    const view = find(tree, 'WorkspaceView')
    const posts = []
    view.props.ref.current = { async postMessage(data) { posts.push(JSON.parse(data)) } }
    const send = message => view.props.onMessage({ nativeEvent: { data: JSON.stringify(message) } })
    send({ type: 'hello' })
    return { view, posts, send }
  }
  const open = node => {
    const mount = screen(node.type)
    const render = (current = node) => mount.render(current.props)
    return { ...attach(render()), render, dispose: mount.dispose }
  }
  function checkFocus(count) {
    assert.equal(holds, count)
    assert.equal(back.size, count)
  }
  function interact(page) {
    for (const target of ['settings', 'hosts', 'dashboard', 'phone'])
      page.send({ type: 'navigate', page: target })
    page.send({ type: 'files', sessionId })
    page.send({ type: 'file', sessionId, path: 'notes.md' })
    page.send({ type: 'external', url: 'https://example.org/project' })
    return [navigation.length, starts, links.length]
  }
  function appState(state) {
    AppState.currentState = state
    listeners.get('change')?.(state)
  }
`

test.each(['lan', 'remote'])('the focused paired document reports each network change immediately, without reconnecting (%s)', auth => {
  phoneScreen(setup + `
    const host = '${auth}' === 'remote' ? desk : { ...desk, url: 'http://192.168.1.2:3456', auth: 'lan' }
    select(host, 'fixture-desk')
    const page = open(home.render())
    assert.equal(networks.size, 0)
    page.send({ type: 'ready' })
    page.send({ type: 'ready' })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    socket.onopen()
    await tick()
    assert.equal(networks.size, 1)
    const [report] = networks
    const timers = new Set()
    globalThis.setTimeout = fn => { timers.add(fn); return fn }
    globalThis.clearTimeout = fn => timers.delete(fn)
    const changed = { type: 'networkChanged' }
    report(wifi)
    assert.deepEqual(page.posts.slice(1), [{ type: 'open', id: 1 }])
    report(cellular)
    assert.deepEqual(page.posts.slice(2), [changed])
    report({ ...cellular, isInternetReachable: false })
    report({ ...cellular, isConnected: false })
    report({ ...cellular, isConnected: false })
    report(wifi)
    assert.deepEqual(page.posts.slice(2), [changed, changed, changed])
    for (const settle of timers) settle()
    assert.equal(page.posts.length, 5)
    assert.equal(sockets.length, 1)
    assert.equal(socket.closes, 0)
    assert.deepEqual(socket.sent, [])
    page.send({ type: 'failed' })
    assert.equal(networks.size, 0)
    report(cellular)
    assert.equal(page.posts.length, 5)
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

const mutationSetup = setup + `
  const { ApiClient } = require('./src/core/client')
  const { beginSessionMutation, takeSessionStale } = require('./src/core/sessionStale')
  const notice = (state, id = sessionId) => ({ type: 'sessionInvalidated', sessionId: id, state })
  function connect(host, credential = 'fixture') {
    select(host, credential)
    connection.client = new ApiClient(host, credential)
    return new ApiClient(host, credential)
  }
`

test('covered workspaces receive only native invalidations for their own connection and keep their sockets', () => {
  phoneScreen(mutationSetup + `
    for (const host of [phone, desk, { ...desk, auth: 'lan', url: 'http://192.168.1.2:3456' }]) {
      const writer = connect(host)
      const page = open(home.render())
      page.send({ type: 'ready' })
      page.send({ type: 'connect', id: 1, sessionId })
      const socket = sockets.at(-1)
      focused = false
      page.render()
      checkFocus(0)
      page.send(notice('deleted'))
      beginSessionMutation(new ApiClient(host, 'other-credential'), sessionId)('deleted')
      beginSessionMutation(new ApiClient({ ...host }, 'fixture'), sessionId)('deleted')
      beginSessionMutation(writer, sessionId + '/other')('deleted')
      assert.deepEqual(page.posts.slice(1), [])
      const finish = beginSessionMutation(writer, sessionId)
      assert.deepEqual(page.posts.slice(1), [notice('pending')])
      finish()
      finish('deleted')
      focused = true
      page.render()
      assert.deepEqual(page.posts.slice(1), [notice('pending'), notice('changed')])
      assert.deepEqual(socket.sent, [])
      assert.equal(socket.closes, 0)
      assert.deepEqual(navigation, [])
      page.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('mutations during draft restoration survive a failed startup and reach the replacement welcome once', () => {
  phoneScreen(mutationSetup + `
    const restore = Promise.withResolvers()
    app.drafts = new (require('./src/state/storage').Drafts)({ getItem: () => restore.promise })
    const writer = connect(desk)
    const other = 'bb02a59d-39c8-4923-9025-6ac7977ff678'
    const page = open(home.render())
    const finish = beginSessionMutation(writer, sessionId)
    beginSessionMutation(writer, other)('deleted')
    assert.equal(takeSessionStale(desk.id, other, writer), true)
    assert.deepEqual(page.posts, [])
    restore.resolve(null)
    await tick()
    assert.equal(page.posts[0].type, 'welcome')
    assert.deepEqual(page.posts.slice(1), [notice('pending'), notice('deleted', other)])
    page.send({ type: 'failed' })
    await find(home.render(), 'Button', '重新打开工作区').props.onPress()
    const retry = open(home.render())
    await tick()
    page.dispose()
    assert.equal(retry.posts[0].type, 'welcome')
    assert.deepEqual(retry.posts.slice(1), [notice('pending'), notice('deleted', other)])
    retry.send({ type: 'ready' })
    retry.send({ type: 'ready' })
    finish()
    await tick()
    assert.deepEqual(retry.posts.slice(3), [notice('changed')])
    assert.equal(page.posts.length, 3)
    retry.dispose()
    const reopened = open(home.render())
    await tick()
    assert.deepEqual(reopened.posts.map(event => event.type), ['welcome'])
    reopened.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('a failed terminal post can be delivered on retry without repeating the native write', () => {
  phoneScreen(mutationSetup + `
    const writer = connect(desk)
    const page = open(home.render())
    page.send({ type: 'ready' })
    const finish = beginSessionMutation(writer, sessionId)
    page.view.props.ref.current.postMessage = async () => { throw Error('document lost') }
    finish('deleted')
    await tick()
    await find(home.render(), 'Button', '重新打开工作区').props.onPress()
    const retry = open(home.render())
    assert.deepEqual(retry.posts.slice(1), [notice('deleted')])
    retry.send({ type: 'ready' })
    finish()
    assert.deepEqual(retry.posts.slice(1), [notice('deleted')])
    assert.deepEqual(sockets, [])
    page.dispose()
    retry.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('a device switch and a credential rotation retire the old document and its pending delete', () => {
  phoneScreen(mutationSetup + `
    const old = connect(desk)
    const previous = open(home.render())
    const remove = beginSessionMutation(old, sessionId)
    const otherWriter = connect(phone)
    const other = open(home.render())
    beginSessionMutation(otherWriter, sessionId)()
    const replacement = connect(desk, 'rotated')
    const page = open(home.render())
    previous.dispose()
    other.dispose()
    const finish = beginSessionMutation(replacement, sessionId)
    remove('deleted')
    finish()
    assert.deepEqual(previous.posts.slice(1), [notice('pending')])
    assert.deepEqual(other.posts.slice(1), [notice('pending'), notice('changed')])
    assert.deepEqual(page.posts.slice(1), [notice('pending'), notice('changed')])
    assert.equal(takeSessionStale(desk.id, sessionId, old), false)
    assert.equal(takeSessionStale(desk.id, sessionId, replacement), true)
    assert.equal(takeSessionStale(phone.id, sessionId, otherWriter), true)
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('only real background transitions reach the live document, including under a native route', () => {
  phoneScreen(setup + `
    for (const host of [phone, desk, { ...desk, auth: 'lan', url: 'http://192.168.1.2:3456' }]) {
      select(host, 'fixture')
      const page = open(home.render())
      page.send({ type: 'ready' })
      const change = listeners.get('change')
      appState('active')
      appState('inactive')
      appState('active')
      listeners.get('blur')()
      listeners.get('focus')()
      focused = false
      page.render()
      assert.deepEqual(page.posts.slice(1), [])
      appState('background')
      appState('background')
      appState('inactive')
      const hidden = { type: 'visibility', active: false }
      assert.deepEqual(page.posts.slice(1), [hidden])
      appState('active')
      appState('active')
      focused = true
      page.render()
      const visible = { type: 'visibility', active: true }
      assert.deepEqual(page.posts.slice(1), [hidden, visible])
      page.view.props.onFailure()
      appState('background')
      appState('active')
      page.dispose()
      change('background')
      assert.deepEqual(page.posts.slice(1), [hidden, visible])
      assert.equal(listeners.size, 0)
    }
    home.dispose()
    entry.dispose()
  `)
})

test('a background phone workspace refreshes native notifications from dashboard activity without answering', () => {
  phoneScreen(setup + `
    const { DashboardPoller } = require('./src/core/dashboardSync')
    const { NotificationFallback } = require('./src/core/notificationFallback')
    const preferences = require('./src/state/preferences').migratePreferences(null)
    const fallback = new NotificationFallback()
    const notices = [], reads = []
    const delivery = {
      permitted: async () => true, presented: async () => [], dismiss: async () => {},
      schedule: async event => notices.push([event.kind, event.requestId]),
    }
    let activity = { id: sessionId, activityState: 'running' }
    connection.client.get = async path => {
      reads.push(path)
      return { sessions: [activity] }
    }
    const poller = new DashboardPoller(connection.client, {
      snapshot: snapshot => fallback.observe(snapshot, undefined, preferences, delivery),
      loading() {}, fresh() {}, error(message) { assert.equal(message, '') },
    }, undefined, async () => ({
      hostId: phone.id, sessions: [], total: 0, activity: [activity], checkedAt: Date.now(),
    }))
    dashboard.refresh = () => poller.refresh()
    const page = open(home.render())
    try {
      page.send({ type: 'ready' })
      page.send({ type: 'connect', id: 1, sessionId })
      const [socket] = sockets
      socket.onopen()
      const publish = message => socket.onmessage({ data: JSON.stringify(message) })
      poller.setScope('activity')
      poller.start()
      await tick()
      publish({ type: 'status', state: 'thinking' })
      listeners.get('blur')()
      publish({ type: 'status', state: 'idle' })
      appState('inactive')
      publish({ type: 'session_state', turnState: 'running' })
      assert.deepEqual(reads, [])
      appState('background')
      poller.setActive(false)
      socket.onmessage({ data: 'bad frame' })
      publish({ type: 'content_delta', text: 'permission_request' })
      publish({ type: 'pong' })
      assert.deepEqual(reads, [])
      activity = { id: sessionId, activityState: 'waiting', requestId: 'write', toolName: 'Write' }
      const request = { type: 'permission_request', requestId: 'write', toolName: 'Write', input: {} }
      publish(request)
      publish(request)
      await tick()
      assert.deepEqual(notices, [['decision', 'write']])
      activity = { id: sessionId, activityState: 'running' }
      publish({ type: 'permission_resolved', requestId: 'write', permissionType: 'tool' })
      await tick()
      activity = { id: sessionId, activityState: 'idle', terminalOutcome: 'completed', completedAt: 100 }
      publish({ type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
      publish({ type: 'status', state: 'idle' })
      await tick()
      assert.deepEqual(reads, Array(3).fill('/api/sessions/mobile-status'))
      assert.deepEqual(notices, [['decision', 'write'], ['completed', undefined]])
      assert.deepEqual(socket.sent, [])
      page.view.props.onFailure()
      publish(request)
      assert.equal(reads.length, 3)
    } finally {
      poller.stop()
      fallback.cancel()
      page.dispose()
      home.dispose()
      entry.dispose()
    }
  `)
})

test('only a background phone turn ending on the live document needs an extra activity read', () => {
  phoneScreen(setup + `
    let reads = 0
    dashboard.refresh = () => reads++
    for (const host of [phone, desk, { ...desk, auth: 'lan', url: 'http://192.168.1.2:3456' }]) {
      select(host, 'fixture')
      const page = open(home.render())
      try {
        page.send({ type: 'connect', id: 1, sessionId })
        const socket = sockets.at(-1)
        socket.onopen()
        const status = state => socket.onmessage({ data: JSON.stringify({ type: 'status', state }) })
        status('thinking')
        page.send({ type: 'ready' })
        appState('background')
        status('idle')
        appState('inactive')
        status('thinking')
        status('idle')
        focused = false
        page.render()
        appState('background')
        status('thinking')
        status('idle')
        focused = true
        page.render()
        appState('active')
        status('thinking')
        status('idle')
        assert.equal(reads, 1)
        assert.equal(page.posts.filter(event => event.type === 'message').length, 8)
        assert.deepEqual(socket.sent, [])
      } finally {
        page.dispose()
      }
    }
    assert.equal(listeners.size, 0)
    checkFocus(0)
    home.dispose()
    entry.dispose()
  `)
})

test('a document created in the background restores its tabs as hidden until the first foreground', () => {
  phoneScreen(setup + `
    appState('background')
    const page = open(home.render())
    assert.equal(page.posts[0].type, 'welcome')
    assert.deepEqual(page.posts.slice(1), [{ type: 'visibility', active: false }])
    page.send({ type: 'ready' })
    appState('active')
    assert.deepEqual(page.posts.slice(2), [{ type: 'visibility', active: true }])
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('tab restoration receives background changes between welcome and navigation readiness', () => {
  phoneScreen(setup + `
    const page = open(home.render())
    assert.equal(page.posts[0].type, 'welcome')
    appState('background')
    assert.deepEqual(page.posts.slice(1), [{ type: 'visibility', active: false }])
    page.send({ type: 'ready' })
    page.send({ type: 'ready' })
    appState('active')
    assert.deepEqual(page.posts.slice(1), [
      { type: 'visibility', active: false }, { type: 'visibility', active: true },
    ])
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('a background transition during draft restoration is delivered after welcome only if still away', () => {
  phoneScreen(setup + `
    for (const returned of [false, true]) {
      const restore = Promise.withResolvers()
      app.drafts = new (require('./src/state/storage').Drafts)({ getItem: () => restore.promise })
      const page = open(home.render())
      appState('background')
      if (returned) appState('active')
      assert.deepEqual(page.posts, [])
      restore.resolve(null)
      await tick()
      assert.equal(page.posts[0].type, 'welcome')
      const hidden = { type: 'visibility', active: false }
      assert.deepEqual(page.posts.slice(1), returned ? [] : [hidden])
      appState('active')
      assert.deepEqual(page.posts.slice(1), returned ? [] : [hidden, { type: 'visibility', active: true }])
      page.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('a paired document returning from the background notices a missed loss once, without replaying a turn', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    socket.onopen()
    await tick()
    const changed = { type: 'networkChanged' }
    const hidden = { type: 'visibility', active: false }
    const visible = { type: 'visibility', active: true }
    const [stale] = networks
    appState('background')
    listeners.get('blur')()
    const offline = { type: 'NONE', isConnected: false }
    readNetwork = async () => offline
    appState('active')
    assert.equal(networks.size, 0)
    listeners.get('focus')()
    listeners.get('focus')()
    appState('active')
    await tick()
    assert.equal(networks.size, 1)
    assert.deepEqual(page.posts.slice(2), [hidden, visible, changed])
    stale(cellular)
    const [report] = networks
    report(offline)
    report(cellular)
    assert.deepEqual(page.posts.slice(2), [hidden, visible, changed, changed])
    appState('background')
    readNetwork = async () => cellular
    appState('active')
    await tick()
    assert.deepEqual(page.posts.slice(2), [hidden, visible, changed, changed, hidden, visible])
    assert.equal(sockets.length, 1)
    assert.equal(socket.closes, 0)
    assert.deepEqual(socket.sent, [])
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('a refocused document reports an early network switch before the new baseline and never forwards it to a new address', () => {
  phoneScreen(setup + `
    select({ ...desk, auth: 'lan', url: 'http://192.168.1.2:3456' }, 'fixture-lan')
    const page = open(home.render())
    page.send({ type: 'ready' })
    await tick()
    focused = false
    page.render()
    const baseline = Promise.withResolvers()
    readNetwork = () => baseline.promise
    focused = true
    page.render()
    const [report] = networks
    report(cellular)
    assert.deepEqual(page.posts.slice(1), [{ type: 'networkChanged' }])
    baseline.resolve(wifi)
    await tick()
    report(cellular)
    assert.equal(page.posts.length, 2)
    listeners.get('blur')()
    readNetwork = async () => { throw Error('unavailable') }
    listeners.get('focus')()
    await tick()
    const [retry] = networks
    retry(cellular)
    assert.equal(page.posts.length, 2)
    select({ ...connection.host, url: 'http://192.168.1.3:3456' }, 'fixture-lan')
    page.dispose()
    readNetwork = async () => wifi
    const moved = open(home.render())
    moved.send({ type: 'ready' })
    await tick()
    retry(wifi)
    assert.equal(moved.posts.length, 1)
    assert.equal(page.posts.length, 2)
    moved.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('Android window refocus reports a type-only loss once without replaying an unacknowledged turn', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    socket.onopen()
    await tick()
    const data = JSON.stringify({ type: 'user_message', content: 'first', clientMessageId: 'f01e2031-beaa-4ae6-8ec9-4cd984fa17bf' })
    page.send({ type: 'send', id: 1, data })
    assert.deepEqual(socket.sent, [data])
    listeners.get('blur')()
    assert.equal(networks.size, 0)
    readNetwork = async () => ({ type: 'NONE' })
    listeners.get('focus')()
    await tick()
    const [report] = networks
    assert.deepEqual(page.posts.slice(2), [{ type: 'networkChanged' }])
    report({ type: 'NONE', isConnected: false })
    report(wifi)
    await tick()
    assert.deepEqual(page.posts.slice(2), [{ type: 'networkChanged' }, { type: 'networkChanged' }])
    assert.equal(sockets.length, 1)
    assert.equal(socket.closes, 0)
    assert.deepEqual(socket.sent, [data])
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('focus and connection changes discard stale Expo callbacks and pending baselines', () => {
  phoneScreen(setup + `
    for (const host of [phone, { ...desk, page: true }]) {
      select(host, 'fixture')
      const local = open(home.render())
      local.send({ type: 'ready' })
      assert.equal(networks.size, 0)
      local.dispose()
    }
    select(desk, 'fixture-desk')
    const page = open(home.render())
    const baseline = Promise.withResolvers()
    readNetwork = () => baseline.promise
    page.send({ type: 'ready' })
    assert.equal(networks.size, 1)
    const [covered] = networks
    covered(cellular)
    focused = false
    page.render()
    assert.equal(networks.size, 0)
    readNetwork = async () => wifi
    focused = true
    page.render()
    baseline.resolve(wifi)
    await tick()
    covered(wifi)
    assert.equal(networks.size, 1)
    assert.equal(page.posts.length, 1)
    const [beforeMove] = networks
    select({ ...desk, url: 'https://moved.example.org' }, 'fixture-rotated')
    const next = home.render()
    page.dispose()
    assert.equal(networks.size, 0)
    const moved = open(next)
    moved.send({ type: 'ready' })
    await tick()
    beforeMove(cellular)
    assert.equal(page.posts.length, 1)
    assert.equal(moved.posts.length, 1)
    const [report] = networks
    report(cellular)
    assert.deepEqual(moved.posts.slice(1), [{ type: 'networkChanged' }])
    moved.dispose()
    assert.equal(networks.size, 0)
    home.dispose()
    entry.dispose()
  `)
})

const exportSetup = setup + `
  const save = (page, id) => page.send({ type: 'saveExport', id, name: '夜色.echoflow-skin.zip', data: 'UEsDBAE=' })
  const pickers = [], created = [], written = []
  Directory.pickDirectoryAsync = () => {
    const selection = Promise.withResolvers()
    pickers.push(selection)
    return selection.promise
  }
  const folder = {
    list: () => [{ name: '夜色.echoflow-skin.zip', uri: 'content://fixture/old' }],
    createFile(name, mime) {
      created.push([name, mime])
      return { name, uri: 'content://fixture/new', size: 0, async write(bytes) { written.push(bytes) } }
    },
  }
`

test('a superseded document releases network, navigation and the native picker before React unmounts it', () => {
  phoneScreen(exportSetup + `
    const { hasWorkspace } = require('./src/ui/navigation')
    select(desk, 'fixture-desk')
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'backEnabled', enabled: true })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    const [stale] = networks
    assert.equal(hasWorkspace(desk.id), true)
    assert.equal(networks.size, 1)
    save(page, 2)
    app.drafts.workspace.bind(phone.id)
    assert.equal(hasWorkspace(desk.id), false)
    assert.equal(networks.size, 0)
    assert.equal(socket.closes, 1)
    assert.equal([...back][0](), false)
    stale(cellular)
    appState('background')
    appState('active')
    listeners.get('focus')()
    assert.equal(networks.size, 0)
    pickers.shift().resolve(folder)
    socket.onmessage({ data: 'stale' })
    socket.onclose({ code: 1000 })
    await tick()
    assert.deepEqual(created, [])
    assert.deepEqual(written, [])
    assert.deepEqual(page.posts.slice(1), [])
    page.dispose()
    assert.equal(socket.closes, 1)
    home.dispose()
    entry.dispose()
  `)
})

test('session Markdown reaches the native directory picker for the same phone or paired document', () => {
  phoneScreen(exportSetup + String.raw`
    const bytes = new TextEncoder().encode('# 旅行/计划\n\n## User\n\n出发 🌱\n')
    const data = require('./src/core/base64').bytesToBase64(bytes)
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      connection.client.request = async path => {
        assert.equal(path, '/api/sessions/' + sessionId + '/messages?mode=full')
        return { messages: [{ type: 'user', content: '出发 🌱' }] }
      }
      const page = open(home.render())
      assert.equal(page.posts[0].markdownExport, true)
      page.send({ type: 'ready' })
      page.send({ type: 'request', id: 1, method: 'GET', path: '/api/sessions/' + sessionId + '/messages?mode=full' })
      await tick()
      assert.equal(page.posts.at(-1).status, 200)
      page.send({ type: 'saveExport', id: 2, sessionId, name: '旅行-计划.md', data })
      assert.equal(pickers.length, 1)
      listeners.get('blur')()
      pickers.shift().resolve({ ...folder, list: () => [{ name: '旅行-计划.md', uri: 'content://fixture/old' }] })
      await tick()
      assert.deepEqual(created.splice(0), [['旅行-计划 (1).md', 'text/markdown']])
      assert.deepEqual(written.splice(0), [bytes])
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 2, status: 200 })
      listeners.get('focus')()
      page.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('the native directory picker saves the exported bytes before Android restores window focus', () => {
  phoneScreen(exportSetup + `
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      const page = open(home.render())
      assert.equal(page.posts[0].fileExport, true)
      page.send({ type: 'ready' })
      save(page, 1)
      assert.equal(pickers.length, 1)
      listeners.get('blur')()
      appState('background')
      pickers.shift().resolve(folder)
      await tick()
      assert.deepEqual(created.splice(0), [['夜色.echoflow-skin (1).zip', 'application/zip']])
      assert.deepEqual(written.splice(0), [new Uint8Array([80, 75, 3, 4, 1])])
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 1, status: 200 })
      appState('active')
      save(page, 2)
      await tick()
      assert.equal(pickers.length, 0)
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 2, status: 204 })
      listeners.get('focus')()
      save(page, 3)
      pickers.shift().reject({ code: 'ERR_PICKER_CANCELLED' })
      await tick()
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 3, status: 204 })
      save(page, 4)
      pickers.shift().reject(Error('content://fixture/private'))
      await tick()
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 4, status: 500 })
      assert.deepEqual(created, [])
      assert.deepEqual(alerts, [])
      page.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('a late directory choice cannot create a file for a cancelled, covered or replaced workspace', () => {
  phoneScreen(exportSetup + `
    select(desk, 'fixture-desk')
    for (const action of ['route', 'cancel', 'replace', 'remove', 'dispose', 'failed']) {
      const page = open(home.render())
      page.send({ type: 'ready' })
      save(page, 1)
      assert.equal(pickers.length, 1)
      if (action === 'route') {
        focused = false
        page.render()
        focused = true
        page.render()
      } else if (action === 'replace') app.drafts.workspace.bind(phone.id)
      else if (action === 'remove') await app.drafts.removeHost(desk.id)
      else if (action === 'dispose') page.dispose()
      else page.send({ type: action, id: 1 })
      pickers.shift().resolve(folder)
      await tick()
      assert.deepEqual(created, [], action)
      assert.deepEqual(written, [], action)
      const expected = action === 'route' ? [{ type: 'response', id: 1, status: 204 }] : []
      assert.deepEqual(page.posts.slice(1), expected, action)
      if (action !== 'dispose') page.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('camera permission granted after a route round trip cannot launch the old request', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    const launches = []
    const permission = Promise.withResolvers()
    let requested = false
    mock.module('expo-image-picker', () => ({
      requestCameraPermissionsAsync() {
        requested = true
        return permission.promise
      },
      launchCameraAsync() { launches.push('camera'); return { canceled: true } },
    }))
    mock.module('expo-document-picker', () => ({}))
    stub('expo-image-manipulator', 'ImageManipulator', 'SaveFormat')
    await import('./src/ui/chatMaterials')
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'pickImages', id: 1, source: 'camera' })
    await tick()
    assert.equal(requested, true)
    focused = false
    page.render()
    focused = true
    page.render()
    permission.resolve({ granted: true })
    await tick()
    assert.deepEqual(launches, [])
    assert.deepEqual(page.posts.at(-1), { type: 'response', id: 1, status: 200, body: [] })
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('an active camera or album can return before Android window focus, while new launches stay blocked', () => {
  phoneScreen(setup + `
    const picked = []
    const photo = { name: 'photo.jpg', data: 'YQ==' }
    mock.module('./src/ui/chatMaterials', () => ({
      async pickChatMaterial(source) {
        picked.push(source)
        listeners.get('blur')()
        appState('background')
        return [photo]
      },
    }))
    let id = 0
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      const page = open(home.render())
      page.send({ type: 'ready' })
      for (const source of ['camera', 'photos']) {
        const pick = async body => {
          page.send({ type: 'pickImages', id: ++id, source })
          await tick()
          assert.deepEqual(page.posts.at(-1), { type: 'response', id, status: 200, body })
        }
        const [previous] = networks
        await pick([photo])
        assert.equal(networks.size, 0)
        await pick([])
        appState('active')
        assert.equal(networks.size, 0)
        await pick([])
        listeners.get('focus')()
        listeners.get('focus')()
        await tick()
        assert.equal(networks.size, host === phone ? 0 : 1)
        previous?.(cellular)
        assert.equal(page.posts.at(-1).type, 'response')
      }
      appState('background')
      assert.equal(networks.size, 0)
      appState('active')
      assert.equal(networks.size, host === phone ? 0 : 1)
      page.dispose()
    }
    assert.deepEqual(picked, ['camera', 'photos', 'camera', 'photos'])
    home.dispose()
    entry.dispose()
  `)
})

test('the native photo picker is shared across devices and ignores a hidden document', () => {
  phoneScreen(setup + `
    const picked = []
    mock.module('./src/ui/chatMaterials', () => ({
      async pickChatMaterial(source) {
        picked.push(source)
        return [{ name: 'photo.jpg', uri: 'file:///cache', data: 'YQ==', type: 'image' }]
      },
    }))
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      const page = open(home.render())
      assert.equal(page.posts[0].photoPicker, true)
      page.send({ type: 'ready' })
      page.send({ type: 'pickImages', source: 'camera', id: 1 })
      await Bun.sleep(5)
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 1, status: 200, body: [{ name: 'photo.jpg', data: 'YQ==' }] })
      focused = false
      page.render()
      page.send({ type: 'pickImages', source: 'photos', id: 2 })
      await Bun.sleep(5)
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 2, status: 200, body: [] })
      focused = true
      page.render()
      listeners.get('blur')?.()
      page.send({ type: 'pickImages', source: 'camera', id: 3 })
      await tick()
      assert.deepEqual(page.posts.at(-1), { type: 'response', id: 3, status: 200, body: [] })
      page.dispose()
    }
    assert.deepEqual(picked, ['camera', 'camera'])
    home.dispose()
    entry.dispose()
  `)
})

test('the focused workspace opens activity for its bound device and respects a native project draft', () => {
  phoneScreen(setup + `
    const { canStartInWorkspace, openWorkspaceTarget } = require('./src/ui/navigation')
    const activity = { type: 'navigate', page: 'activity', host: 'other' }
    let previous
    for (const host of [phone, { ...desk, id: 'lan', auth: 'lan', url: 'http://192.168.1.2:3456' }, desk]) {
      select(host, 'fixture')
      const page = open(home.render())
      page.send({ type: 'ready' })
      previous?.send(activity)
      page.send(activity)
      assert.deepEqual(navigation.splice(0), [{ pathname: '/activity', params: { host: host.id } }])
      const navigate = (section, target = 'settings') => page.send({ type: 'navigate', page: target, section })
      for (const section of ['notifications', 'permissions', 'about']) {
        navigate(section)
        assert.deepEqual(navigation.pop(), { pathname: '/settings', params: { source: 'workspace', section } })
      }
      navigate()
      assert.deepEqual(navigation.pop(), { pathname: '/settings', params: { source: 'workspace' } })
      navigate('../hosts')
      navigate('about', 'hosts')
      navigate('permissions', 'activity')
      page.send({ type: 'navigate', page: 'activity?host=other' })
      focused = false
      page.render()
      navigate('notifications')
      page.send(activity)
      assert.deepEqual(navigation, [])
      if (host === phone) {
        const root = app.phoneProject
        app.drafts.set(host.id + ':new', 'native draft')
        assert.equal(canStartInWorkspace(host.id, root, root), false)
        assert.equal(canStartInWorkspace(host.id, root + '/other', root), true)
        assert.equal(openWorkspaceTarget(host.id, { type: 'new', workDir: root + '/other' }, root), true)
        assert.deepEqual(navigation.splice(0), ['/'])
        app.drafts.delete(host.id + ':new')
      }
      page.dispose()
      previous = page
      focused = true
    }
    home.dispose()
    entry.dispose()
  `)
})

test('only the ready document for the requested device receives navigation targets', () => {
  phoneScreen(setup + `
    const { openWorkspaceTarget } = require('./src/ui/navigation')
    const session = { type: 'session', sessionId, title: '继续任务' }
    for (const host of [phone, desk, { ...desk, id: 'lan', auth: 'lan' }]) {
      select(host, 'fixture')
      const page = open(home.render())
      const openTarget = target => openWorkspaceTarget(host.id, target)
      assert.equal(openTarget(session), false)
      page.send({ type: 'ready' })
      focused = false
      page.render()
      assert.equal(openWorkspaceTarget(host === phone ? desk.id : phone.id, session), false)
      app.drafts.set(host.id + ':' + sessionId, '未发送')
      assert.equal(openTarget(session), false)
      app.drafts.delete(host.id + ':' + sessionId)
      app.drafts.set(host.id + ':new', '待编辑')
      assert.equal(openTarget({ type: 'new' }), false)
      app.drafts.delete(host.id + ':new')
      const targets = [session, { type: 'scheduled' }, { type: 'new', workDir: 'D:/工作 区/%2F' }]
      for (const target of targets) assert.equal(openTarget(target), true)
      assert.deepEqual(page.posts.slice(1), targets.map(target => ({ type: 'target', target })))
      page.dispose()
      assert.equal(openTarget(session), false)
      assert.deepEqual(navigation.splice(0), ['/', '/', '/'])
      focused = true
    }
    assert.equal(sockets.length, 0)
    home.dispose()
    entry.dispose()
  `)
})

test.each(['lan', 'remote'])('the paired document opens the native viewer on its original connection (%s)', auth => {
  phoneScreen(setup + `
    const { BrowserSheet } = require('./src/ui/chat/BrowserSheet')
    const { ApiClient } = require('./src/core/client')
    const host = '${auth}' === 'remote' ? desk : { ...desk, url: 'http://192.168.1.2:3456', auth: 'lan' }
    select(host, 'fixture-desk')
    const target = { runId: 'run', tabId: 'a+b' }
    const tab = {
      ...target, sessionId, hostId: 'local', turnId: 'turn', messageId: 'msg', driver: 'builtin',
      state: 'active', action: 'open', revision: 1, sequence: 1, timestamp: 1,
    }
    const closed = { ...tab, state: 'closed', action: 'close', revision: 3, sequence: 3 }
    const viewerId = '00000000-0000-4000-8000-000000000001'
    const calls = []
    connection.client = new ApiClient(host, connection.credential, {
      async streamFetch(url, init) {
        calls.push({ url, ...init })
        const stream = new ReadableStream({
          start(controller) {
            const packet = { type: 'history', viewerId, canControl: true, events: [tab] }
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(packet) + '\\n\\n'))
          },
        })
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
      },
      async fetch(url, init) {
        calls.push({ url, ...init })
        return Response.json(init.method === 'POST' ? { ok: true } : [closed])
      },
    })
    const page = open(home.render())
    const browser = () => find(page.render(), BrowserSheet)
    const sheet = screen(BrowserSheet)
    let child
    try {
      page.send({ type: 'ready' })
      page.send({ type: 'connect', id: 1, sessionId })
      const [socket] = sockets
      socket.onopen()
      const publish = item => socket.onmessage({ data: JSON.stringify({
        type: 'browser_activity', sessionId, activities: [item, { ...tab, tabId: 'other' }],
      }) })
      const request = { type: 'browser', id: 1, target }
      publish(tab)
      assert.equal(browser(), undefined)
      assert.equal(page.posts[0].browserViewer, true)
      listeners.get('blur')()
      page.send(request)
      assert.equal(browser(), undefined)
      listeners.get('focus')()
      page.send(request)
      const viewer = browser()
      assert.ok(viewer, 'a paired card should present the existing native viewer')
      assert.equal(viewer.props.client, connection.client)
      assert.equal(viewer.props.onStop, undefined)
      sheet.render(viewer.props)
      const live = sheet.render(viewer.props).props.children
      child = screen(live.type)
      child.render(live.props)
      await tick()
      assert.equal(calls.length, 1)
      assert.equal(calls[0].headers.Accept, 'text/event-stream')
      const takeover = find(child.render(live.props), 'Button', '接管此标签页')
      takeover.props.onPress()
      takeover.props.onPress()
      await tick()
      assert.deepEqual(JSON.parse(calls[1].body), { action: 'takeover', viewerId, revision: 1 })
      listeners.get('blur')()
      publish(closed)
      listeners.get('focus')()
      assert.ok(browser())
      const recording = sheet.render(browser().props).props.children
      assert.notEqual(recording.key, live.key)
      child.dispose()
      assert.ok(calls[0].signal.aborted)
      child = screen(recording.type)
      child.render(recording.props)
      await tick()
      const endpoint = host.url + '/api/sessions/' + sessionId + '/workspace/browser?runId=run&tabId=a%2Bb'
      assert.deepEqual(calls.map(call => [call.method, call.url]), [
        ['GET', endpoint], ['POST', endpoint], ['GET', endpoint + '&replay=1'],
      ])
      assert.equal(find(child.render(recording.props), 'Button', '接管此标签页'), undefined)
      for (const call of calls) {
        assert.equal(call.headers.Authorization, 'Bearer fixture-desk')
        assert.equal(call.headers.Origin, host.auth === 'remote' ? host.url : undefined)
        assert.equal(call.redirect, 'error')
      }
      browser().props.onClose()
      assert.equal(browser(), undefined)
      page.send({ type: 'browser', id: 1 })
      assert.equal(browser().props.initialKey, undefined)
      assert.equal(browser().props.tabs.length, 2)
      const { openWorkspaceTarget } = require('./src/ui/navigation')
      assert.equal(openWorkspaceTarget(host.id, { type: 'session', sessionId: 'another' }), true)
      assert.equal(browser(), undefined)
      assert.deepEqual(navigation, ['/'])
      page.send(request)
      assert.ok(browser())
      focused = false
      page.render()
      page.send(request)
      assert.equal(browser(), undefined)
      focused = true
      page.render()
      assert.equal(browser(), undefined)
      assert.equal(sockets.length, 1)
      assert.equal(socket.closes, 0)
      assert.deepEqual(socket.sent, [])
      assert.equal(find(page.render(), 'WorkspaceView').props.ref, page.view.props.ref)
      assert.ok(!JSON.stringify(page.posts).includes('fixture-desk'))
      assert.ok(!JSON.stringify(page.posts).includes(viewerId))
    } finally {
      child?.dispose()
      sheet.dispose()
      page.dispose()
      home.dispose()
      entry.dispose()
    }
  `)
})

test('imports refresh the live phone workspace only after the native picker saves a file', () => {
  phoneScreen(setup + `
    const { notifyWorkspaceImported } = require('./src/ui/navigation')
    const page = open(home.render())
    const path = 'notes/测试 %2F.md'
    const notify = () => notifyWorkspaceImported(phone.id, sessionId, path)
    notify()
    page.send({ type: 'ready' })
    notifyWorkspaceImported(desk.id, sessionId, path)
    notify()
    page.dispose()
    notify()
    assert.deepEqual(page.posts.slice(1), [{ type: 'workspaceImported', sessionId, path }])
    select(desk, 'fixture')
    const paired = open(home.render())
    paired.send({ type: 'ready' })
    notifyWorkspaceImported(desk.id, sessionId, path)
    assert.deepEqual(paired.posts.slice(1), [])
    paired.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('legacy provider links preserve the device when redirecting to models', () => {
  phoneScreen(setup + `
    const Providers = require('./src/app/providers').default
    assert.equal(Providers().props.href, '/models')
    route.host = desk.id
    route.extra = 'ignored'
    assert.deepEqual(Providers().props.href, { pathname: '/models', params: { host: desk.id } })
    home.dispose()
    entry.dispose()
  `)
})

test('native navigation releases focus and returns to the original connected document', () => {
  phoneScreen(setup + `
    const node = home.render()
    const page = open(node)
    page.send({ type: 'ready' })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    assert.equal(socket.via, 'native')
    socket.onopen()
    checkFocus(1)
    assert.equal([...back][0](), false)
    page.send({ type: 'backEnabled', enabled: true })
    assert.equal([...back][0](), true)
    assert.equal(page.posts[0].projectRoot, app.phoneProject)
    assert.deepEqual(page.posts.slice(1), [{ type: 'open', id: 1 }, { type: 'back' }])
    page.send({ type: 'navigate', page: 'settings' })
    focused = false
    page.render()
    checkFocus(0)
    assert.equal(socket.closes, 0)
    focused = true
    assert.equal(home.render().key, node.key)
    assert.equal(find(page.render(home.render()), 'WorkspaceView').props.ref, page.view.props.ref)
    checkFocus(1)
    assert.equal(loads, 1)
    page.send({ type: 'send', id: 1, data: 'after return' })
    socket.onmessage({ data: 'reply' })
    assert.deepEqual(socket.sent, ['after return'])
    assert.deepEqual(page.posts.at(-1), { type: 'message', id: 1, data: 'reply' })
    assert.equal(sockets.length, 1)
    page.send({ type: 'navigate', page: 'hosts' })
    page.send({ type: 'navigate', page: 'dashboard' })
    page.send({ type: 'files', sessionId })
    assert.deepEqual(navigation, [
      { pathname: '/settings', params: { source: 'workspace' } }, '/hosts', '/dashboard',
      { pathname: '/files', params: { id: sessionId, host: '@phone', tab: 'all' } },
    ])
    const panel = screen(require('./src/app/dashboard').default)
    assert.equal(panel.render().type, 'Dashboard')
    app.workspaceAvailable = false
    assert.equal(panel.render().props.href, '/')
    panel.dispose()
    page.dispose()
    page.send({ type: 'navigate', page: 'hosts' })
    assert.equal(navigation.length, 4)
    assert.equal(socket.closes, 1)
    checkFocus(0)
    home.dispose()
    entry.dispose()
  `)
})

test('a covered workspace keeps requests, drafts and sockets live but cannot control the phone', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    const requests = []
    connection.client.request = (path, { signal }) => new Promise(resolve => requests.push({ path, signal, resolve }))
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'connect', id: 1, sessionId })
    const [socket] = sockets
    socket.onopen()
    page.send({ type: 'request', id: 2, method: 'GET', path: '/api/models' })
    focused = false
    page.render()
    checkFocus(0)
    assert.deepEqual(interact(page), [0, 0, 0])
    page.send({ type: 'backEnabled', enabled: true })
    page.send({ type: 'draft', composer: 'unsent', attachments: 'notes' })
    page.send({ type: 'send', id: 1, data: 'sync' })
    socket.onmessage({ data: 'update' })
    assert.equal(requests[0].signal.aborted, false)
    requests[0].resolve({ models: [] })
    await tick()
    assert.deepEqual(socket.sent, ['sync'])
    assert.deepEqual(page.posts.slice(2), [
      { type: 'message', id: 1, data: 'update' },
      { type: 'response', id: 2, status: 200, body: { models: [] } },
    ])
    focused = true
    assert.equal(find(page.render(), 'WorkspaceView').props.ref, page.view.props.ref)
    checkFocus(1)
    assert.equal([...back][0](), true)
    assert.deepEqual(page.posts.at(-1), { type: 'back' })
    assert.deepEqual(interact(page), [5, 1, 1])
    assert.deepEqual(navigation, [
      { pathname: '/settings', params: { source: 'workspace' } }, '/hosts', '/dashboard',
      { pathname: '/files', params: { host: desk.id, id: sessionId, tab: 'all' } },
      { pathname: '/file', params: { host: desk.id, id: sessionId, path: 'notes.md' } },
    ])
    assert.deepEqual(requests.map(r => r.path), ['/api/models'])
    assert.equal(sockets.length, 1)
    assert.equal(socket.closes, 0)
    page.dispose()
    assert.equal(socket.closes, 1)
    const restored = open(home.render())
    assert.equal(restored.posts[0].composer, 'unsent')
    assert.equal(restored.posts[0].attachments, 'notes')
    restored.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('workspace interaction requires an active app and both route and Android window focus', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    focused = false
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'backEnabled', enabled: true })
    assert.deepEqual(interact(page), [0, 0, 0])
    listeners.get('blur')?.()
    focused = true
    page.render()
    assert.deepEqual(interact(page), [0, 0, 0])
    assert.equal([...back][0](), false)
    listeners.get('focus')?.()
    for (const state of [null, 'inactive', 'background']) {
      AppState.currentState = state
      listeners.get('change')?.(state)
      assert.deepEqual(interact(page), [0, 0, 0])
      assert.equal([...back][0](), false)
    }
    AppState.currentState = 'active'
    listeners.get('change')?.('active')
    assert.deepEqual(interact(page), [5, 1, 1])
    assert.equal([...back][0](), true)
    page.dispose()
    checkFocus(0)
    assert.equal(listeners.size, 0)
    assert.deepEqual(interact(page), [5, 1, 1])
    home.dispose()
    entry.dispose()
  `)
})

test.each([false, true])('a delayed browser failure cannot show an alert after leaving the route (refocused %s)', refocused => {
  phoneScreen(setup + `
    const page = open(home.render())
    let fail
    Linking.openURL = () => new Promise((_, reject) => { fail = reject })
    page.send({ type: 'external', url: 'https://example.org/project' })
    focused = false
    page.render()
    if (${refocused}) {
      focused = true
      page.render()
    }
    fail(Error('missing browser'))
    await tick()
    assert.deepEqual(alerts, [])
    page.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('web links use the phone browser and leave the working document in place', () => {
  phoneScreen(setup + `
    const page = open(home.render())
    const link = url => page.send({ type: 'external', url })
    link('https://example.org/key')
    for (const bad of ['file:///tmp/notes', 'intent://install', 'javascript:alert(1)', 'https://name:password@example.org/', '../tasks.md', null]) link(bad)
    assert.deepEqual(links, ['https://example.org/key'])
    assert.equal(find(page.render(home.render()), 'WorkspaceView').props.ref, page.view.props.ref)
    Linking.openURL = async () => { throw Error('missing browser') }
    link('https://example.org/project')
    await tick()
    assert.equal(alerts.length, 1)
    page.dispose()
    link('https://example.org/late')
    await tick()
    assert.equal(alerts.length, 1)
    home.dispose()
    entry.dispose()
  `)
})

test('switching devices restores only that device’s unsent desktop composer, never its outgoing requests', () => {
  phoneScreen(setup + `
    const composer = JSON.stringify({ input: 'keep me', workDir: '/private/project/A', mentions: [], team: true })
    const attachments = JSON.stringify([{ name: 'notes.md' }])
    const local = open(home.render())
    local.send({ type: 'draft', composer, attachments })
    local.dispose()
    select(desk, 'fixture-desk')
    const paired = open(home.render())
    assert.equal(paired.posts[0].composer, undefined)
    paired.send({ type: 'draft', composer: 'desk-only', host: phone.id })
    paired.dispose()
    local.send({ type: 'draft', composer: null })
    select(phone, 'fixture-phone')
    const restored = open(home.render())
    assert.equal(restored.posts[0].composer, composer)
    assert.equal(restored.posts[0].attachments, attachments)
    restored.send({ type: 'draft', composer: 'edited' })
    restored.dispose()
    const updated = open(home.render())
    assert.equal(updated.posts[0].composer, 'edited')
    assert.equal(updated.posts[0].attachments, attachments)
    updated.send({ type: 'draft', composer: null })
    updated.dispose()
    const cleared = open(home.render())
    assert.equal(cleared.posts[0].composer, undefined)
    assert.equal(cleared.posts[0].attachments, undefined)
    cleared.dispose()
    app.drafts.removeHost(desk.id)
    select(desk, 'fixture-desk')
    const forgotten = open(home.render())
    assert.equal(forgotten.posts[0].composer, undefined)
    assert.equal(sockets.length, 0)
    forgotten.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('output files use the bound device and return to the same document on both phone and paired hosts', () => {
  phoneScreen(setup + expoNavigation + `
    const { useFileRouteParams } = require('./src/ui/files/useFileRouteParams')
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      const node = home.render()
      const page = open(node)
      page.send({ type: 'ready' })
      const message = { type: 'file', sessionId, path: 'tasks.md', host: 'other' }
      for (const path of ['tasks.md', '输出/notes #1%20.md', '%2e%2e/literal%2F.md', 'docs/100%.md']) {
        page.send({ ...message, path })
        const target = navigation.pop()
        assert.equal(target.pathname, '/file')
        const params = routeParams(target)
        assert.deepEqual(params, { id: sessionId, host: host.id, path })
        Object.assign(route, params)
        assert.deepEqual(useFileRouteParams(), { id: sessionId, host: host.id, path })
      }
      focused = false
      page.render()
      checkFocus(0)
      focused = true
      assert.equal(find(page.render(home.render()), 'WorkspaceView').props.ref, page.view.props.ref)
      page.dispose()
      page.send(message)
      assert.equal(navigation.length, 0)
    }
    home.dispose()
    entry.dispose()
  `)
})

const settingsSetup = (isH5 = false) => setup + `
  mock.module('expo-constants', () => ({ default: {} }))
  mock.module('./modules/echoflow-android-update', () => ({ androidUpdateNotice: async () => null }))
  mock.module('./src/state/h5', () => ({ isH5: ${isH5} }))
  mock.module('./src/state/PushRegistrationContext', () => ({
    usePushRegistration() {}, useRetryPushRegistration() {},
  }))
  const preferences = require('./src/state/preferences').migratePreferences(null)
  mock.module('./src/state/PreferencesContext', () => ({ usePreferences: () => ({ preferences }) }))
  mock.module('./src/ui/settings/useDutyStatus', () => ({ useDutyStatus: () => null, requestBackgroundRunning() {} }))
  const permissions = { notifications: null, channels: {} }
  mock.module('./src/ui/settings/useSystemPermissions', () => ({ useSystemPermissions: () => permissions }))
  mock.module('./src/ui/theme', () => ({ useTheme: () => ({ appearance: 'system' }), errorText: String }))
  const systemSettings = []
  mock.module('./src/core/systemPermissions', () => ({
    openNotificationSettings: async () => systemSettings.push('notifications'),
    openAppSettings: async () => systemSettings.push('permissions'),
    openChannelSettings() {}, requestNotificationStatus() {}, scheduleTestNotification() {},
  }))
  stub('./src/ui/Logo', 'Logo')
  stub('./src/ui/profile/ProfileEntry', 'ProfileEntry')
  stub('./src/ui/settings/QuietHoursSheet', 'QuietHoursSheet')
  mock.module('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle', Path: 'Path' }))
  const { DeliveryCard } = require('./src/ui/settings/DeliveryCard')
  const Settings = require('./src/app/settings').default
`

test('phone settings scroll to the requested section once, leaving links and regular settings undisturbed', () => {
  phoneScreen(settingsSetup() + `
    function check(source, section, expected) {
      Object.assign(route, { source, section })
      const settings = screen(Settings)
      const scroll = find(settings.render(), 'ScrollView')
      const positions = []
      scroll.props.ref.current = { scrollTo: value => positions.push(value.y) }
      const children = scroll.props.children.flatMap(child =>
        child?.type === React.Fragment ? child.props.children : child
      )
      const sections = [
        [DeliveryCard, undefined, 96],
        ['SectionHeader', '系统权限', 770],
        ['SectionHeader', '关于', 1150],
      ]
      for (const [type, title, y] of sections) {
        const layout = children.find(item => find(item, type, title))?.props.onLayout
        layout?.({ nativeEvent: { layout: { y } } })
        layout?.({ nativeEvent: { layout: { y: y + 17 } } })
      }
      assert.deepEqual(positions, expected, String(section))
      settings.dispose()
    }
    check('workspace', 'permissions', [770])
    check('workspace', 'about', [1150])
    check('workspace', 'notifications', [96])
    check('workspace', undefined, [])
    check('workspace', ['permissions', 'about'], [])
    check('workspace', 'unknown', [])
    check(undefined, 'about', [])
    app.workspaceAvailable = false
    check('workspace', 'permissions', [])
    home.dispose()
    entry.dispose()
  `)
})

test('H5 settings ignore native section links and keep system actions hidden', () => {
  phoneScreen(settingsSetup(true) + `
    for (const section of ['notifications', 'permissions', 'about']) {
      Object.assign(route, { source: 'workspace', section })
      const settings = screen(Settings)
      const tree = settings.render()
      assert.equal(find(tree, DeliveryCard), undefined)
      assert.equal(find(tree, 'SectionHeader', '系统权限'), undefined)
      const entries = find(tree, 'ScrollView').props.children
      const about = entries.find(item => find(item, 'SectionHeader', '关于'))
      assert.equal(about.props.onLayout, undefined)
      assert.deepEqual(systemSettings, [])
      settings.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test('notification deep links expand the existing diagnostics once and keep manual collapse available', () => {
  phoneScreen(settingsSetup() + `
    for (const [source, section, expected] of [
      ['workspace', 'notifications', true], ['workspace', 'permissions', false],
      ['workspace', 'about', false], ['workspace', undefined, false], [undefined, 'notifications', false],
    ]) {
      Object.assign(route, { source, section })
      const settings = screen(Settings)
      const card = screen(DeliveryCard)
      const header = () => find(card.render(find(settings.render(), DeliveryCard).props), 'Pressable').props
      assert.equal(header().accessibilityState.expanded, expected)
      header().onPress()
      assert.equal(header().accessibilityState.expanded, !expected)
      assert.deepEqual(systemSettings, [])
      assert.deepEqual(navigation, [])
      assert.deepEqual(links, [])
      card.dispose()
      settings.dispose()
    }
    home.dispose()
    entry.dispose()
  `)
})

test.each(['phone', 'desk'])('Android back returns from phone settings to the same workspace before forwarding back to the renderer (%s)', device => {
  phoneScreen(settingsSetup() + `
    const { resolveHref } = require('expo-router/build/link/href')
    const { getStateFromPath } = require('expo-router/build/fork/getStateFromPath')
    const { StackRouter, StackActions } = require('expo-router/build/react-navigation/routers/StackRouter')
    const CommonActions = require('expo-router/build/react-navigation/routers/CommonActions')
    mock.module('expo-router/build/react-navigation/native/index.js', () => ({ CommonActions }))
    const system = screen(require('expo-router/build/fork/useBackButton.native').useBackButton)
    const router = StackRouter({ initialRouteName: 'index' })
    const root = { name: 'index', key: 'original' }
    let stack = { key: 'root', index: 0, routeKeySeq: 1, routeNames: ['index', 'settings'], routes: [root] }
    const dispatchSync = action => {
      stack = router.getStateForAction(stack, action, { routeGetIdList: {} }).state
    }
    system.render({ current: { canGoBack: () => stack.index > 0, dispatchSync } })
    const pressBack = () => [...back].reverse().some(listener => listener())
    function returnFromSystemSettings(section) {
      assert.deepEqual(systemSettings.splice(0), [section])
      appState('background')
      permissions.notifications = { status: 'granted' }
      appState('active')
    }
    permissions.notifications = { status: 'denied', canAskAgain: false }
    const host = '${device}' === 'phone' ? phone : desk
    select(host, 'fixture')
    const page = open(home.render())
    page.send({ type: 'ready' })
    page.send({ type: 'backEnabled', enabled: true })
    for (const section of ['notifications', 'permissions', 'about']) {
      page.send({ type: 'navigate', page: 'settings', section })
      const href = resolveHref(navigation.pop())
      assert.equal(href, '/settings?source=workspace&section=' + section)
      const [target] = getStateFromPath(href, { screens: { settings: 'settings' } }).routes
      dispatchSync(StackActions.push(target.name, target.params))
      Object.assign(route, stack.routes[stack.index].params)
      focused = false
      page.render()
      const settings = screen(Settings)
      const tree = settings.render()
      assert.ok(find(tree, 'LargeTitle', '手机设置'))
      if (section === 'notifications') {
        const card = screen(DeliveryCard)
        const details = card.render(find(tree, DeliveryCard).props)
        find(details, 'Button', '打开系统设置').props.onPress()
        returnFromSystemSettings(section)
        const refreshed = card.render(find(settings.render(), DeliveryCard).props)
        assert.ok(find(refreshed, 'Button', '测试通知'))
        find(refreshed, 'Pressable').props.onPress()
        const folded = card.render(find(settings.render(), DeliveryCard).props)
        assert.equal(find(folded, 'Button', '测试通知'), undefined)
        card.dispose()
      } else if (section === 'permissions') {
        const group = find(tree, 'ScrollView').props.children.find(item => find(item, 'SectionHeader', '系统权限'))
        const camera = find(group, 'Group').props.children.find(item => item.props.title === '相机')
        camera.props.onPress()
        returnFromSystemSettings(section)
      }
      assert.equal(stack.routes[stack.index].name, 'settings')
      assert.equal(stack.routes[stack.index].params.section, section)
      assert.deepEqual(navigation, [])
      assert.equal(pressBack(), true)
      assert.equal(stack.routes[stack.index].key, root.key)
      settings.dispose()
      focused = true
      assert.equal(entry.render().key, host.id)
      assert.equal(find(page.render(home.render()), 'WorkspaceView').props.ref, page.view.props.ref)
      const count = page.posts.length
      assert.equal(pressBack(), true)
      assert.deepEqual(page.posts.slice(count), [{ type: 'back' }])
    }
    assert.equal(loads, 1)
    page.dispose()
    system.dispose()
    assert.equal(back.size, 0)
    home.dispose()
    entry.dispose()
  `)
})

test.each(['lan', 'remote', 'local'])('only the matching ready workspace receives device settings controls (%s)', auth => {
  phoneScreen(setup + `
    const { openWorkspaceSettings } = require('./src/ui/navigation')
    const host = '${auth}' === 'local' ? phone : { ...desk, auth: '${auth}' }
    select(host, 'fixture-device')
    stub('./src/ui/home/parts', 'StatusDot', 'useNow')
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/computer/parts', 'SettingRow', 'GaugeGlyph')
    stub('./src/ui/computer/PermissionSheet', 'PermissionSheet')
    stub('./src/ui/settings/AutoAnswerSheet', 'AutoAnswerSheet')
    mock.module('./src/ui/computer/useComputerValues', () => ({
      useComputerValues: () => ({ values: { mode: 'default', autoQuestion: { enabled: false }, errors: {} } }),
    }))
    const device = screen(require('./src/ui/computer/DeviceSettings').DeviceSettings)
    const row = (title, owner = host) => find(device.render({ host: owner, client: null, error: '' }), 'SettingRow', title).props
    const page = open(home.render())
    assert.equal(openWorkspaceSettings(host.id, 'general', 'effort'), false)
    row('思考强度').onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: host.id } })
    if (host.auth === 'remote') assert.equal(row('权限').onPress, undefined)
    page.send({ type: 'ready' })
    focused = false
    page.render()
    for (const [title, control] of [['权限', 'permission'], ['思考强度', 'effort'], ['提问没人回，AI 代答', 'autoQuestion']]) {
      row(title).onPress()
      assert.deepEqual(page.posts.pop(), { type: 'settings', tab: 'general', control })
      assert.equal(navigation.pop(), '/')
    }
    row('模型').onPress()
    assert.deepEqual(page.posts.pop(), { type: 'settings', tab: 'providers' })
    assert.equal(navigation.pop(), '/')
    assert.equal(openWorkspaceSettings(host.id, 'providers', 'permission'), true)
    assert.deepEqual(page.posts.pop(), { type: 'settings', tab: 'providers' })
    assert.equal(navigation.pop(), '/')
    const other = { ...desk, id: 'other' }
    row('思考强度', other).onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: other.id } })
    assert.equal(row('权限', other).onPress, undefined)
    assert.equal(page.posts.length, 1)
    page.dispose()
    assert.equal(openWorkspaceSettings(host.id, 'general', 'autoQuestion'), false)
    assert.deepEqual(navigation, [])
    device.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('dashboard model configuration returns to the live settings tab only for its own device', () => {
  phoneScreen(settingsSetup() + `
    const settings = screen(Settings)
    for (const host of [phone, desk]) {
      select(host, 'fixture')
      app.workspaceAvailable = true
      const page = open(home.render())
      page.send({ type: 'navigate', page: 'settings' })
      const target = navigation.pop()
      assert.equal(target.pathname, '/settings')
      route.source = target.params.source
      const native = settings.render()
      assert.ok(find(native, 'LargeTitle', '手机设置'))
      assert.ok(find(native, 'SectionHeader', '手机任务面板外观'))
      assert.equal(find(native, 'ListRow', '模型配置'), undefined)
      assert.ok(find(native, DeliveryCard))
      assert.ok(find(native, 'ListRow', '切换设备'))
      delete route.source
      find(settings.render(), 'ListRow', '模型配置').props.onPress()
      assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: host.id } })
      page.send({ type: 'ready' })
      focused = false
      page.render()
      find(settings.render(), 'ListRow', '模型配置').props.onPress()
      assert.deepEqual(navigation.splice(0), ['/'])
      assert.deepEqual(page.posts.slice(1), [{ type: 'settings', tab: 'providers' }])
      const { openDeviceSettings } = require('./src/ui/navigation')
      const other = host === phone ? desk : phone
      openDeviceSettings(other.id, 'providers')
      assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: other.id } })
      assert.equal(page.posts.length, 2)
      focused = true
      assert.equal(find(page.render(home.render()), 'WorkspaceView').props.ref, page.view.props.ref)
      page.dispose()
      find(settings.render(), 'ListRow', '模型配置').props.onPress()
      assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: host.id } })
      app.workspaceAvailable = false
      route.source = 'workspace'
      assert.ok(find(settings.render(), 'ListRow', '模型配置'))
    }
    settings.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('a paired-only Android build opens the saved computer without offering a local runtime', () => {
  phoneScreen(setup + `
    delete app.startPhone
    delete app.phoneProject
    select(desk, 'fixture-desk')
    const page = open(home.render())
    assert.equal(page.posts[0].canStartPhone, false)
    assert.equal(page.posts[0].remote, true)
    assert.equal(page.posts[0].projectRoot, undefined)
    page.send({ type: 'ready' })
    page.send({ type: 'navigate', page: 'phone' })
    assert.equal(starts, 0)
    page.send({ type: 'navigate', page: 'hosts' })
    assert.deepEqual(navigation, ['/hosts'])
    page.dispose()
  `)
})

test('each device, address and credential owns its renderer, requests, socket and native targets', () => {
  phoneScreen(setup + `
    const local = entry.render()
    const phonePage = open(home.render())
    phonePage.send({ type: 'navigate', page: 'models' })
    assert.deepEqual(navigation, [], 'the renderer owns model settings')
    select(desk, 'fixture-desk')
    const paired = entry.render()
    assert.notEqual(paired.key, local.key)
    phonePage.dispose()
    home.dispose()
    const remote = screen(paired.type)
    const before = remote.render()
    let pending
    connection.client.request = (_, { signal }) => new Promise(resolve => { pending = { signal, resolve } })
    const old = open(before)
    old.send({ type: 'ready' })
    old.send({ type: 'request', id: 1, method: 'GET', path: '/api/models' })
    old.send({ type: 'connect', id: 2, sessionId })
    assert.equal(sockets[0].via, desk.url)
    assert.equal(old.posts[0].projectRoot, undefined)
    assert.equal(old.posts[0].canStartPhone, true)
    assert.equal(old.posts[0].remote, true)
    select({ ...desk, url: 'https://moved.example.org' }, 'fixture-desk')
    const moved = remote.render()
    assert.notEqual(moved.key, before.key)
    old.dispose()
    assert.equal(pending.signal.aborted, true)
    assert.equal(sockets[0].closes, 1)
    const page = open(moved)
    pending.resolve({ stale: true })
    sockets[0].onmessage({ data: 'stale' })
    old.send({ type: 'navigate', page: 'hosts' })
    await tick()
    assert.equal(old.posts.length, 1)
    assert.equal(page.posts.length, 1)
    page.send({ type: 'connect', id: 1, sessionId })
    assert.equal(sockets[1].via, connection.host.url)
    assert.equal(sockets[1].options.url, 'wss://moved.example.org/ws/' + sessionId)
    select(connection.host, 'fixture-rotated')
    const rotated = remote.render()
    assert.notEqual(rotated.key, moved.key)
    assert.ok(!String(rotated.key).includes(connection.credential))
    page.dispose()
    const current = open(rotated)
    current.send({ type: 'connect', id: 1, sessionId })
    assert.equal(sockets[2].options.headers.Authorization, 'Bearer fixture-rotated')
    current.send({ type: 'navigate', page: 'models' })
    current.send({ type: 'files', sessionId })
    current.send({ type: 'navigate', page: 'phone' })
    assert.equal(starts, 1)
    assert.deepEqual(navigation, [
      { pathname: '/files', params: { host: desk.id, id: sessionId, tab: 'all' } },
    ])
    current.dispose()
    assert.deepEqual(sockets.map(socket => socket.closes), [1, 1, 1])
    checkFocus(0)
    remote.dispose()
    entry.dispose()
  `)
})

test('loading credentials waits, missing credentials or a missing device use the native dashboard', () => {
  phoneScreen(setup + `
    connection.client = null
    connection.credential = undefined
    assert.ok(find(home.render(), 'Loading'))
    connection.error = 'credentials unavailable'
    assert.equal(home.render().type, 'Dashboard')
    connection.error = ''
    select(desk, '')
    assert.equal(home.render().type, 'Dashboard')
    connection.host = undefined
    assert.equal(home.render().type, 'Dashboard')
    assert.equal(loads, 0)
    select(desk, 'fixture-desk')
    viewAvailable = false
    const node = home.render()
    const unavailable = screen(node.type)
    assert.equal(unavailable.render(node.props).type, 'Dashboard')
    checkFocus(0)
    unavailable.dispose()
    home.dispose()
    entry.dispose()
  `)
})

test('renderer failure, retry and startup timeout release resources and leave the native routes available', () => {
  phoneScreen(setup + `
    const timers = new Set()
    globalThis.setTimeout = fn => { timers.add(fn); return fn }
    globalThis.clearTimeout = fn => timers.delete(fn)
    const page = open(home.render())
    assert.equal(timers.size, 1)
    page.send({ type: 'ready' })
    assert.equal(timers.size, 0)
    page.send({ type: 'connect', id: 1, sessionId })
    page.view.props.onFailure()
    page.send({ type: 'ready' })
    const { openSession } = require('./src/ui/navigation')
    openSession(phone.id, sessionId)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { host: phone.id, id: sessionId } })
    const fallback = home.render()
    assert.ok(find(fallback, 'InlineError'))
    page.dispose()
    assert.equal(sockets[0].closes, 1)
    checkFocus(0)
    find(fallback, 'Button', '切换设备').props.onPress()
    find(fallback, 'Button', '打开手机任务面板').props.onPress()
    assert.deepEqual(navigation, ['/hosts', '/dashboard'])
    await find(fallback, 'Button', '重新打开工作区').props.onPress()
    assert.equal(starts, 1)
    const retry = open(home.render())
    assert.equal(retry.posts[0].type, 'welcome')
    page.send({ type: 'navigate', page: 'settings' })
    page.view.props.onFailure()
    assert.equal(navigation.length, 2, 'the old view cannot control the retry')
    assert.equal(find(home.render(), 'InlineError'), undefined)
    checkFocus(1)
    const [expire] = timers
    expire()
    assert.ok(find(home.render(), 'InlineError'))
    retry.dispose()
    assert.equal(timers.size, 0)
    checkFocus(0)
    home.dispose()
    entry.dispose()
  `)
})

test('a failed handshake or native write retries only the selected computer', () => {
  phoneScreen(setup + `
    select(desk, 'fixture-desk')
    const page = open(home.render())
    page.send({ type: 'failed' })
    const retry = find(home.render(), 'Button', '重新打开工作区')
    page.dispose()
    await retry.props.onPress()
    const next = open(home.render())
    assert.equal(next.posts[0].name, desk.name)
    assert.equal(starts, 0)
    next.send({ type: 'ready' })
    next.view.props.ref.current.postMessage = async () => { throw Error('document closed') }
    next.send({ type: 'backEnabled', enabled: true })
    assert.equal([...back][0](), true)
    await tick()
    assert.ok(find(home.render(), 'InlineError'))
    assert.equal(require('./src/ui/navigation').openWorkspaceTarget(desk.id, { type: 'scheduled' }), false)
    next.dispose()
    checkFocus(0)
    home.dispose()
    entry.dispose()
  `)
})
