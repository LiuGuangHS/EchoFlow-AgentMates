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
    const appState = { currentState: 'active', addEventListener: listen }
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
    const observe = async (bridge, hostId, activity) => {
      delete pending.laptop
      app.registry = { selectedId: hostId, hosts: [{ id: hostId, name: hostId }] }
      dashboard.fresh = preferences.ready = true
      preferences.preferences ??= require('./src/state/preferences').migratePreferences(null)
      dashboard.snapshot = { hostId, activity, sessions: [] }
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
  execFileSync(process.execPath, ['--no-env-file', '-e', script], {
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
