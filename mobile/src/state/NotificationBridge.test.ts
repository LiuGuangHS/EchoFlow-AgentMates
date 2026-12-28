import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

function runBridge(body: string) {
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
    mock.module('react', () => ({ useRef: current => ({ current }), useEffect: fn => cleanups.push(fn()) }))
    mock.module('react-native', () => ({ AppState: appState, Platform: { OS: 'android' } }))
    const opened = [], dismissed = [], tray = []
    let response = null
    const preferences = {}, dashboard = {}
    mock.module('expo-router', () => ({
      router: { push: target => opened.push(target) },
      useRootNavigationState: () => response && { key: 'root' },
    }))
    mock.module('expo-notifications', () => ({
      getPresentedNotificationsAsync: async () => tray,
      dismissNotificationAsync: async id => { dismissed.push(id) },
      getLastNotificationResponse: () => response,
      clearLastNotificationResponse: () => { response = null },
      addNotificationReceivedListener: fn => listen('received', fn),
      addNotificationResponseReceivedListener: fn => listen('response', fn),
      setNotificationHandler() {}, setNotificationCategoryAsync() {},
    }))
    mock.module('./src/state/notificationChannel', () => ({ ensureNotificationChannel() {} }))
    mock.module('./src/state/AppContext', () => ({ useApp: () => app }))
    mock.module('./src/state/PushRegistrationContext', () => ({ usePushRegistration: () => null }))
    mock.module('./src/state/PreferencesContext', () => ({ usePreferences: () => preferences }))
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
    mock.module('./modules/agentmates-duty', () => ({ default: duty }))
    ${body}
    for (const release of cleanups) release?.()
    assert.equal(events.size, 0)
  `
  execFileSync(process.execPath, ['--no-env-file', '-e', script], {
    cwd: new URL('../../', import.meta.url),
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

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

test('Android without duty storage can open an address tapped before the activity resumes', () => {
  runBridge(`
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    delete duty.pendingAddresses
    appState.currentState = 'background'
    app.recoverAddress = async notice => { calls.push(notice.addressProof) }
    NotificationBridge()
    events.get('response')({ notification: { request: { content: { data: {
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
