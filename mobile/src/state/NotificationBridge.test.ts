import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

test('Android duty recovers pending addresses at startup, on arrival and after a failed probe without acknowledging superseded work', () => {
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
      },
    }
    mock.module('react', () => ({ useRef: current => ({ current }), useEffect: fn => cleanups.push(fn()) }))
    mock.module('react-native', () => ({ AppState: appState, Platform: { OS: 'android' } }))
    mock.module('expo-router', () => ({ router: {}, useRootNavigationState: () => null }))
    mock.module('expo-notifications', () => ({
      getPresentedNotificationsAsync: async () => [], getLastNotificationResponse: () => null,
      addNotificationReceivedListener: fn => listen('received', fn),
      addNotificationResponseReceivedListener: fn => listen('response', fn),
      setNotificationHandler() {}, setNotificationCategoryAsync() {},
    }))
    mock.module('./src/state/notificationChannel', () => ({ ensureNotificationChannel() {} }))
    mock.module('./src/state/AppContext', () => ({ useApp: () => app }))
    mock.module('./src/state/PushRegistrationContext', () => ({ usePushRegistration: () => null }))
    mock.module('./src/state/PreferencesContext', () => ({ usePreferences: () => ({}) }))
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => ({}) }))
    mock.module('./modules/agentmates-duty', () => ({ default: duty }))
    const { NotificationBridge } = await import('./src/state/NotificationBridge')
    app.error = 'Device list unavailable'
    NotificationBridge()
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [], 'a failed load must not consume the pending address as an unknown host')
    assert.equal(pending.laptop, first)
    for (const release of cleanups.splice(0)) release?.()
    app.error = ''
    NotificationBridge()
    const resume = () => events.get('change')('active')
    const receive = () => events.get('onAddressChange')()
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
    for (const release of cleanups) release?.()
    assert.equal(events.size, 0)
  `
  execFileSync(process.execPath, ['--no-env-file', '-e', script], {
    cwd: new URL('../../', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
})
