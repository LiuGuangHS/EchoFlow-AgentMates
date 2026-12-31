import { execFileSync } from 'node:child_process'
import { test as bunTest } from 'bun:test'

const test = bunTest.serial

function runCase(body: string) {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { createHash } from 'node:crypto'
    const React = await import(${JSON.stringify(import.meta.resolve('react'))})
    const { ApiError } = await import(${JSON.stringify(import.meta.resolve('../core/client'))})
    let slots = [], cursor = 0, effects = []
    const hostSlots = []
    const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React,
      createContext(value) { const context = { value, Provider: null }; const Provider = () => null; Provider.context = context; context.Provider = Provider; return context },
      useContext: context => context.value,
      useCallback: callback => callback,
      useState(initial) { const id = cursor++; if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial; return [slots[id], next => { slots[id] = typeof next === 'function' ? next(slots[id]) : next }] },
      useEffect(effect, deps) {
        const id = cursor++
        if (!slots[id] || !same(slots[id].deps, deps)) {
          const previous = slots[id]
          slots[id] = { deps }
          effects.push(() => { previous?.cleanup?.(); slots[id].cleanup = effect() })
        }
      },
    }))
    let now = 0, timerId = 0
    const timers = new Map()
    globalThis.setTimeout = (callback, delay) => { const id = ++timerId; timers.set(id, { callback, at: now + delay }); return id }
    globalThis.clearTimeout = id => timers.delete(id)
    const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
    const advance = async milliseconds => {
      now += milliseconds
      for (let i = 0; i < 20; i++) {
        const due = [...timers].find(([, timer]) => timer.at <= now)
        if (!due) return
        timers.delete(due[0]); due[1].callback(); await flush()
      }
      throw new Error('unbounded retry loop')
    }
    const appListeners = new Set()
    const AppState = { currentState: 'active', addEventListener: (_name, callback) => { appListeners.add(callback); return { remove: () => appListeners.delete(callback) } } }
    const emit = state => { AppState.currentState = state; appListeners.forEach(callback => callback(state)) }
    let platformOS = 'android'
    mock.module('react-native', () => ({ Platform: { get OS() { return platformOS } }, AppState }))
    mock.module('expo-crypto', () => ({
      CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
      digestStringAsync: async (algorithm, value) => {
        assert.equal(algorithm, 'SHA-256')
        return createHash('sha256').update(value).digest('hex')
      },
    }))
    let permission = true, tokenListener, permissionListener
    mock.module('expo-notifications', () => ({
      getPermissionsAsync: async () => ({ granted: permission }),
      addPushTokenListener: listener => { tokenListener = listener; return { remove: () => { tokenListener = undefined } } },
    }))
    let hostCalls = 0, tokenCalls = 0, registerCalls = 0, revoked = 0
    let hostImpl = async () => ({ platforms: { android: true, ios: false }, status: 'configured' })
    let tokenImpl = async () => 'fixture-token'
    const tokenProviders = [], duty = []
    const { BackgroundDuty } = await import(${JSON.stringify(import.meta.resolve('./backgroundDuty'))})
    let dutyFailures = 0, startRefused = false, removeRefused = false, removing = false
    const backgroundDuty = new BackgroundDuty({
      setHost(json) {
        const host = JSON.parse(json)
        duty.push([host.hostId, host])
        if (dutyFailures > 0) {
          dutyFailures--
          throw Error('duty store unavailable')
        }
        if (startRefused) return false
      },
      removeHost(id) {
        duty.push([id, undefined])
        if (removeRefused) throw Error('duty removal unavailable')
      },
      setAppActive() {}, retainHosts() {},
    })
    let registerImpl = async () => ({ registered: true, status: 'registered', id: 'fixture-registration' })
    let revokeImpl = async () => {}
    const inputs = [], signals = []
    let client = {
      host: { id: 'fixture-host', name: 'Fixture Mac', url: 'http://192.168.1.8:3456', auth: 'lan' },
      get: async (_path, options) => { hostCalls++; signals.push(options.signal); return hostImpl() },
    }
    let registryHost = client.host, credential = 'fixture-credential'
    const otherHosts = []
    const preferences = {
      notifications: { decisions: true, completed: true, errors: true },
      quietHours: { enabled: false, start: '23:00', end: '08:00' },
      timeSensitive: false, liveActivity: 'running', liveActivityShowCommand: false,
    }
    let preferencesError = '', connected = true, connectionError = ''
    mock.module(${JSON.stringify(import.meta.resolve('./AppContext'))}, () => ({
      useApp: () => ({ registry: { hosts: [registryHost, ...otherHosts] } }),
      useConnection: () => ({ host: registryHost, client: connected ? client : null, error: connectionError, credential }),
      pushRegistrations: {
        isBlocked: () => removing,
        register: async (_client, input, signal) => { registerCalls++; inputs.push(input); return registerImpl(signal) },
        clearRegistrations: async () => { revoked++; return revokeImpl() },
      },
      pushTokens: { token: async provider => { tokenCalls++; tokenProviders.push(provider); return tokenImpl(provider) } },
      backgroundDuty,
    }))
    mock.module(${JSON.stringify(import.meta.resolve('./PreferencesContext'))}, () => ({ usePreferences: () => ({ preferences, ready: true, error: preferencesError }) }))
    mock.module(${JSON.stringify(import.meta.resolve('./notifyPromptGate'))}, () => ({ subscribePermissionDecided: listener => { permissionListener = listener; return () => { permissionListener = undefined } } }))
    mock.module(${JSON.stringify(import.meta.resolve('./notificationChannel'))}, () => ({ ensureNotificationChannel: async () => {} }))
    const module = await import(${JSON.stringify(import.meta.resolve('./PushRegistrationContext'))})
    const history = []
    let registerElement
    const walk = node => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (node.type?.context) node.type.context.value = node.props.value
      if (node.type?.name === 'RegisterHost') registerElement = node
      walk(node.props?.children)
    }
    const provider = module.PushRegistrationProvider({ children: null })
    walk(provider)
    const hostProps = { ...registerElement.props, onChange: (_id, info) => history.push(info) }
    const render = async () => {
      slots = hostSlots; cursor = 0
      registerElement.type(hostProps)
      const pending = effects; effects = []; pending.forEach(effect => effect())
      await flush()
    }
    const unmount = () => { hostSlots.forEach(slot => slot?.cleanup?.()); effects = [] }
    const retry = () => module.useRetryPushRegistration('fixture-host')()
    const status = () => history.at(-1)
    try {
      ${body}
    } finally {
      unmount()
    }
  `
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '-'], {
    cwd: new URL('../', import.meta.url),
    input: script,
    stdio: ['pipe', 'ignore', 'inherit'],
  })
}

test('a transient foreground GET failure retries without reopening the app and recovers', () => {
  runCase(`
    hostImpl = async () => {
      if (hostCalls === 1) throw new ApiError('offline', 0, 'NETWORK_ERROR')
      return { platforms: { android: true, ios: false }, status: 'configured' }
    }
    await render()
    assert.equal(status().status, 'error')
    assert.equal(timers.size, 1, 'transient failure must schedule a foreground retry')
    assert.equal(status().issue, 'network')
    await advance(2000)
    assert.equal(status().status, 'registered')
    assert.equal(hostCalls, 2)
    assert.equal(registerCalls, 1)
    assert.equal(timers.size, 0)
  `)
})

test('automatic retries are bounded and manual retry starts a fresh attempt', () => {
  runCase(`
    hostImpl = async () => { throw new ApiError('offline', 0, 'NETWORK_ERROR') }
    await render()
    for (const delay of [2000, 5000, 15000]) await advance(delay)
    assert.equal(hostCalls, 4)
    assert.equal(timers.size, 0, 'retry budget must stop background polling')
    hostImpl = async () => ({ platforms: { android: true, ios: false }, status: 'configured' })
    retry(); await flush()
    assert.equal(status().status, 'registered')
    assert.equal(hostCalls, 5)
  `)
})

test('backgrounding and unmounting cancel retries while returning to foreground rechecks', () => {
  runCase(`
    hostImpl = async () => { throw new ApiError('offline', 0, 'NETWORK_ERROR') }
    await render()
    emit('background')
    assert.equal(timers.size, 0)
    await advance(60000)
    assert.equal(hostCalls, 1)
    emit('active'); await flush()
    assert.equal(hostCalls, 2)
    assert.equal(timers.size, 1)
    unmount()
    assert.equal(timers.size, 0)
    await advance(60000)
    assert.equal(hostCalls, 2)
  `)
})

for (const heldStage of ['GET', 'PUT']) {
  for (const fails of [false, true]) {
    test(`a queued native rotation drains once after backgrounding during ${heldStage}${fails ? ' even when it fails' : ''}`, () => {
      runCase(`
        let release
        const held = new Promise(resolve => { release = resolve })
        const configured = { platforms: { android: true, ios: false }, status: 'configured' }
        const registered = { registered: true, status: 'registered', id: 'fixture-registration' }
        hostImpl = () => ${heldStage === 'GET'} && hostCalls === 1 ? held : Promise.resolve(configured)
        registerImpl = () => {
          if (${heldStage === 'PUT'} && registerCalls === 1) return held
          if (${fails} && registerCalls === 2) throw new ApiError('offline', 0, 'NETWORK_ERROR')
          return Promise.resolve(registered)
        }
        await render()
        tokenListener({ data: 'intermediate-token' })
        tokenListener({ data: 'latest-token' })
        retry()
        emit('background')
        const updates = history.length
        assert.equal(signals[0].aborted, false)
        release(${heldStage === 'GET' ? 'configured' : 'registered'})
        await flush()
        assert.deepEqual(inputs.map(input => input.token), ['fixture-token', 'latest-token'])
        assert.equal(tokenCalls, 1, 'queued rotation uses the native token already received')
        assert.equal(hostCalls, 2)
        assert.equal(timers.size, 0, 'background rotation must not schedule retries')
        assert.equal(history.length, updates, 'background completion cannot publish foreground status')
        await advance(60000)
        assert.equal(registerCalls, 2)
        assert.equal(hostCalls, 2)
      `)
    })
  }
}

test('backgrounding discards an ordinary refresh queued behind an in-flight request', () => {
  runCase(`
    let release
    hostImpl = () => new Promise(resolve => { release = resolve })
    await render()
    retry()
    emit('background')
    release({ platforms: { android: true, ios: false }, status: 'configured' })
    await flush()
    await advance(60000)
    assert.equal(hostCalls, 1)
    assert.equal(registerCalls, 1)
    assert.equal(timers.size, 0)
  `)
})

test('unmounting cancels a native rotation queued before backgrounding', () => {
  runCase(`
    let release, putSignal
    registerImpl = signal => {
      putSignal = signal
      return new Promise(resolve => { release = resolve })
    }
    await render()
    tokenListener({ data: 'latest-token' })
    emit('background')
    const updates = history.length
    unmount()
    assert.equal(putSignal.aborted, true, 'stop still requests compensation for the accepted PUT')
    release({ registered: true, status: 'registered', id: 'fixture-registration' })
    await flush()
    await advance(60000)
    assert.deepEqual(inputs.map(input => input.token), ['fixture-token'])
    assert.equal(hostCalls, 1)
    assert.equal(timers.size, 0)
    assert.equal(history.length, updates)
  `)
})

test('a late GET finishes safely but cannot publish stale state or replay a pending old token', () => {
  runCase(`
    let resolveOld
    hostImpl = () => hostCalls === 1 ? new Promise(resolve => { resolveOld = resolve }) : Promise.resolve({ platforms: { android: true, ios: false }, status: 'configured' })
    await render()
    tokenListener({ data: 'stale-pending-token' })
    emit('background')
    assert.equal(signals[0].aborted, false, 'backgrounding must let an accepted registration drain safely')
    tokenImpl = async () => 'fresh-token'
    emit('active')
    resolveOld({ platforms: { android: true, ios: false }, status: 'configured' })
    await flush()
    assert.equal(registerCalls, 2, 'the in-flight attempt may finish before the new foreground check')
    assert.equal(inputs.at(-1).token, 'fresh-token', 'foregrounding must re-read the latest native token')
    assert.equal(inputs.some(input => input.token === 'stale-pending-token'), false)
    assert.equal(history.filter(info => info.status === 'registered').length, 1, 'only the current foreground result can update status')
    assert.equal(status().status, 'registered')
  `)
})

for (const [name, setup, expectedStatus, issue] of [
  ['401', "hostImpl = async () => { throw new ApiError('denied', 401) }", 'error', 'authorization'],
  ['403', "hostImpl = async () => { throw new ApiError('denied', 403) }", 'error', 'authorization'],
  ['old desktop', "hostImpl = async () => { throw new ApiError('missing', 404) }", 'unsupported', 'hostUnsupported'],
  ['unsupported method', "hostImpl = async () => { throw new ApiError('missing', 405) }", 'unsupported', 'hostUnsupported'],
  ['missing native configuration', "tokenImpl = async () => { throw Object.assign(new Error('missing Firebase'), { code: 'NOT_CONFIGURED' }) }", 'unsupported', 'deviceNotConfigured'],
  ['damaged preferences', "preferencesError = 'invalid preferences'", 'error', 'storage'],
]) {
  test(`${name} does not enter an automatic retry loop`, () => {
    runCase(`
      ${setup}
      await render()
      assert.equal(status().status, ${JSON.stringify(expectedStatus)})
      assert.equal(status().issue, ${JSON.stringify(issue)})
      assert.equal(timers.size, 0)
      const calls = hostCalls
      await advance(60000)
      assert.equal(hostCalls, calls)
      assert.equal(registerCalls, 0)
    `)
  })
}

test('unconfigured desktops do not poll but can be checked again manually', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false, ios: false }, status: 'notConfigured' })
    await render()
    assert.equal(status().status, 'notConfigured')
    assert.equal(timers.size, 0)
    hostImpl = async () => ({ platforms: { android: true, ios: false }, status: 'configured' })
    retry(); await flush()
    assert.equal(status().status, 'registered')
    assert.equal(hostCalls, 2)
  `)
})

test('unavailable device tokens retry finitely without reporting missing build configuration', () => {
  runCase(`
    tokenImpl = async () => {
      if (tokenCalls === 1) throw Object.assign(new Error('temporary token failure'), { code: 'UNAVAILABLE' })
      return 'fixture-token'
    }
    await render()
    assert.equal(status().status, 'error')
    assert.equal(status().issue, 'deviceUnavailable')
    assert.equal(hostCalls, 1, 'the computer is asked first: its channels decide which token to fetch')
    await advance(2000)
    assert.equal(status().status, 'registered')
  `)
})

test('permission denial remains visible when revoking old registration fails offline', () => {
  runCase(`
    permission = false
    revokeImpl = async () => { throw new ApiError('offline', 0, 'NETWORK_ERROR') }
    await render()
    assert.equal(status().status, 'permissionRequired')
    assert.equal(revoked, 1)
    assert.equal(tokenCalls, 0)
    assert.equal(timers.size, 0)
  `)
})

test('proof storage failures remain distinct from connection failures and do not retry', () => {
  runCase(`
    registerImpl = async () => { throw new Error('SecureStore write failed') }
    await render()
    assert.equal(status().status, 'error')
    assert.equal(status().issue, 'storage')
    assert.equal(timers.size, 0)
    assert.equal(registerCalls, 1)
  `)
})

test('late registration completion cannot update status after unmount', () => {
  runCase(`
    let finishPut, putSignal
    registerImpl = signal => { putSignal = signal; return new Promise(resolve => { finishPut = resolve }) }
    await render()
    assert.equal(registerCalls, 1)
    const before = history.length
    unmount()
    assert.equal(putSignal.aborted, true, 'coordinator must receive cancellation for compensating an accepted PUT')
    finishPut({ registered: true, status: 'registered', id: 'late-registration' })
    await flush()
    assert.equal(history.length, before, 'late accepted registration must not revive the departed screen')
    assert.equal(timers.size, 0)
    retry(); await flush()
    assert.equal(registerCalls, 1, 'unmount must remove manual retry registration')
  `)
})

test('losing connection credentials clears a previously registered status', () => {
  runCase(`
    await render()
    assert.equal(status().status, 'registered')
    connected = false
    connectionError = 'credential missing'
    await render()
    assert.equal(status().status, 'error')
    assert.equal(status().issue, 'authorization')
    assert.equal(timers.size, 0)
    retry(); await flush()
    assert.equal(registerCalls, 1)
  `)
})

test('a native token rotation in background registers once without starting retry polling', () => {
  runCase(`
    await render()
    assert.equal(status().status, 'registered')
    emit('background')
    const previousUpdates = history.length
    tokenListener({ data: 'background-rotated-token' })
    await flush()
    assert.equal(registerCalls, 2, 'background token rotation must update the computer once')
    assert.equal(inputs.at(-1).token, 'background-rotated-token')
    assert.equal(tokenCalls, 1, 'native rotation event already supplies the new token')
    assert.equal(timers.size, 0)
    assert.equal(history.length, previousUpdates, 'background work must not publish stale screen status')
    hostImpl = async () => { throw new ApiError('offline', 0, 'NETWORK_ERROR') }
    tokenListener({ data: 'another-background-token' })
    await flush()
    assert.equal(hostCalls, 3)
    assert.equal(timers.size, 0, 'failed background rotation must not start a retry timer')
    await advance(60000)
    assert.equal(hostCalls, 3)
  `)
})

test('Android registers with a computer that offers the pull channel and hands it to the background service', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false, ios: false }, providers: { expo: true, desktop: true }, status: 'configured' })
    tokenImpl = async provider => provider === 'desktop' ? 'p'.repeat(43) : 'unexpected'
    await render()
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(tokenProviders, ['desktop'])
    assert.equal(inputs[0].provider, 'desktop')
    assert.equal(inputs[0].token, 'p'.repeat(43))
    assert.deepEqual(duty.at(-1), ['fixture-host', { hostId: 'fixture-host', hostName: 'Fixture Mac', origin: 'http://192.168.1.8:3456', headers: { Authorization: 'Bearer fixture-credential' }, token: 'p'.repeat(43) }])
    // A native token rotation does not change what the pull channel registers.\n    emit('background')
    tokenListener({ data: 'rotated-native-token' })
    await flush()
    assert.equal(inputs.at(-1).token, 'p'.repeat(43))
  `)
})

test('Android duty failure retries only the local binding after an accepted registration', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false }, providers: { desktop: true } })
    dutyFailures = 2
    await render()
    assert.equal(status().status, 'error')
    assert.equal(status().issue, 'storage')
    assert.equal(status().provider, 'desktop')
    assert.equal(timers.size, 1)
    await advance(2000)
    assert.equal(status().status, 'error')
    emit('background')
    await advance(60000)
    assert.equal(duty.length, 2)
    emit('active')
    await flush()
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(duty, [duty[0], duty[0], duty[0]])
    assert.equal(registerCalls, 1)
    assert.equal(revoked, 0)
    assert.equal(timers.size, 0)
  `)
})

test('a contradictory registration receipt cannot stop the current duty channel', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: true }, providers: { desktop: true } })
    await render()
    assert.equal(status().provider, 'desktop')
    hostImpl = async () => ({ platforms: { android: true } })
    registerImpl = async () => ({ registered: true, status: 'notConfigured', id: 'conflict' })
    retry()
    await flush()
    assert.equal(status().status, 'error')
    assert.equal(duty.length, 1)
    assert.equal(revoked, 0)
  `)
})

test('a LAN switch waits for Android duty, then retries only the old channel revoke', () => {
  runCase(`
    const { PushRegistrationCoordinator } = await import(${JSON.stringify(import.meta.resolve('./pushRegistrations'))})
    const { pushRegistrations } = await import(${JSON.stringify(import.meta.resolve('./AppContext'))})
    const values = new Map()
    const coordinator = new PushRegistrationCoordinator({
      getItem: async key => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value) },
      removeItem: async key => { values.delete(key) },
    })
    pushRegistrations.register = coordinator.register.bind(coordinator)
    const requests = []
    const pullToken = 'p'.repeat(43)
    client.request = async (path, { method, body }) => {
      if (method === 'PUT') {
        const id = body.provider ?? 'direct'
        requests.push('put-' + id)
        return { registered: true, status: 'registered', id }
      }
      assert.equal(path, '/api/sessions/mobile-push/direct')
      assert.deepEqual(body, { token: 'fixture-token' })
      requests.push('delete-direct')
      if (requests.length === 3) throw new ApiError('lost response', 0, 'TIMEOUT')
      throw new ApiError('already removed', 404)
    }
    await render()
    hostImpl = async () => ({ platforms: { android: true }, providers: { desktop: true } })
    tokenImpl = async () => pullToken
    startRefused = true
    retry()
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-desktop'])
    assert.equal(status().issue, 'deviceUnavailable')
    startRefused = false
    await advance(2000)
    assert.equal(duty.at(-1)[1].token, pullToken)
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct'])
    assert.equal(status().issue, 'network')
    const installed = duty.length
    await advance(5000)
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct', 'delete-direct'])
    assert.equal(duty.length, installed)
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.equal(timers.size, 0)
  `)
})

// A process restart keeps only SecureStore and the computer's registrations.
const restartLan = `
  const { ApiClient } = await import(${JSON.stringify(import.meta.resolve('../core/client'))})
  const { PushRegistrationCoordinator, pushProofKey } = await import(${JSON.stringify(import.meta.resolve('./pushRegistrations'))})
  const { pushRegistrations } = await import(${JSON.stringify(import.meta.resolve('./AppContext'))})
  const values = new Map()
  const store = {
    getItem: async key => values.get(key) ?? null,
    setItem: async (key, value) => { values.set(key, value) },
    removeItem: async key => { values.delete(key) },
  }
  let pull = false, revokeFailures = 0, beforeReceipt
  const requests = [], records = new Map()
  tokenImpl = async provider => provider === 'desktop' ? 'p'.repeat(43) : 'f'.repeat(60)
  const transport = async (url, { method, body }) => {
    const data = body && JSON.parse(body)
    const reply = value => ({ url, status: 200, ok: true, text: async () => JSON.stringify(value) })
    if (method === 'GET') return reply({ platforms: { android: true }, providers: { desktop: pull } })
    if (method === 'PUT') {
      const id = data.provider ?? 'direct'
      requests.push('put-' + id)
      records.set(id, data.token)
      assert.equal('binding' in data || 'lanNotifications' in data, false)
      if (beforeReceipt) await beforeReceipt()
      return reply({ registered: true, status: 'registered', id, expiresAt: 4e12 })
    }
    const id = new URL(url).pathname.split('/').at(-1)
    if (id === 'mobile-push') {
      assert.equal(data.hostId, registryHost.id)
      requests.push('clear')
      for (const [key, token] of records) if (token === data.token) records.delete(key)
      return reply({ removed: 1 })
    }
    requests.push('delete-' + id)
    if (revokeFailures > 0) {
      revokeFailures--
      throw new ApiError('offline', 0, 'NETWORK_ERROR')
    }
    assert.deepEqual(data, { token: records.get(id) })
    records.delete(id)
    return reply({ removed: true })
  }
  const restart = async (fetch = transport) => {
    unmount()
    hostSlots.length = 0
    registryHost = { ...registryHost }
    client = new ApiClient(registryHost, credential, { fetch })
    const coordinator = new PushRegistrationCoordinator(store)
    pushRegistrations.register = coordinator.register.bind(coordinator)
    pushRegistrations.clearRegistrations = coordinator.clearRegistrations.bind(coordinator)
    await render()
    await flush()
  }
`

test('a scheduled run reaches one channel after a cold LAN switch through the production push API', () => {
  runCase(restartLan + `
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    globalThis.fetch = () => { throw Error('network disabled') }
    mock.module('../../src/server/services/mobilePushRuntime', () => ({
      getMobilePushService() { throw Error('unexpected server runtime') },
    }))
    const { MobilePushService } = await import('../../src/server/services/mobilePushService')
    const { handleMobilePushApi } = await import('../../src/server/api/mobilePush')
    const directory = mkdtempSync(join(tmpdir(), 'lan-switch-'))
    const runs = [], delivered = []
    const service = new MobilePushService({
      directory, now: () => 1000, pull: async () => [], summary: async () => null,
      activities: () => [{ id: 'session', activityState: 'idle', scheduledRuns: runs }],
      transport: {
        configured: (platform, provider) => platform === 'android' && (!provider || (pull && provider === 'desktop')),
        send: async row => {
          delivered.push([row.provider ?? 'direct', row.payload.data.runId])
          return 'sent'
        },
      },
    })
    const route = (url, options) => handleMobilePushApi(
      new Request(url, options), new URL(url).pathname.split('/').filter(Boolean), {}, service
    )
    try {
      await restart(route)
      assert.equal(status().provider, 'direct')
      pull = true
      await restart(route)
      assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
      await service.tick()
      runs.push({ runId: 'first', notify: true, status: 'completed', completedAt: 1000 })
      runs.push({ runId: 'second', notify: true, status: 'timeout', completedAt: 1000 })
      await service.tick()
      await service.tick()
      assert.deepEqual(delivered, [['desktop', 'first'], ['desktop', 'second']])
    } finally {
      await service.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  `)
})

test('re-pairing the same phone with another credential, origin or duplicate LAN profile cannot reuse a receipt', () => {
  for (const change of [
    "credential = 'new-credential'",
    "registryHost.url = 'http://192.168.1.9:3456'",
    "otherHosts.push({ ...registryHost, id: 'another-pairing' })",
  ]) {
    runCase(restartLan + `
      await restart()
      const raw = values.get(pushProofKey('fixture-host'))
      assert.equal(raw.includes(credential), false)
      assert.deepEqual(JSON.parse(raw).lanNotifications[0].receipt, {
        registered: true, status: 'registered', id: 'direct', expiresAt: 4e12,
      })
      ${change}
      pull = true
      await restart()
      assert.equal(status().provider, 'desktop')
      assert.deepEqual(requests, ['put-direct', 'put-desktop'])
      assert.equal(records.has('direct'), true)
    `)
  }
})

test('a late accepted LAN switch after unmount compensates only the new channel', () => {
  runCase(restartLan + `
    await restart()
    let release
    beforeReceipt = () => new Promise(resolve => { release = resolve })
    pull = true
    await restart()
    const updates = history.length
    unmount()
    release()
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-desktop'])
    assert.deepEqual([...records.keys()], ['direct'])
    assert.equal(history.length, updates)
    assert.equal(duty.length, 1)
    assert.equal(timers.size, 0)
    assert.equal(appListeners.size, 0)
    assert.equal(tokenListener, undefined)
    assert.equal(permissionListener, undefined)
    beforeReceipt = undefined
    await restart()
    assert.deepEqual(requests.slice(3), ['put-desktop', 'delete-direct'])
  `)
})

test('unmount during a late LAN renewal cannot delete the already working registration', () => {
  runCase(restartLan + `
    await restart()
    const saved = values.get(pushProofKey('fixture-host'))
    let release
    beforeReceipt = () => new Promise(resolve => { release = resolve })
    await restart()
    unmount()
    release()
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-direct'])
    assert.deepEqual([...records.keys()], ['direct'])
    assert.equal(values.get(pushProofKey('fixture-host')), saved)
    assert.equal(timers.size, 0)
  `)
})

test('a failed LAN receipt save keeps both channels until local recovery without replaying the PUT', () => {
  runCase(restartLan + `
    await restart()
    const save = store.setItem
    let unavailable = true
    store.setItem = async (key, value) => {
      if (unavailable && requests.at(-1) === 'put-desktop') throw new Error('locked')
      await save(key, value)
    }
    pull = true
    await restart()
    assert.equal(status().issue, 'storage')
    assert.deepEqual(requests, ['put-direct', 'put-desktop'])
    unavailable = false
    await advance(2000)
    await flush()
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct'])
    assert.equal(duty.length, 2)
    assert.equal(timers.size, 0)
  `)
})

test('permission loss cancels a pending LAN handoff and revokes the device proofs', () => {
  runCase(restartLan + `
    await restart()
    pull = true
    startRefused = true
    await restart()
    assert.equal(status().issue, 'deviceUnavailable')
    permission = false
    await advance(2000)
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'clear', 'clear'])
    assert.equal(status().status, 'permissionRequired')
    assert.equal(records.size, 0)
    assert.equal(values.has(pushProofKey('fixture-host')), false)
    assert.equal(timers.size, 0)
  `)
})

test('permission lost during a LAN switch prevents a late receipt from starting duty', () => {
  runCase(restartLan + `
    await restart()
    pull = true
    let release
    beforeReceipt = () => new Promise(resolve => { release = resolve })
    await restart()
    permission = false
    release()
    await flush()
    await flush()
    assert.equal(duty.some(([, host]) => host), false)
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'clear', 'clear'])
    assert.deepEqual(status(), { status: 'permissionRequired' })
    assert.equal(records.size, 0)
    assert.equal(timers.size, 0)
  `)
})

test('a receipt write failure after a LAN handoff retries storage without replaying the PUT or DELETE', () => {
  runCase(restartLan + `
    await restart()
    const save = store.setItem
    let unavailable = true
    store.setItem = async (key, value) => {
      if (unavailable && requests.at(-1) === 'delete-direct') throw new Error('locked')
      await save(key, value)
    }
    pull = true
    await restart()
    assert.equal(status().issue, 'storage')
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct'])
    unavailable = false
    await advance(2000)
    await flush()
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct'])
    assert.equal(duty.length, 2)
    assert.equal(timers.size, 0)
    await restart()
    assert.deepEqual(requests.slice(3), ['put-desktop'])
  `)
})

test('after restart LAN retirement waits for duty and retries only the failed single DELETE', () => {
  runCase(restartLan + `
    await restart()
    assert.equal(status().provider, 'direct')
    pull = true
    startRefused = true
    await restart()
    assert.equal(status().issue, 'deviceUnavailable')
    assert.deepEqual(requests, ['put-direct', 'put-desktop'])
    startRefused = false
    revokeFailures = 1
    await advance(2000)
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct'])
    assert.equal(status().issue, 'network')
    const installs = duty.length
    await advance(5000)
    await flush()
    assert.deepEqual(requests, ['put-direct', 'put-desktop', 'delete-direct', 'delete-direct'])
    assert.equal(duty.length, installs)
    assert.deepEqual([...records.keys()], ['desktop'])
    await restart()
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(requests.slice(4), ['put-desktop'])
    assert.equal(timers.size, 0)
  `)
})

test('Android retries a refused duty start without repeating an accepted PUT', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false }, providers: { desktop: true } })
    startRefused = true
    await render()
    assert.deepEqual(status(), { status: 'error', provider: 'desktop', issue: 'deviceUnavailable' })
    assert.equal(timers.size, 1)
    startRefused = false
    await advance(2000)
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.equal(hostCalls, 1)
    assert.equal(tokenCalls, 1)
    assert.equal(registerCalls, 1)
    assert.deepEqual(duty, [duty[0], duty[0]])
    assert.equal(timers.size, 0)
  `)
})

test('a pending local duty retry cannot reinstall a computer during offline removal', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false }, providers: { desktop: true } })
    dutyFailures = 1
    await render()
    assert.equal(status().status, 'error')
    removing = true
    await advance(2000)
    assert.equal(duty.length, 1)
    assert.equal(registerCalls, 1)
    assert.notEqual(status().status, 'registered')
    assert.equal(timers.size, 0)
  `)
})

test('disabling reminders retries a failed local stop without registering again', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false }, providers: { desktop: true } })
    preferences.notifications = { decisions: false, completed: false, errors: false }
    removeRefused = true
    await render()
    assert.equal(status().status, 'error')
    assert.equal(status().issue, 'storage')
    removeRefused = false
    await advance(2000)
    assert.deepEqual(status(), { status: 'registered', provider: 'desktop' })
    assert.deepEqual(duty, [['fixture-host', undefined], ['fixture-host', undefined]])
    assert.equal(registerCalls, 1)
    assert.equal(timers.size, 0)
  `)
})

test('a fresh direct token supersedes a failed duty cleanup after channel change', () => {
  runCase(`
    removeRefused = true
    await render()
    assert.equal(status().issue, 'storage')
    removeRefused = false
    tokenListener({ data: 'rotated' })
    await flush()
    assert.deepEqual(inputs.map(input => input.token), ['fixture-token', 'rotated'])
    assert.deepEqual(status(), { status: 'registered', provider: 'direct' })
    assert.equal(timers.size, 0)
  `)
})

test('permission revocation retries a failed duty stop without repeating remote cleanup', () => {
  runCase(`
    permission = false
    removeRefused = true
    await render()
    assert.equal(status().status, 'permissionRequired')
    assert.equal(status().issue, 'storage')
    assert.equal(revoked, 1)
    removeRefused = false
    await advance(2000)
    assert.deepEqual(status(), { status: 'permissionRequired' })
    assert.equal(revoked, 1)
    assert.equal(hostCalls, 0)
    assert.equal(duty.length, 2)
    assert.equal(timers.size, 0)
  `)
})

test('Android duty failure cannot reinstall a host after permission revocation or unmount', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false }, providers: { desktop: true } })
    dutyFailures = 5
    await render()
    assert.equal(status().status, 'error')
    permission = false
    await advance(2000)
    assert.equal(status().status, 'permissionRequired')
    assert.deepEqual(duty.at(-1), ['fixture-host', undefined])
    assert.equal(revoked, 1)
    permission = true
    retry()
    await flush()
    assert.equal(registerCalls, 2)
    assert.equal(status().status, 'error')
    unmount()
    await advance(60000)
    assert.equal(duty.length, 3)
    assert.equal(timers.size, 0)
  `)
})

test('iOS without the computer keys registers through Expo and never starts the Android service', () => {
  runCase(`
    platformOS = 'ios'
    hostImpl = async () => ({ platforms: { android: false, ios: false }, providers: { expo: true, desktop: true }, status: 'configured' })
    tokenImpl = async provider => provider === 'expo' ? 'ExponentPushToken[fixture]' : 'unexpected'
    await render()
    assert.deepEqual(status(), { status: 'registered', provider: 'expo' })
    assert.equal(inputs[0].provider, 'expo')
    assert.equal(inputs[0].token, 'ExponentPushToken[fixture]')
    assert.deepEqual(duty.at(-1), ['fixture-host', undefined])
  `)
})

test('a computer from before relay providers keeps the direct registration body', () => {
  runCase(`
    await render()
    assert.deepEqual(status(), { status: 'registered', provider: 'direct' })
    assert.deepEqual(tokenProviders, ['direct'])
    assert.equal('provider' in inputs[0], false, 'old computers reject unknown registration fields')
    hostImpl = async () => ({ platforms: { android: false, ios: false }, status: 'notConfigured' })
    retry(); await flush()
    assert.equal(status().status, 'notConfigured')
    assert.deepEqual(duty.at(-1), ['fixture-host', undefined])
  `)
})

test('the background service stops for a computer when every reminder is off or permission is revoked', () => {
  runCase(`
    hostImpl = async () => ({ platforms: { android: false, ios: false }, providers: { expo: true, desktop: true }, status: 'configured' })
    tokenImpl = async () => 'p'.repeat(43)
    preferences.notifications = { decisions: false, completed: false, errors: false }
    await render()
    assert.equal(status().status, 'registered')
    assert.deepEqual(duty.at(-1), ['fixture-host', undefined])
    preferences.notifications = { decisions: true, completed: false, errors: false }
    await render()
    assert.equal(duty.at(-1)[1].token, 'p'.repeat(43))
    permission = false
    retry(); await flush()
    assert.equal(status().status, 'permissionRequired')
    assert.deepEqual(duty.at(-1), ['fixture-host', undefined])
    // A network failure is not a reason to drop the connection the service already holds.\n    permission = true
    const kept = duty.length
    hostImpl = async () => { throw new ApiError('offline', 0, 'NETWORK_ERROR') }
    retry(); await flush()
    assert.equal(status().issue, 'network')
    assert.equal(duty.length, kept)
  `)
})

test('an iPhone registered through Expo is told when the computer cannot send through it', () => {
  runCase(`
    platformOS = 'ios'
    hostImpl = async () => ({ platforms: { android: false, ios: false }, providers: { expo: true, desktop: true }, relayErrors: { expo: '电脑连不上 Expo 推送服务（exp.host）' }, status: 'configured' })
    tokenImpl = async () => 'ExponentPushToken[fixture]'
    await render()
    assert.deepEqual(status(), { status: 'registered', provider: 'expo', issue: 'relayFailing', error: '电脑连不上 Expo 推送服务（exp.host）' })
    assert.equal(registerCalls, 1, 'the registration itself still stands')
    hostImpl = async () => ({ platforms: { android: false, ios: false }, providers: { expo: true, desktop: true }, status: 'configured' })
    retry(); await flush()
    assert.deepEqual(status(), { status: 'registered', provider: 'expo' })
  `)
})
