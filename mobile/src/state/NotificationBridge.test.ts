import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

function runBridge(body: string, platform = 'android') {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const cleanups = []
    const events = new Map()
    const listen = (name, callback) => {
      events.set(name, callback)
      return { remove: () => events.delete(name) }
    }
    const changes = new Set()
    const appState = {
      currentState: 'active',
      addEventListener(name, listener) {
        assert.equal(name, 'change')
        changes.add(listener)
        events.set(name, state => {
          appState.currentState = state
          for (const change of changes) change(state)
        })
        return { remove() {
          changes.delete(listener)
          if (!changes.size) events.delete(name)
        } }
      },
    }
    const resume = () => events.get('change')('active')
    const receive = () => events.get('onAddressChange')()
    const first = 'A'.repeat(64), second = 'B'.repeat(64), third = 'C'.repeat(64)
    const pending = { laptop: first, invalid: 'https://untrusted.test' }
    const calls = [], acknowledged = []
    const hold = Promise.withResolvers()
    const last = Promise.withResolvers()
    const duty = {
      addListener: listen,
      pendingAddresses: () => ({ ...pending }),
      confirmAddress(id, proof) {
        acknowledged.push(proof)
        if (pending[id] === proof) delete pending[id]
      },
    }
    const app = {
      ready: true, registry: { hosts: [] },
      async recoverAddress(notice, signal) {
        if (app.error) return
        assert.equal(notice.hostId, 'laptop')
        calls.push(notice.addressProof)
        if (notice.addressProof === first) await hold.promise
        if (notice.addressProof === second && calls.length === 2) throw Error('offline')
        if (notice.addressProof === third) {
          await last.promise
          assert.equal(signal.aborted, true)
        }
        return 'verified'
      },
    }
    const refs = []
    let cursor = 0
    const render = bridge => {
      for (const release of cleanups.splice(0)) release?.()
      cursor = 0
      bridge()
    }
    mock.module('react', () => ({ useRef: current => refs[cursor++] ??= { current }, useEffect: fn => cleanups.push(fn()) }))
    mock.module('react-native', () => ({ AppState: appState, Platform: { OS: ${JSON.stringify(platform)} } }))
    const opened = [], dismissed = [], tray = []
    const routes = [{ name: 'index' }]
    const defaultAction = 'expo.modules.notifications.actions.DEFAULT'
    const { takeNotificationApproval } = require('./src/core/approvalHandoff')
    function expectDecision(hostId, action, sessionId = 'session', requestId = 'read') {
      const token = opened[0]?.params.notificationTap
      assert.ok(token)
      assert.deepEqual(opened, [
        { pathname: '/chat/[id]', params: { id: sessionId, host: hostId, requestId, notificationTap: token } },
      ])
      const tap = takeNotificationApproval(token)
      assert.deepEqual([tap.hostId, tap.sessionId, tap.requestId, tap.action, tap.current()],
        [hostId, sessionId, requestId, action, true])
      assert.equal(takeNotificationApproval(token), undefined)
    }
    let response = null, navigationReady = true, navigationFails = false
    const responses = new Set()
    const deliver = item => { for (const listener of responses) listener(item) }
    const tool = (hostId, actionIdentifier, identifier = 'tool') => ({
      actionIdentifier,
      notification: { request: { identifier, content: { data: {
        hostId, sessionId: 'session', requestId: 'read', eventType: 'decision',
      } } } },
    })
    const preferences = {}, dashboard = {}
    let pushRegistration, schedule
    const scheduled = []
    const observe = async (bridge, hostId, activity, sessions = []) => {
      delete pending.laptop
      app.registry = { selectedId: hostId, hosts: [{ id: hostId, name: hostId }] }
      dashboard.fresh = preferences.ready = true
      preferences.preferences ??= require('./src/state/preferences').migratePreferences(null)
      dashboard.snapshot = { hostId, activity, sessions }
      render(bridge)
      await Bun.sleep(0)
    }
    mock.module('expo-router', () => ({
      router: {
        push(target) {
          if (navigationFails) throw Error('navigation unavailable')
          opened.push(target)
        },
        dismissTo: target => opened.push(target),
      },
      useRootNavigationState: () => navigationReady ? { key: 'root', routes } : null,
    }))
    mock.module('expo-notifications', () => ({
      DEFAULT_ACTION_IDENTIFIER: defaultAction,
      getPermissionsAsync: async () => ({ granted: true }),
      scheduleNotificationAsync: async request => {
        scheduled.push(request)
        return schedule ? schedule(request) : request.identifier
      },
      getPresentedNotificationsAsync: async () => tray,
      dismissNotificationAsync: async id => { dismissed.push(id) },
      getLastNotificationResponse: () => response,
      clearLastNotificationResponse: () => { response = null },
      addNotificationReceivedListener: fn => listen('received', fn),
      addNotificationResponseReceivedListener: fn => {
        responses.add(fn)
        return { remove: () => responses.delete(fn) }
      },
      setNotificationHandler() {}, setNotificationCategoryAsync() {},
    }))
    mock.module('./src/state/notificationChannel', () => ({ ensureNotificationChannel() {} }))
    mock.module('./src/state/AppContext', () => ({ useApp: () => app }))
    mock.module('./src/state/PushRegistrationContext', () => ({ usePushRegistration: () => pushRegistration }))
    mock.module('./src/state/PreferencesContext', () => ({ usePreferences: () => preferences }))
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
    mock.module('./modules/agentmates-duty', () => ({ default: duty }))
    ${body}
    for (const release of cleanups) release?.()
    assert.equal(events.size, 0)
    assert.equal(responses.size, 0)
  `
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '-e', script], {
    cwd: new URL('../../', import.meta.url),
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

const sessionSetup = `
  const { NotificationBridge } = await import('./src/state/NotificationBridge')
  const { bindWorkspaceSettings } = await import('./src/ui/navigation')
  const { CURRENT_PUSH_CATEGORIES, LEGACY_PERSISTED_TAGS } = await import('../src/shared/brandCompatibility')
  const hosts = [{ id: '@phone', auth: 'lan' }, { id: 'lan', auth: 'lan' }, { id: 'desk', auth: 'remote' }]
  app.registry = { hosts, selectedId: '@phone' }
  app.workspaceAvailable = true
  navigationReady = true
  delete pending.laptop
  const targets = [], drafts = new Map()
  const bind = host => bindWorkspaceSettings(host, assert.fail, { drafts, open: target => targets.push(target) })
  const notice = (identifier, fields = {}, actionIdentifier = defaultAction, categoryIdentifier = null) => ({
    actionIdentifier,
    notification: { request: {
      identifier, content: { categoryIdentifier, data: {
        hostId: app.registry.selectedId, sessionId: 'task', eventType: 'completed', ...fields,
      } },
    } },
  })
  const chat = (params = {}) => ({ pathname: '/chat/[id]', params: { host: '@phone', id: 'task', ...params } })
`

const dutySetup = sessionSetup + `
  const intent = require('./src/app/+native-intent')
  const sessionId = '4cb3504e-3a4b-4f0c-a544-9560267f91f0'
  let delivery = 0
  const resultLink = (host, event = 'completed', session = sessionId) =>
    'agentmates-standalone:///chat/' + session + '?host=' + host +
    '&dutyResult=' + event + '&dutyId=65aeaafb-9782-4aba-896e-' + String(++delivery).padStart(12, '0')
  const route = (path, initial = false) => intent.redirectSystemPath({ path, initial })
  const nativeChat = (path, host = 'lan', session = sessionId, initial = false) => {
    const result = new URL(route(path, initial), 'https://fixture.invalid')
    assert.equal(result.pathname, '/chat/' + session)
    assert.deepEqual([...result.searchParams], [['host', host]])
  }
  const stack = [{ name: 'index' }, { name: 'dashboard' }]
  routes[0] = { name: '__root', state: { routes: stack } }
  app.startPhone = async () => true
  app.registry.selectedId = 'lan'
`

test('paired Android opens an exact duty result only in its own ready workspace', () => {
  runBridge(dutySetup + `
    delete app.startPhone
    const release = bind('lan')
    const paired = () => resultLink('lan').replace('agentmates-standalone', 'codemobile')
    render(NotificationBridge)
    nativeChat(resultLink('lan'))
    nativeChat(paired(), 'lan', sessionId, true)
    for (const link of [paired().replace(':///', ':/'), paired() + '#', paired().replace('/chat/', '/other/../chat/')]) {
      assert.equal(route(link), link)
    }
    assert.deepEqual(targets, [])
    const result = paired()
    assert.equal(route(result), '')
    assert.equal(route(result), '')
    assert.deepEqual(targets.splice(0), [{ type: 'session', sessionId }])
    app.workspaceAvailable = false
    render(NotificationBridge)
    nativeChat(paired())
    assert.deepEqual(targets, [])
    release()
  `)
})

test('Android duty result bodies go through Expo Router once, even before the activity resumes', () => {
  runBridge(dutySetup + `
    mock.module('expo-linking', () => ({ addEventListener: listen }))
    const { subscribe } = require('expo-router/build/link/linking')
    const native = []
    const unsubscribe = subscribe(intent)(href => native.push(href))
    for (const host of ['lan', 'desk']) {
      app.registry.selectedId = host
      render(NotificationBridge)
      const release = bind(host)
      appState.currentState = 'background'
      events.get('change')('background')
      const url = resultLink(host)
      await events.get('url')({ url })
      appState.currentState = 'active'
      resume()
      await events.get('url')({ url })
      await events.get('url')({ url: resultLink(host, 'error') })
      assert.deepEqual(native, [])
      assert.deepEqual(targets.splice(0), [{ type: 'session', sessionId }, { type: 'session', sessionId }])
      assert.deepEqual(opened.splice(0), ['/', '/'])
      release()
    }
    unsubscribe()
  `)
})

test('scheduled results open once across Android duty and Expo delivery IDs in either order', () => {
  runBridge(dutySetup + `
    const release = bind('lan')
    const link = run => resultLink('lan') + '&dutyRun=' + run
    const expo = run => {
      response = notice('push-' + ++delivery, { sessionId, runId: run })
      deliver(response)
      assert.equal(response, null)
    }
    render(NotificationBridge)
    assert.equal(route(link('run_A')), '')
    assert.equal(route(link('run_A')), '')
    expo('run_A')
    assert.deepEqual(targets.splice(0), [{ type: 'session', sessionId }])
    expo('run_B')
    assert.equal(route(link('run_B')), '')
    assert.deepEqual(targets.splice(0), [{ type: 'session', sessionId }])
    assert.deepEqual(opened.splice(0), ['/', '/'])
    const other = 'fc419cc5-eb9f-4f0d-9495-24282b06cc93'
    assert.equal(route(resultLink('lan', 'error', other) + '&dutyRun=run_A'), '')
    assert.deepEqual(targets.splice(0), [{ type: 'session', sessionId: other }])
    release()
  `)
})

test('a cold duty tap consumes only its exact scheduled result and cannot forward an action', () => {
  runBridge(dutySetup + `
    const release = bind('lan')
    const link = resultLink('lan') + '&dutyRun=run_1'
    nativeChat(link, 'lan', sessionId, true)
    response = notice('cached', { sessionId, runId: 'run_1' })
    render(NotificationBridge)
    assert.equal(response, null)
    assert.deepEqual(opened, [])
    for (const tail of ['', 'bad/id', 'Z'.repeat(201), 'other&dutyRun=run_1', 'other&notificationAction=allow']) {
      const path = resultLink('lan') + '&dutyRun=' + tail
      assert.notEqual(route(path), '')
    }
    const wrongApp = (resultLink('lan') + '&dutyRun=other').replace('agentmates-standalone', 'codemobile')
    nativeChat(wrongApp)
    assert.deepEqual(targets, [])
    const current = notice('now', { sessionId, runId: 'other' })
    deliver(current)
    assert.deepEqual(targets, [{ type: 'session', sessionId }])
    release()
  `)
})

test('a tapped Android duty result stays consumed when local notification delivery takes over', () => {
  runBridge(dutySetup + `
    const release = bind('lan')
    pushRegistration = { status: 'registered' }
    await observe(NotificationBridge, 'lan', [])
    assert.equal(route(resultLink('lan') + '&dutyRun=opened'), '')
    const scheduledRuns = ['opened', 'new'].map(runId => ({
      runId, completedAt: Date.now(), status: 'completed', notify: true,
    }))
    pushRegistration = { status: 'notConfigured' }
    await observe(NotificationBridge, 'lan', [{ id: sessionId, activityState: 'idle', scheduledRuns }])
    assert.deepEqual(scheduled.map(request => request.content.data.runId), ['new'])
    release()
  `)
})

test('Android duty keeps cold starts, legacy links and explicit approval buttons on their native route', () => {
  runBridge(dutySetup + `
    const release = bind('lan')
    render(NotificationBridge)
    const cold = resultLink('lan')
    nativeChat(cold, 'lan', sessionId, true)
    assert.equal(route(cold), '')
    assert.equal(intent.redirectSystemPath({ path: resultLink('lan') }), '/chat/' + sessionId + '?host=lan')
    const chatUri = 'agentmates-standalone:///chat/' + sessionId + '?host=lan'
    for (const path of [chatUri, chatUri.replace('agentmates-standalone', 'codemobile')]) {
      assert.equal(route(path), path)
      const request = path + '&requestId=read&requestInstanceId=one'
      for (const action of ['allow', 'deny']) {
        const target = new URL(route(request + '&notificationAction=' + action), 'https://fixture.invalid')
        const token = target.searchParams.get('notificationTap')
        const tap = takeNotificationApproval(token)
        assert.deepEqual([tap.hostId, tap.sessionId, tap.requestId, tap.requestInstanceId, tap.action],
          ['lan', sessionId, 'read', 'one', action])
        assert.equal(takeNotificationApproval(token), undefined)
      }
    }
    for (const session of ['old-task', 'legacy%2Fsession']) {
      nativeChat(resultLink('lan', 'error', session), 'lan', session)
    }
    for (const path of [
      resultLink('lan', 'decision'), resultLink('lan', 'test'), resultLink('lan').split('&dutyId=')[0],
      resultLink('lan') + '&requestInstanceId=one', resultLink('lan') + '&notificationTap=fake',
      resultLink('lan') + '&requestId=read&notificationAction=allow', resultLink('lan') + '&host=desk',
      resultLink('lan') + '&dutyResult=completed', resultLink('lan') + '#fragment',
      resultLink('lan').replace('agentmates-standalone', 'codemobile'),
    ]) {
      const target = new URL(route(path), 'https://fixture.invalid')
      assert.equal(target.pathname, '/chat/' + sessionId)
      assert.equal(target.searchParams.get('host'), 'lan')
      assert.equal(target.searchParams.has('notificationTap'), false)
    }
    assert.deepEqual(targets, [])
    assert.deepEqual(opened, [])
    release()
  `)
})

test('Android duty resolves device and workspace ownership at the tap, never after a switch or remount', () => {
  runBridge(dutySetup + `
    render(NotificationBridge)
    const loading = resultLink('lan')
    nativeChat(loading)
    const release = bind('lan')
    assert.equal(route(loading), '')
    const other = resultLink('desk')
    nativeChat(other, 'desk')
    app.registry.selectedId = 'desk'
    render(NotificationBridge)
    nativeChat(resultLink('desk'), 'desk')
    nativeChat(resultLink('lan'))
    release()
    const unbind = bind('desk')
    assert.equal(route(other), '')
    for (const overrides of [
      { ready: false }, { workspaceAvailable: false }, { error: 'device list unavailable' },
      { phoneBusy: true }, { phoneError: 'switch failed' },
      { registry: { hosts: [], selectedId: 'desk' } },
      { registry: { hosts: [{ id: 'desk', auth: 'lan', page: true }], selectedId: 'desk' } },
    ]) {
      const previous = { ...app }
      Object.assign(app, overrides)
      render(NotificationBridge)
      nativeChat(resultLink('desk'), 'desk')
      for (const key of Object.keys(overrides)) app[key] = previous[key]
    }
    navigationReady = false
    render(NotificationBridge)
    nativeChat(resultLink('desk'), 'desk')
    navigationReady = true
    render(NotificationBridge)
    for (const cleanup of cleanups.splice(0)) cleanup?.()
    nativeChat(resultLink('desk'), 'desk')
    assert.deepEqual(targets, [])
    assert.deepEqual(opened, [])
    unbind()
  `)
})

test('Android duty preserves a covered native editor, a pending approval and every native draft owner', () => {
  runBridge(dutySetup + `
    const { putPendingTask, peekPendingTask, takePendingTask } = require('./src/core/pendingTask')
    const { parkComposer, parkedComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    const release = bind('lan')
    for (const panel of [
      { name: 'new' }, { name: 'chat/[id]' }, { name: 'hosts' }, { name: 'connect' }, { name: 'index' },
      { name: 'files', params: { host: 'desk' } },
    ]) {
      stack.splice(1, 0, panel)
      render(NotificationBridge)
      nativeChat(resultLink('lan'))
      stack.splice(1, 1)
    }
    routes[0].state.stale = true
    render(NotificationBridge)
    nativeChat(resultLink('lan'))
    routes[0] = { name: '__root' }
    render(NotificationBridge)
    nativeChat(resultLink('lan'))
    routes[0] = { name: 'index' }
    render(NotificationBridge)
    const action = 'agentmates-standalone:///chat/' + sessionId + '?host=lan&requestId=read&notificationAction=deny'
    const token = new URL(route(action), 'https://fixture.invalid').searchParams.get('notificationTap')
    nativeChat(resultLink('lan'))
    assert.equal(takeNotificationApproval(token).action, 'deny')
    putPendingTask('lan', sessionId, { content: '待首发', attachments: [] })
    const task = peekPendingTask('lan', sessionId)
    nativeChat(resultLink('lan'))
    assert.equal(takePendingTask('lan', sessionId, task), true)
    const key = 'lan:' + sessionId
    drafts.set(key, '草稿')
    nativeChat(resultLink('lan'))
    assert.equal(drafts.get(key), '草稿')
    drafts.clear()
    parkComposer(key, { team: false, attachments: [{ name: '附件' }] })
    nativeChat(resultLink('lan'))
    assert.equal(parkedComposer(key).attachments[0].name, '附件')
    clearParkedComposer(key)
    assert.deepEqual(targets, [])
    assert.deepEqual(opened, [])
    assert.equal(route(resultLink('lan')), '')
    assert.deepEqual(targets, [{ type: 'session', sessionId }])
    release()
    const failed = bindWorkspaceSettings('lan', assert.fail, { drafts, open() { throw Error('closed') } })
    nativeChat(resultLink('lan'))
    failed()
  `)
})

test.each(['@phone', 'lan', 'desk'])('a live default result tap returns once to its ready workspace (%s)', host => {
  runBridge(sessionSetup + `
    app.registry.selectedId = ${JSON.stringify(host)}
    routes.push({ name: 'dashboard' })
    NotificationBridge()
    const release = bind(app.registry.selectedId)
    const result = notice('local', { requestId: '' }, defaultAction, CURRENT_PUSH_CATEGORIES.result)
    response = result
    deliver(result)
    deliver(result)
    assert.equal(response, null)
    const error = notice('push')
    const request = error.notification.request
    request.trigger = { type: 'push', payload: { ...request.content.data, eventType: 'error' } }
    request.content.data = null
    deliver(error)
    assert.deepEqual(targets, [{ type: 'session', sessionId: 'task' }, { type: 'session', sessionId: 'task' }])
    assert.deepEqual(opened, ['/', '/'])
    release()
  `)
})

test('live Expo results preserve the same device and navigation stacks as Android duty', () => {
  runBridge(dutySetup + `
    const release = bind('lan')
    const { taskDraftStore } = require('./src/ui/newtask/taskDraft')
    const store = taskDraftStore(drafts, 'lan')
    const draft = store.load('/project')
    store.setRequestId(draft.key, 'unconfirmed')
    const nativeResult = () => {
      render(NotificationBridge)
      const result = response = notice('result-' + ++delivery, { eventType: 'error' })
      deliver(result)
      deliver(result)
      assert.equal(response, null)
      assert.deepEqual(opened.splice(0), [chat({ host: 'lan' })])
      assert.deepEqual(targets, [])
    }
    for (const panel of [
      { name: 'new' }, { name: 'chat/[id]' }, { name: 'hosts' }, { name: 'connect' }, { name: 'index' },
      { name: 'files', params: { host: 'desk' } },
    ]) {
      stack.splice(1, 0, panel)
      nativeResult()
      stack.splice(1, 1)
    }
    routes[0].state.stale = true
    nativeResult()
    routes[0] = { name: '__root' }
    nativeResult()
    assert.equal(store.current(draft), true)
    assert.equal(store.requestId(draft.key), 'unconfirmed')
    routes[0] = { name: '__root', state: { routes: stack } }
    render(NotificationBridge)
    deliver(notice('ready'))
    assert.deepEqual(opened, ['/'])
    assert.deepEqual(targets, [{ type: 'session', sessionId: 'task' }])
    release()
  `)
})

test('a live Expo result cannot reuse a covered workspace during device recovery or a pending decision', () => {
  runBridge(dutySetup + `
    delete app.startPhone
    const release = bind('lan')
    for (const changes of [
      { phoneBusy: true }, { phoneError: 'failed' }, { workspaceAvailable: false },
      { registry: { selectedId: 'lan', hosts: [{ id: 'lan', page: true }] } },
    ]) {
      const previous = { ...app }
      Object.assign(app, changes)
      render(NotificationBridge)
      deliver(notice('recover-' + ++delivery))
      assert.deepEqual(opened.splice(0), [chat({ host: 'lan' })])
      for (const key of Object.keys(changes)) app[key] = previous[key]
    }
    render(NotificationBridge)
    deliver(tool('lan', 'deny'))
    const tap = opened.shift().params.notificationTap
    assert.ok(tap)
    deliver(notice('newer'))
    assert.deepEqual(opened, [chat({ host: 'lan' })])
    assert.equal(takeNotificationApproval(tap), undefined, 'only the latest Expo tap may authorize a decision')
    assert.deepEqual(targets, [])
    release()
  `)
})

test('a cached cold launch stays native and its later listener delivery cannot reopen the session', () => {
  runBridge(sessionSetup + `
    const release = bind('@phone')
    const cached = notice('cold')
    response = cached
    NotificationBridge()
    assert.equal(response, null)
    deliver(cached)
    assert.deepEqual(opened, [chat()])
    assert.deepEqual(targets, [])
    deliver(notice('next'))
    assert.deepEqual(opened, [chat(), '/'])
    assert.deepEqual(targets, [{ type: 'session', sessionId: 'task' }])
    release()
  `)
})

test.each(['chat/[id]', 'new'])('a notification cannot dismiss an editor that may own a pending receipt (%s)', name => {
  runBridge(sessionSetup + `
    const release = bind('@phone')
    routes.push({ name: ${JSON.stringify(name)}, params: { host: '@phone', id: 'task' } }, { name: 'files' })
    NotificationBridge()
    response = notice('during-send')
    deliver(response)
    assert.equal(response, null)
    assert.deepEqual(opened, [chat()])
    assert.deepEqual(targets, [])
    release()
  `)
})

test('approval taps and explicit notification buttons preserve only the original native request and action', () => {
  runBridge(sessionSetup + `
    const release = bind('@phone')
    NotificationBridge()
    const decision = { eventType: 'decision', requestId: 'request' }
    for (const action of ['allow', 'deny']) {
      const value = notice('approval', decision, action, CURRENT_PUSH_CATEGORIES.tool)
      deliver(value)
      deliver(value)
      expectDecision('@phone', action, 'task', 'request')
      opened.length = 0
    }
    for (const value of [
      notice('view', decision), notice('view-button', decision, 'open'),
      notice('request', { requestId: 'request' }),
    ]) {
      deliver(value)
      assert.deepEqual(opened.splice(0), [chat({ requestId: 'request' })])
    }
    const apns = notice('apns')
    const request = apns.notification.request
    request.trigger = { type: 'push', payload: {
      hostId: '@phone', sessionId: 'task', eventType: 'completed', aps: { category: LEGACY_PERSISTED_TAGS.pushCategoryDecision },
    } }
    request.content.data = {}
    for (const value of [
      apns, notice('decision', { eventType: 'decision', requestId: '' }),
      notice('instance', { requestInstanceId: 'old' }),
      notice('tool', {}, defaultAction, CURRENT_PUSH_CATEGORIES.tool),
      notice('legacy', {}, defaultAction, LEGACY_PERSISTED_TAGS.pushCategoryTool),
      notice('invalid', { requestId: 'r'.repeat(201) }), notice('older', { eventType: undefined }),
      notice('button', {}, 'open'), notice('missing', {}, 'allow'), notice('unknown', {}, 'other'),
    ]) {
      deliver(value)
      assert.deepEqual(opened.splice(0), [chat()])
    }
    assert.deepEqual(targets, [])
    release()
  `)
})

test('Expo buttons bind the original request instance once even when its identifier is reused', () => {
  runBridge(sessionSetup + `
    const { notificationPermissionResponse } = require('./src/core/chatActions')
    const release = bind('@phone')
    NotificationBridge()
    const decision = { eventType: 'decision', requestId: 'same' }
    for (const requestInstanceId of ['first', 'second']) {
      const value = notice('same', { ...decision, requestInstanceId }, 'allow', CURRENT_PUSH_CATEGORIES.tool)
      deliver(value)
      deliver(value)
      const tap = opened[0].params.notificationTap
      assert.ok(tap)
      assert.deepEqual(opened.splice(0), [chat({ requestId: 'same', notificationTap: tap })])
      const claimed = takeNotificationApproval(tap)
      assert.equal(claimed.requestInstanceId, requestInstanceId)
      const respond = instance => notificationPermissionResponse(
        { permissions: [{ requestId: 'same', requestInstanceId: instance, toolName: 'Read' }] },
        claimed.action, claimed.requestId, claimed.requestInstanceId
      )
      assert.equal(respond('replacement'), null)
      assert.equal(respond(undefined), null)
      assert.deepEqual(respond(requestInstanceId), {
        type: 'permission_response', requestId: 'same', requestInstanceId, allowed: true,
      })
      assert.equal(takeNotificationApproval(tap), undefined)
    }
    deliver(notice('malformed', { ...decision, requestInstanceId: ' ' }, 'allow', CURRENT_PUSH_CATEGORIES.tool))
    assert.deepEqual(opened, [chat({ requestId: 'same' })])
    assert.deepEqual(targets, [])
    release()
  `)
})

test('a result tap preserves native handoff, drafts, unavailable workspaces and the original host', () => {
  runBridge(sessionSetup + `
    const { putPendingTask, peekPendingTask, takePendingTask } = await import('./src/core/pendingTask')
    const { parkComposer, parkedComposer, clearParkedComposer } = await import('./src/ui/chat/queue')
    NotificationBridge()
    const native = (id, data, expected) => {
      response = notice(id, data)
      deliver(response)
      assert.equal(response, null)
      assert.deepEqual(opened.splice(0), [chat(expected)])
    }
    native('loading')
    const old = bindWorkspaceSettings('@phone', assert.fail)
    native('legacy')
    old()
    const other = bind('desk')
    native('different')
    native('previous', { hostId: 'desk' }, { host: 'desk' })
    const release = bind('@phone')
    other()
    native('paired', { hostId: 'lan' }, { host: 'lan' })
    putPendingTask('@phone', 'task', { content: '原生首发', attachments: [] })
    const pendingTask = peekPendingTask('@phone', 'task')
    native('pending')
    assert.equal(takePendingTask('@phone', 'task', pendingTask), true)
    drafts.set('@phone:task', pendingTask.content)
    native('draft')
    assert.equal(drafts.get('@phone:task'), '原生首发')
    drafts.clear()
    parkComposer('@phone:task', { team: false, attachments: [{ name: '未发附件' }] })
    native('materials')
    assert.equal(parkedComposer('@phone:task').attachments[0].name, '未发附件')
    clearParkedComposer('@phone:task')
    assert.deepEqual(targets, [])
    response = notice('removed', { hostId: 'removed' })
    deliver(response)
    assert.ok(response)
    assert.deepEqual(opened, [])
    deliver(notice('ready'))
    assert.deepEqual(opened.splice(0), ['/'])
    assert.deepEqual(targets, [{ type: 'session', sessionId: 'task' }])
    release()
    native('disposed')
  `)
})

test.each(['android', 'ios'])('scheduled result notifications preserve the existing channel and hide task content on %s', platform => {
  runBridge(sessionSetup + `
    const { CHANNEL_IDS } = await import('./src/state/channelIds')
    const { pendingNotificationHost } = await import('./src/core/approvalHandoff')
    const at = Date.UTC(2026, 11, 30, 23, 0)
    const run = (runId, status, notify = true) => ({ runId, status, notify, completedAt: at })
    const row = {
      id: 'task', activityState: 'failed', startedAt: at - 1000, preview: 'private-preview', scheduledResult: true,
      scheduledRuns: [run('quiet', 'completed', false), run('done', 'completed'), run('fail', 'failed'), run('late', 'timeout')],
    }
    const sessions = [{ id: 'task', title: 'private-task-prompt' }]
    for (const host of ['@phone', 'lan']) {
      pushRegistration = host === '@phone' ? undefined : { status: 'notConfigured' }
      const release = bind(host)
      await observe(NotificationBridge, host, [{ id: 'task', activityState: 'running' }])
      await observe(NotificationBridge, host, [row], sessions)
      await observe(NotificationBridge, host, [row], sessions)
      const results = scheduled.filter(item => item.content.data.hostId === host)
      assert.deepEqual(results.map(item => item.content.data.runId), ['done', 'fail', 'late'])
      assert.equal(new Set(results.map(item => item.identifier)).size, 3)
      assert.doesNotMatch(JSON.stringify(results), /private-/)
      for (const request of results) {
        const { runId } = request.content.data
        const done = runId === 'done'
        assert.deepEqual(request.content.data, { hostId: host, sessionId: 'task', requestId: '',
          eventType: done ? 'completed' : 'error', runId })
        assert.equal(request.content.categoryIdentifier, CURRENT_PUSH_CATEGORIES.result)
        const channelId = done ? CHANNEL_IDS.completed : CHANNEL_IDS.errors
        assert.deepEqual(request.trigger, '${platform}' === 'android' ? { channelId } : null)
        const tap = { actionIdentifier: defaultAction, notification: { request: { ...request, identifier: 'reused' } } }
        deliver(tap)
        deliver(tap)
        deliver({ ...tap, actionIdentifier: 'open' })
      }
      assert.deepEqual(targets.splice(0), Array.from({ length: 3 }, () => ({ type: 'session', sessionId: 'task' })))
      assert.deepEqual(opened.splice(0), ['/', '/', '/'])
      assert.equal(pendingNotificationHost(), undefined)
      release()
    }
    assert.equal(new Set(scheduled.map(item => item.identifier)).size, 6)
  `, platform)
})

test('scheduled taps cannot answer an approval or consume a cached tap for another run on the same session', () => {
  runBridge(sessionSetup + `
    const { pendingNotificationHost } = await import('./src/core/approvalHandoff')
    const old = notice('same', { runId: 'old' })
    const latest = response = notice('same', { runId: 'new' })
    navigationReady = false
    render(NotificationBridge)
    deliver(old)
    assert.equal(response, latest)
    navigationReady = true
    render(NotificationBridge)
    deliver(latest)
    deliver(old)
    assert.deepEqual(opened, [chat()])
    for (const fields of [{ runId: 'bad/id' }, { runId: 'mixed', requestId: 'read' },
      { runId: 'decision', eventType: 'decision', requestId: 'read', requestInstanceId: 'instance' }]) {
      deliver(notice('bad', fields, 'allow'))
    }
    assert.deepEqual(opened, [chat()])
    assert.equal(pendingNotificationHost(), undefined)
    deliver(notice('valid', { runId: 'other' }, 'open'))
    assert.deepEqual(opened, [chat(), chat()])
  `)
})

test('scheduled receipts already tapped or received survive an empty tray and a change of delivery ownership', () => {
  runBridge(sessionSetup + `
    app.registry.selectedId = 'lan'
    response = notice('cached', { runId: 'opened' })
    pushRegistration = { status: 'registered' }
    await observe(NotificationBridge, 'lan', [])
    assert.equal(response, null)
    assert.deepEqual(opened, [chat({ host: 'lan' })])
    const delivered = notice('delivered', { runId: 'delivered', eventType: 'error' })
    events.get('received')(delivered.notification)
    const live = notice('live', { runId: 'live' })
    deliver(live)
    deliver(live)
    assert.equal(opened.length, 2)
    events.get('received')(notice('wrong-host', { hostId: 'desk', runId: 'new' }).notification)
    events.get('received')(notice('wrong-session', { sessionId: 'other', runId: 'new' }).notification)
    events.get('received')(notice('mixed', { requestId: 'read', runId: 'new' }).notification)
    assert.deepEqual(tray, [])
    const completedAt = Date.UTC(2026, 11, 30, 23, 0)
    const scheduledRuns = ['opened', 'delivered', 'live', 'new'].map(runId => ({
      runId, completedAt, status: runId === 'delivered' ? 'timeout' : 'completed', notify: true,
    }))
    pushRegistration = { status: 'notConfigured' }
    await observe(NotificationBridge, 'lan', [{ id: 'task', activityState: 'idle', scheduledRuns }])
    assert.deepEqual(scheduled.map(request => request.content.data.runId), ['new'])
  `)
})

test('scheduled ownership stays with registered push, while a local none result stays silent after restart', () => {
  runBridge(sessionSetup + `
    const at = Date.UTC(2026, 11, 30, 23, 0)
    const result = (runId, notify) => ({ id: 'task', activityState: 'idle', terminalOutcome: 'completed',
      completedAt: at, scheduledResult: true, scheduledRuns: [{ runId, notify, completedAt: at, status: 'completed' }] })
    await observe(NotificationBridge, '@phone', [{ id: 'task', activityState: 'running' }])
    await observe(NotificationBridge, '@phone', [result('none', false)])
    pushRegistration = { status: 'registered' }
    await observe(NotificationBridge, 'lan', [])
    await observe(NotificationBridge, 'lan', [result('remote', true)])
    pushRegistration = { status: 'notConfigured' }
    await observe(NotificationBridge, 'lan', [result('remote', true)])
    assert.deepEqual(scheduled, [])
    await observe(NotificationBridge, 'lan', [result('next', true)])
    refs.length = 0
    await observe(NotificationBridge, 'lan', [result('next', true)])
    assert.deepEqual(scheduled.map(item => item.content.data.runId), ['next'])
  `)
})

test('two projected failures in one session each open once through the native response listener', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const { MobileActivityClock } = await import('../src/server/ws/mobileActivityClock')
    const { projectMobileSessionActivity } = await import('../src/server/services/mobileSessionActivity')
    let now
    const clock = new MobileActivityClock(() => now)
    const activity = state => projectMobileSessionActivity(
      [{ id: 'session', activityState: state, ...clock.read('session') }], [], [], 0
    )
    for (const start of [120, 360]) {
      now = start
      clock.start('session')
      await observe(NotificationBridge, '@phone', activity('running'))
      now += 30
      clock.finish('session')
      const failed = activity('failed')
      assert.equal(failed[0].startedAt, start)
      assert.equal(failed[0].completedAt, undefined)
      await observe(NotificationBridge, '@phone', failed)
      await observe(NotificationBridge, '@phone', failed)
      const request = scheduled.at(-1)
      assert.equal(request?.content.data.eventType, 'error')
      const tap = { actionIdentifier: 'open', notification: { request } }
      deliver(tap)
      deliver(tap)
    }
    assert.equal(scheduled.length, 2)
    assert.deepEqual(opened.map(item => [item.params.host, item.params.id]), [
      ['@phone', 'session'], ['@phone', 'session'],
    ])
    assert.notEqual(scheduled[0].identifier, scheduled[1].identifier)
  `)
})

test('the bridge retries only an explicit native scheduling refusal among accepted and uncertain items', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    pushRegistration = { status: 'notConfigured' }
    const activity = ['a', 'b', 'unknown'].map(id => ({
      id, activityState: 'waiting', requestId: 'same', toolName: 'Bash', preview: 'fixture',
    }))
    const visible = []
    let refuse = true
    schedule = request => {
      const { sessionId } = request.content.data
      if (sessionId === 'b' && refuse) {
        refuse = false
        throw Object.assign(new Error('refused'), { code: 'ERR_NOTIFICATIONS_FAILED_TO_SCHEDULE' })
      }
      visible.push(sessionId)
      if (sessionId === 'unknown') throw new Error('ack lost')
      return request.identifier
    }
    for (let poll = 0; poll < 3; poll++) {
      await observe(NotificationBridge, 'office', activity)
      preferences.preferences.liveActivityShowCommand = false
    }
    assert.deepEqual(scheduled.map(item => item.content.data.sessionId), ['a', 'b', 'unknown', 'b'])
    assert.deepEqual(visible, ['a', 'unknown', 'b'])
    assert.equal(scheduled[1].identifier, scheduled[3].identifier)
    assert.equal(scheduled[3].content.body, '想运行命令')
  `)
})

test.each(['android', 'ios', 'web'])('an unavailable scheduler retries the same decision only on native platforms (%s)', platform => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const { CHANNEL_IDS } = await import('./src/state/channelIds')
    const activity = [{ id: 's', activityState: 'waiting', requestId: 'r' }]
    schedule = () => { throw Object.assign(new Error('unavailable'), { code: 'ERR_UNAVAILABLE' }) }
    await observe(NotificationBridge, '@phone', activity)
    schedule = undefined
    await observe(NotificationBridge, '@phone', activity)
    await observe(NotificationBridge, '@phone', activity)
    const platform = ${JSON.stringify(platform)}
    if (platform === 'web') {
      assert.deepEqual(scheduled, [])
    } else {
      assert.equal(scheduled.length, 2)
      assert.equal(scheduled[0].identifier, scheduled[1].identifier)
      assert.deepEqual(scheduled[1].trigger, platform === 'android' ? { channelId: CHANNEL_IDS.decisions } : null)
    }
  `, platform)
})

test('switching before the new dashboard arrives abandons a refused item and isolates the other host', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const activity = [{ id: 's', activityState: 'waiting', requestId: 'r' }]
    pushRegistration = { status: 'notConfigured' }
    schedule = () => { throw Object.assign(new Error('unavailable'), { code: 'ERR_UNAVAILABLE' }) }
    await observe(NotificationBridge, 'office', activity)
    assert.equal(scheduled.length, 1)
    schedule = undefined
    app.registry.hosts.push({ id: 'laptop', name: 'laptop' })
    app.registry.selectedId = 'laptop'
    render(NotificationBridge)
    await Bun.sleep(0)
    await observe(NotificationBridge, 'office', activity)
    await observe(NotificationBridge, 'laptop', activity)
    assert.deepEqual(scheduled.map(item => item.content.data.hostId), ['office', 'laptop'])
  `)
})

test('a missing phone or removed computer can restore the chat location but never the old decision', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    for (const [hostId, action] of [['@phone', 'allow'], ['office', 'deny']]) {
      app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }] }
      navigationReady = hostId !== '@phone'
      const stale = tool(hostId, action, hostId)
      response = stale
      render(NotificationBridge)
      assert.equal(response, null, 'discard an unavailable decision even before navigation mounts')
      assert.deepEqual(opened, [])
      app.registry.hosts = [...app.registry.hosts, { id: hostId }]
      app.registry.selectedId = hostId
      navigationReady = true
      if (hostId === 'office') response = stale
      render(NotificationBridge)
      assert.deepEqual(opened, [
        { pathname: '/chat/[id]', params: { id: 'session', host: hostId, requestId: 'read' } },
      ])
      response = stale
      deliver(stale)
      assert.equal(response, null, 'a duplicate native event must not survive remount')
      render(NotificationBridge)
      assert.equal(opened.length, 1)
      opened.length = 0
      refs.length = 0
      render(NotificationBridge)
      assert.deepEqual(opened, [])
    }
  `)
})

test('a valid cold tap waits through registry failure, local startup and navigator readiness exactly once', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const tap = tool('@phone', 'allow')
    response = tap
    app.ready = false
    render(NotificationBridge)
    assert.equal(response, tap)
    app.ready = true
    app.error = 'Device list unavailable'
    render(NotificationBridge)
    assert.equal(response, tap)
    app.error = ''
    app.registry.selectedId = '@phone'
    app.phoneBusy = true
    render(NotificationBridge)
    assert.equal(response, tap)
    app.phoneBusy = false
    app.registry.hosts = [{ id: '@phone' }]
    navigationReady = false
    render(NotificationBridge)
    assert.equal(response, tap)
    assert.deepEqual(opened, [])
    navigationReady = true
    render(NotificationBridge)
    deliver(tap)
    assert.equal(response, null)
    expectDecision('@phone', 'allow')
  `)
})

test('a failed navigation keeps the cached decision until a successful retry on the same host', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry.hosts = [{ id: 'laptop' }]
    const tap = tool('laptop', 'deny')
    response = tap
    navigationFails = true
    render(NotificationBridge)
    assert.equal(response, tap)
    assert.deepEqual(opened, [])
    navigationFails = false
    deliver(tap)
    render(NotificationBridge)
    assert.equal(response, null)
    expectDecision('laptop', 'deny')
  `)
})

test.each([
  ['navigator', 'background', 'allow'],
  ['failed push', 'switch', 'deny'],
  ['phone startup', 'background', 'deny'],
  ['registry', 'background', 'allow'],
])('a decision waiting for %s expires on %s before chat opens', (wait, interruption, action) => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const wait = ${JSON.stringify(wait)}
    const host = wait === 'phone startup' ? '@phone' : 'laptop'
    const tap = tool(host, ${JSON.stringify(action)})
    if (wait !== 'registry') tap.notification.request.content.data.requestInstanceId = 'original'
    app.ready = wait !== 'registry'
    app.phoneBusy = wait === 'phone startup'
    app.registry = { selectedId: host, hosts: [{ id: 'office' }, { id: 'laptop' }] }
    navigationReady = wait !== 'navigator'
    navigationFails = wait === 'failed push'
    response = tap
    render(NotificationBridge)
    assert.equal(response, tap)
    assert.deepEqual(opened, [])
    if (${JSON.stringify(interruption)} === 'switch') {
      app.registry.selectedId = 'office'
    } else {
      appState.currentState = 'background'
      events.get('change')('background')
      appState.currentState = 'active'
      resume()
    }
    app.ready = navigationReady = true
    app.phoneBusy = navigationFails = false
    if (host === '@phone') app.registry.hosts.push({ id: host })
    render(NotificationBridge)
    assert.equal(response, null)
    const location = { pathname: '/chat/[id]', params: { id: 'session', host, requestId: 'read' } }
    assert.deepEqual(opened, [location])
    response = tap
    deliver(tap)
    assert.equal(response, null)
    assert.deepEqual(opened, [location])
  `)
})

test('a fresh background decision opens on return before chat can start a paused transport', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }] }
    render(NotificationBridge)
    events.get('change')('background')
    const fresh = tool('laptop', 'deny')
    response = fresh
    deliver(fresh)
    assert.deepEqual(opened, [])
    assert.equal(response, fresh)
    events.get('change')('background')
    resume()
    deliver(fresh)
    assert.equal(response, null)
    expectDecision('laptop', 'deny')
  `)
})

test('expiring an older cached action preserves a new instance with the same notification identifier', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'office', hosts: [{ id: 'laptop' }, { id: 'office' }] }
    const old = tool('laptop', 'allow')
    const fresh = tool('laptop', 'allow')
    old.notification.request.content.data.requestInstanceId = 'old'
    fresh.notification.request.content.data.requestInstanceId = 'fresh'
    response = old
    navigationReady = false
    render(NotificationBridge)
    response = fresh
    events.get('change')('background')
    assert.equal(response, fresh)
    navigationReady = true
    resume()
    render(NotificationBridge)
    deliver(old)
    assert.equal(opened.length, 1)
    assert.equal(response, null)
    const tap = takeNotificationApproval(opened[0].params.notificationTap)
    assert.deepEqual([tap.hostId, tap.requestInstanceId, tap.action, tap.current()], ['laptop', 'fresh', 'allow', true])
  `)
})

test.each(['waiting', 'ready'])('an older callback cannot replace the latest decision when navigation is %s', state => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }, { id: 'office' }] }
    const old = tool('laptop', 'allow')
    const fresh = tool('office', 'deny')
    navigationReady = ${state === 'ready'}
    if (!navigationReady) response = old
    render(NotificationBridge)
    response = fresh
    if (!navigationReady) deliver(fresh)
    deliver(old)
    assert.deepEqual(opened, [])
    events.get('change')('inactive')
    resume()
    assert.equal(response, fresh)
    navigationReady = true
    render(NotificationBridge)
    deliver(old)
    deliver(fresh)
    expectDecision('office', 'deny')
  `)
})

test.each(['navigator', 'failed push', 'registry', 'phone startup'])(
  'a delayed result cannot displace a newer view waiting for %s',
  wait => {
    runBridge(sessionSetup + `
      const wait = ${JSON.stringify(wait)}
      const latest = notice('latest', { sessionId: 'latest' }, 'open')
      const stale = notice('older', { hostId: 'desk', sessionId: 'older' })
      navigationReady = wait !== 'navigator'
      navigationFails = wait === 'failed push'
      app.phoneBusy = wait === 'phone startup'
      if (wait === 'registry') app.error = 'Device list unavailable'
      if (app.phoneBusy || app.error) app.registry = { selectedId: '@phone', hosts: hosts.slice(1) }
      response = latest
      render(NotificationBridge)
      deliver(stale)
      assert.equal(response, latest)
      assert.deepEqual(opened, [])

      app.registry = { selectedId: '@phone', hosts }
      app.error = ''
      app.phoneBusy = navigationFails = false
      navigationReady = true
      render(NotificationBridge)
      deliver(stale)
      deliver(latest)
      assert.equal(response, null)
      assert.deepEqual(opened, [chat({ id: 'latest' })])
    `)
  },
)

test('a delayed callback cannot supersede a cached decision already waiting for navigation', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }] }
    navigationReady = false
    const latest = tool('laptop', 'deny')
    response = latest
    render(NotificationBridge)
    const stale = tool('laptop', 'allow')
    deliver(stale)
    navigationReady = true
    render(NotificationBridge)
    deliver(stale)
    deliver(latest)
    expectDecision('laptop', 'deny')
  `)
})

test('a delayed view callback cannot cancel a newer decision after the cache clears', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }, { id: 'office' }] }
    render(NotificationBridge)
    const old = tool('laptop', 'open', 'older-view')
    response = tool('office', 'deny')
    deliver(old)
    deliver(response)
    assert.equal(response, null)
    deliver(old)
    expectDecision('office', 'deny')
  `)
})

test('a new tap still waiting for the phone invalidates the previous chat handoff immediately', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: '@phone', hosts: [{ id: 'laptop' }] }
    app.phoneBusy = true
    render(NotificationBridge)
    response = tool('laptop', 'allow')
    deliver(response)
    const previousToken = opened.pop().params.notificationTap
    assert.ok(previousToken)
    response = tool('@phone', 'deny')
    deliver(response)
    assert.equal(takeNotificationApproval(previousToken), undefined)
    assert.deepEqual(opened, [])
    app.phoneBusy = false
    app.registry.hosts.push({ id: '@phone' })
    render(NotificationBridge)
    expectDecision('@phone', 'deny')
  `)
})

test('a tap handed to the router expires if the app leaves or changes devices before chat mounts', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { hosts: [{ id: 'laptop' }, { id: 'office' }], selectedId: 'laptop' }
    render(NotificationBridge)
    deliver(tool('laptop', 'allow'))
    const firstKey = opened[0].params.notificationTap
    assert.ok(firstKey)
    appState.currentState = 'background'
    events.get('change')('background')
    appState.currentState = 'active'
    resume()
    assert.equal(takeNotificationApproval(firstKey), undefined)
    deliver(tool('office', 'deny'))
    const nextKey = opened[1].params.notificationTap
    assert.ok(nextKey)
    app.registry.selectedId = 'office'
    render(NotificationBridge)
    app.registry.selectedId = 'laptop'
    render(NotificationBridge)
    assert.equal(takeNotificationApproval(nextKey), undefined)
    deliver(tool('office', 'allow', 'removed'))
    const removed = opened[2].params.notificationTap
    assert.ok(removed)
    app.registry.hosts = [{ id: 'laptop' }]
    render(NotificationBridge)
    app.registry.hosts = [{ id: 'laptop' }, { id: 'office' }]
    render(NotificationBridge)
    assert.equal(takeNotificationApproval(removed), undefined)
    assert.equal(opened.length, 3)
  `)
})

test('a delayed missing-host event cannot clear a newer tap or override its destination', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry.hosts = [{ id: 'laptop' }]
    render(NotificationBridge)
    const newer = tool('laptop', 'allow')
    response = newer
    deliver(tool('@phone', 'allow'))
    assert.equal(response, newer)
    render(NotificationBridge)
    app.registry.hosts = [{ id: '@phone' }, { id: 'laptop' }]
    render(NotificationBridge)
    assert.equal(response, null)
    expectDecision('laptop', 'allow')
  `)
})

test('Android duty recovers pending addresses at startup, on arrival and after a failed probe without acknowledging superseded work', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.error = 'Device list unavailable'
    NotificationBridge()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [], 'a failed load must not consume the pending address as an unknown host')
    assert.equal(pending.laptop, first)
    for (const release of cleanups.splice(0)) release?.()
    app.error = ''
    NotificationBridge()
    resume()
    await Bun.sleep(0)
    assert.deepEqual(calls, [first])
    pending.laptop = second
    receive()
    await Bun.sleep(0)
    hold.resolve()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [first])
    assert.equal(pending.laptop, second)
    resume()
    await Bun.sleep(0)
    assert.deepEqual(calls, [first, second, second])
    assert.equal(pending.laptop, undefined)
    appState.currentState = 'background'
    pending.laptop = third
    receive()
    assert.equal(calls.length, 3)
    appState.currentState = 'active'
    resume()
    await Bun.sleep(0)
    assert.equal(calls[3], third)
    for (const release of cleanups.splice(0)) release?.()
    last.resolve()
    await Bun.sleep(0)
    assert.equal(events.size, 0)
    assert.deepEqual(acknowledged, [first, second])
    delete duty.pendingAddresses
    NotificationBridge()
    resume()
  `)
})

test('an inconclusive address check never consumes a pending proof', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const results = [undefined, 'retry', 'obsolete']
    app.recoverAddress = async () => results.shift()
    NotificationBridge()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [])
    resume()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [])
    assert.equal(pending.laptop, first)
    resume()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [first])
  `)
})

test('a registry error blocks duty receipts, navigation and fallback cleanup even with a recovery callback', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.error = 'Device list unavailable'
    app.registry.hosts = [{ id: 'laptop' }, { id: '@phone' }]
    app.recoverAddress = async notice => { calls.push(notice.addressProof); return 'verified' }
    response = {
      actionIdentifier: 'open',
      notification: { request: { identifier: 'tap', content: { data: { hostId: 'laptop', sessionId: 'session' } } } },
    }
    dashboard.fresh = preferences.ready = true
    dashboard.snapshot = { hostId: '@phone', activity: [] }
    preferences.preferences = { quietHours: { enabled: false } }
    tray.push({ request: { identifier: 'resolved', content: { data: {
      hostId: '@phone', sessionId: 'old', eventType: 'decision',
    } } } })
    NotificationBridge()
    await Bun.sleep(0)
    assert.deepEqual(dismissed, [])
    assert.deepEqual(opened, [])
    assert.ok(response)
    assert.deepEqual(acknowledged, [])
    assert.equal(pending.laptop, first)
    assert.deepEqual(calls, [])
    for (const release of cleanups.splice(0)) release?.()
    app.error = ''
    NotificationBridge()
    await Bun.sleep(0)
    assert.deepEqual(calls, [first])
    assert.deepEqual(acknowledged, [first])
    assert.deepEqual(opened, [{ pathname: '/chat/[id]', params: { id: 'session', host: 'laptop' } }])
    assert.equal(response, null)
    assert.deepEqual(dismissed, ['resolved'])
  `)
})

test.each(['allow', 'deny', 'open'])('a phone tap while using a computer cannot run after switching back: %s', action => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const phone = { id: '@phone' }, laptop = { id: 'laptop' }
    const tap = {
      actionIdentifier: ${JSON.stringify(action)},
      notification: { request: { identifier: 'phone-decision', content: { data: {
        hostId: '@phone', sessionId: 'same', requestId: 'same', eventType: 'decision',
      } } } },
    }
    app.registry = { selectedId: laptop.id, hosts: [laptop] }
    response = tap
    NotificationBridge()
    assert.deepEqual(opened, [])
    for (const release of cleanups.splice(0)) release?.()
    app.registry = { selectedId: phone.id, hosts: [phone, laptop] }
    NotificationBridge()
    assert.deepEqual(opened, [], 'selecting this phone is not another tap')
    assert.equal(response, null)
    for (const release of cleanups.splice(0)) release?.()
    response = tap
    NotificationBridge()
    if (tap.actionIdentifier === 'open') {
      assert.deepEqual(opened, [{ pathname: '/chat/[id]', params: { id: 'same', host: '@phone', requestId: 'same' } }])
    } else {
      expectDecision('@phone', tap.actionIdentifier, 'same', 'same')
    }
    assert.equal(response, null)
  `)
})

test('a late phone listener cannot clear a newer computer tap from the native cache', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.registry = { selectedId: 'laptop', hosts: [{ id: 'laptop' }] }
    const tap = hostId => ({
      actionIdentifier: 'allow',
      notification: { request: { identifier: hostId + ':decision', content: { data: {
        hostId, sessionId: 'same', requestId: 'same', eventType: 'decision',
      } } } },
    })
    response = tap('@phone')
    NotificationBridge()
    const computer = response = tap('laptop')
    deliver(tap('@phone'))
    assert.equal(response, computer)
    deliver(computer)
    assert.equal(response, null)
    expectDecision('laptop', 'allow', 'same', 'same')
  `)
})

test('Android without duty storage can open an address tapped before the activity resumes', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    delete duty.pendingAddresses
    appState.currentState = 'background'
    app.recoverAddress = async notice => { calls.push(notice.addressProof) }
    NotificationBridge()
    deliver({ notification: { request: { content: { data: {
      eventType: 'host_address', hostId: 'laptop', addressProof: first,
    } } } } })
    assert.deepEqual(calls, [])
    appState.currentState = 'active'
    resume()
    await Bun.sleep(0)
    resume()
    assert.deepEqual(calls, [first])
    assert.deepEqual(acknowledged, [])
  `)
})

test('a push and a duty pull share one check and one receipt per host in either order', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    delete pending.laptop
    app.recoverAddress = async notice => {
      calls.push(notice.hostId)
      await hold.promise
      return 'verified'
    }
    NotificationBridge()
    const push = hostId => events.get('received')({ request: { content: { data: {
      eventType: 'host_address', hostId, addressProof: first,
    } } } })
    push('laptop')
    pending.laptop = first
    pending.office = first
    receive()
    push('office')
    receive()
    hold.resolve()
    await Bun.sleep(0)
    assert.equal(pending.laptop, undefined)
    assert.equal(pending.office, undefined)
    assert.deepEqual(acknowledged, [first, first])
    assert.deepEqual(calls, ['laptop', 'office'])
  `)
})

test('backgrounding cancels the old check and a late reply leaves the foreground attempt pending', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    const old = Promise.withResolvers()
    const current = Promise.withResolvers()
    app.recoverAddress = async (notice, signal) => {
      calls.push(signal)
      await (calls.length === 1 ? old : current).promise
      return 'verified'
    }
    NotificationBridge()
    appState.currentState = 'background'
    events.get('change')('background')
    receive()
    assert.equal(calls[0].aborted, true)
    appState.currentState = 'active'
    resume()
    old.resolve()
    await Bun.sleep(0)
    receive()
    assert.equal(calls.length, 2)
    assert.deepEqual(acknowledged, [])
    assert.equal(pending.laptop, first)
    current.resolve()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [first])
  `)
})
