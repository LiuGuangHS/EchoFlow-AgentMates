import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

/** Isolated process: native modules are mocked before AppContext can load them. */
function runCase(body: string, platform: 'ios' | 'android' | 'web' = 'ios', setup = '') {
  const script = `
    globalThis.__DEV__ = false
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = await import(${JSON.stringify(import.meta.resolve('react'))})
    let slots = [], cursor = 0, effects = []
    const providerSlots = [], connectionSlots = []
    const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React,
      createContext(value) { const context = { value, Provider: null }; const Provider = () => null; Provider.context = context; context.Provider = Provider; return context },
      useContext: context => context.value,
      useState(initial) { const id = cursor++; if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial; const owner = slots; return [slots[id], next => { owner[id] = typeof next === 'function' ? next(owner[id]) : next }] },
      useMemo(make, deps) { const id = cursor++; if (!slots[id] || !same(slots[id].deps, deps)) slots[id] = { deps, value: make() }; return slots[id].value },
      useCallback(value, deps) { const id = cursor++; if (!slots[id] || !same(slots[id].deps, deps)) slots[id] = { deps, value }; return slots[id].value },
      useRef(initial) { const id = cursor++; return slots[id] ??= { current: initial } },
      useEffect(effect, deps) {
        const id = cursor++, owner = slots
        if (!slots[id] || !same(slots[id].deps, deps)) {
          const previous = slots[id]
          slots[id] = { deps }
          effects.push(() => { previous?.cleanup?.(); owner[id].cleanup = effect() })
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
    const listeners = new Set()
    const AppState = { currentState: 'active', addEventListener: (_name, listener) => { listeners.add(listener); return { remove: () => listeners.delete(listener) } } }
    const emit = state => { AppState.currentState = state; [...listeners].forEach(listener => listener(state)) }
    const alerts = []
    mock.module('react-native', () => ({
      Alert: { alert: (...args) => alerts.push(args) },
      Platform: { OS: ${JSON.stringify(platform)} }, AppState, BackHandler: AppState,
      View: 'View', Pressable: 'Pressable', ScrollView: 'ScrollView', RefreshControl: 'RefreshControl',
    }))
    let updates = 0
    mock.module(${JSON.stringify(import.meta.resolve('./androidUpdates'))}, () => ({
      startAndroidUpdateChecks() { updates++; return () => { updates-- } },
    }))
    let launches = 0
    const receipt = { instanceId: 'local-id', port: 40111, credential: 'private-launch', workDir: '/project' }
    const runtime = { available: true, async start() { launches++; return receipt }, async stop() {} }
    mock.module(${JSON.stringify(import.meta.resolve('../../modules/echoflow-local-runtime'))}, () => ({ localRuntime: runtime }))
    mock.module('expo-notifications', () => ({}))
    mock.module('expo-network', () => ({
      addNetworkStateListener: () => ({ remove() {} }),
      getNetworkStateAsync: async () => ({ isConnected: true }),
    }))
    const hostA = { id: 'fixture-a', name: 'Fixture A', url: 'https://a.fixture.invalid', auth: 'remote' }
    const hostB = { id: 'fixture-b', name: 'Fixture B', url: 'http://127.0.0.1:3456', auth: 'lan' }
    const metadata = new Map([['agentmates.hosts', JSON.stringify({ version: 1, hosts: [hostA, hostB], selectedId: hostA.id })]])
    const secrets = new Map([['agentmates.host.fixture-a', 'native_fake-a'], ['agentmates.host.fixture-b', 'fake-lan-b']])
    let readMetadata = async key => metadata.get(key) ?? null
    let browserLocation = null
    mock.module(${JSON.stringify(import.meta.resolve('../../modules/agentmates-duty'))}, () => ({ default: null }))
    ${setup}
    const originalMetadata = metadata.get('agentmates.hosts')
    let expectedMetadata = originalMetadata
    const reads = [], writes = []
    let read = async key => secrets.get(key) ?? null
    let beforeWrite = async () => {}
    mock.module('@react-native-async-storage/async-storage', () => ({ default: {
      getItem: key => readMetadata(key),
      setItem: async (key, value) => { writes.push(['metadata-set', key]); await beforeWrite(key, value); metadata.set(key, value) },
      removeItem: async key => { writes.push(['metadata-remove', key]); await beforeWrite(key); metadata.delete(key) },
    } }))
    mock.module('expo-secure-store', () => ({
      getItemAsync: async key => { reads.push(key); return read(key) },
      setItemAsync: async (key, value) => { writes.push(['secret-set', key]); secrets.set(key, value) },
      deleteItemAsync: async key => { writes.push(['secret-remove', key]); secrets.delete(key) },
    }))
    mock.module('expo-crypto', () => ({
      getRandomBytes: () => new Uint8Array(16),
      CryptoDigestAlgorithm: { SHA256: 'sha256' },
      digestStringAsync: async () => 'fixture',
      AESEncryptionKey: { import: async () => ({}) },
      AESSealedData: { fromCombined: value => value },
      aesDecryptAsync: async () => new TextEncoder().encode(JSON.stringify({
        hostId: hostA.id, url: 'https://new.fixture.invalid', issuedAt: Date.now(),
      })),
    }))
    const revocations = []
    mock.module(${JSON.stringify(import.meta.resolve('./devicePushToken'))}, () => ({ getDevicePushToken() {}, getExpoPushToken() {} }))
    mock.module(${JSON.stringify(import.meta.resolve('./h5'))}, () => ({ isH5: !!browserLocation, h5Location: () => browserLocation, reconnectH5() {} }))
    mock.module(${JSON.stringify(import.meta.resolve('./api'))}, () => ({ createApiClient: (host, credential, instanceId) => ({
      host, credential, instanceId, async verify() { assert.equal(instanceId, receipt.instanceId) },
      async request(path, options) {
        revocations.push([host.id, path, options.method])
        throw Error('computer offline')
      },
      async get() { return { providers: [], activeId: null } },
    }) }))
    const module = await import(${JSON.stringify(import.meta.resolve('./AppContext'))})
    const flushEffects = async () => { const pending = effects; effects = []; pending.forEach(effect => effect()); await flush() }
    let context
    const renderProvider = async () => {
      slots = providerSlots; cursor = 0
      const element = module.AppProvider({ children: null })
      const result = element.type(element.props)
      context = result.type.context
      context.value = result.props.value
      await flushEffects()
    }
    await renderProvider(); await renderProvider()
    let selected = hostA.id, connection
    const render = async () => {
      slots = connectionSlots; cursor = 0
      connection = module.useConnection(selected)
      await flushEffects()
      slots = connectionSlots; cursor = 0
      connection = module.useConnection(selected)
      await flushEffects()
      return connection
    }
    const unmount = () => { connectionSlots.forEach(slot => slot?.cleanup?.()); effects = [] }
    ${body}
    unmount()
    assert.equal(timers.size, 0, 'unmount cancels retry timers')
    assert.equal(writes.length, 0, 'recovery must not mutate metadata or secrets')
    assert.equal(metadata.get('agentmates.hosts'), expectedMetadata)
  `
  return execFileSync(process.execPath, ['--no-env-file', '--no-install', '-'], {
    cwd: new URL('../', import.meta.url),
    input: script,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
  })
}

const dutySetup = `
  const proof = 'A'.repeat(64)
  const pending = { [hostA.id]: proof }
  const acknowledged = []
  const retired = []
  const requests = []
  const issuedAt = Date.now()
  Date.now = () => issuedAt
  const moved = { ...hostA, url: 'https://new.fixture.invalid', addressUpdatedAt: issuedAt }
  const checkMove = () => {
    expectedMetadata = JSON.stringify({ version: 1, hosts: [moved, hostB], selectedId: hostA.id })
    assert.deepEqual(writes.splice(0), [['metadata-set', 'agentmates.hosts']])
  }
  const removed = []
  const duty = {
    pendingAddresses: () => ({ ...pending }),
    confirmAddress(id, value) {
      acknowledged.push([id, value])
      if (pending[id] === value) delete pending[id]
    },
    retireAddress(id, origin, value, credential) {
      if (id !== hostA.id || origin !== hostA.url || credential !== 'native_fake-a' || pending[id] !== value) return
      retired.push(id)
    },
    removeHost(id) {
      removed.push(id)
      delete pending[id]
    },
    retainHosts(ids) {
      for (const id of Object.keys(pending)) if (!JSON.parse(ids).includes(id)) delete pending[id]
    },
    setAppActive() {},
  }
  mock.module(${JSON.stringify(import.meta.resolve('../../modules/agentmates-duty'))}, () => ({ default: duty }))
  mock.module('expo/fetch', () => ({ fetch: async (url, init) => {
    requests.push([url, init.headers.Authorization])
    return { url, status: 200, ok: true, text: async () => '{"authenticated":true}' }
  } }))
`

const mountBridge = `
  mock.module('expo-router', () => ({ router: {}, useRootNavigationState: () => null }))
  mock.module('expo-notifications', () => ({
    getPresentedNotificationsAsync: async () => [], getLastNotificationResponse: () => null,
    addNotificationReceivedListener: () => ({ remove() {} }),
    addNotificationResponseReceivedListener: () => ({ remove() {} }),
    setNotificationHandler() {}, setNotificationCategoryAsync() {},
  }))
  mock.module('../src/state/notificationChannel', () => ({ ensureNotificationChannel() {} }))
  mock.module('../src/state/PushRegistrationContext', () => ({ usePushRegistration: () => null }))
  mock.module('../src/state/PreferencesContext', () => ({ usePreferences: () => ({}) }))
  mock.module('../src/state/DashboardContext', () => ({ useDashboard: () => ({}) }))
  const { NotificationBridge } = await import('../src/state/NotificationBridge')
  const renderBridge = async () => {
    slots = connectionSlots
    cursor = 0
    NotificationBridge()
    await flushEffects()
    await Bun.sleep(0)
  }
`

test('Android keeps a duty address through registry read failures and verifies it once on foreground recovery', () => {
  runCase(`
    ${mountBridge}
    await renderBridge()
    assert.equal(context.value.ready, true)
    assert.equal(context.value.error, 'device list unavailable')
    assert.equal(await context.value.recoverAddress({ hostId: hostA.id, addressProof: proof }, new AbortController().signal), 'retry')
    assert.deepEqual(acknowledged, [])
    assert.deepEqual(reads, [])
    emit('background')
    emit('active')
    await flush()
    await renderProvider()
    await renderBridge()
    assert.equal(pending[hostA.id], proof)
    assert.deepEqual(acknowledged, [])
    assert.deepEqual(requests, [])
    assert.deepEqual(writes, [])
    readable = true
    emit('background')
    await advance(60000)
    assert.equal(registryReads, 2)
    emit('active')
    await flush()
    await renderProvider()
    assert.equal(context.value.error, '')
    assert.equal(context.value.registry.selectedId, hostA.id)
    await renderBridge()
    await renderProvider()
    await renderBridge()
    emit('background')
    emit('active')
    await Bun.sleep(0)
    assert.deepEqual(requests, [['https://new.fixture.invalid/api/public-access/session', 'Bearer native_fake-a']])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.deepEqual(pending, {})
    assert.deepEqual(retired, [hostA.id])
    assert.deepEqual(context.value.registry.hosts, [moved, hostB])
    checkMove()
    unmount()
    providerSlots.forEach(slot => slot?.cleanup?.())
    assert.equal(listeners.size, 0)
  `, 'android', `
    ${dutySetup}
    let readable = false
    let registryReads = 0
    readMetadata = async key => {
      if (key === 'agentmates.hosts') {
        registryReads++
        if (!readable) throw Error('device list unavailable')
      }
      return metadata.get(key) ?? null
    }
  `)
})

test('a failed registry reread defers the paired notice while an obsolete notice can be confirmed', () => {
  runCase(`
    ${mountBridge}
    pending[hostB.id] = 'B'.repeat(64)
    const originalRead = readMetadata
    readMetadata = async () => { throw Error('device list unavailable') }
    await renderBridge()
    assert.deepEqual(acknowledged, [[hostB.id, 'B'.repeat(64)]])
    assert.deepEqual(pending, { [hostA.id]: proof })
    assert.deepEqual(requests, [])
    assert.deepEqual(writes, [])
    assert.deepEqual(retired, [])
    readMetadata = originalRead
    emit('background')
    emit('active')
    await Bun.sleep(0)
    assert.deepEqual(acknowledged, [[hostB.id, 'B'.repeat(64)], [hostA.id, proof]])
    assert.deepEqual(retired, [hostA.id])
    assert.equal(requests.length, 1)
    checkMove()
  `, 'android', dutySetup)
})

test('finishing a verified address cannot discard a newer duty proof waiting for delivery', () => {
  runCase(`
    ${mountBridge}
    const newer = 'B'.repeat(64)
    beforeWrite = async () => { pending[hostA.id] = newer }
    await renderBridge()
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.equal(pending[hostA.id], newer)
    assert.deepEqual(retired, [])
    checkMove()
  `, 'android', dutySetup)
})

test('only the original duty binding is offered for retirement when another proof arrives at the native boundary', () => {
  runCase(`
    ${mountBridge}
    const newer = 'C'.repeat(64)
    const attempts = []
    beforeWrite = async () => {
      duty.pendingAddresses = () => {
        const snapshot = { ...pending }
        pending[hostA.id] = newer
        return snapshot
      }
      duty.retireAddress = (...args) => {
        attempts.push(args)
        pending[hostA.id] = newer
      }
    }
    await renderBridge()
    assert.equal(pending[hostA.id], newer)
    assert.deepEqual(attempts, [[hostA.id, hostA.url, proof, 'native_fake-a']])
    assert.deepEqual(removed, [])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    checkMove()
  `, 'android', dutySetup)
})

test('a failing retirement cannot fall back to clearing a replacement registration by ID', () => {
  runCase(`
    ${mountBridge}
    let attempts = 0
    duty.retireAddress = () => {
      attempts++
      throw Error('service unavailable')
    }
    await renderBridge()
    await renderProvider()
    assert.deepEqual(removed, [])
    assert.equal(attempts, 1)
    assert.equal(context.value.registry.hosts[0].url, moved.url)
    checkMove()
  `, 'android', dutySetup)
})

test('a failed foreground retirement keeps the proof for a cold offline restart', () => {
  const snapshot = JSON.parse(runCase(`
    ${mountBridge}
    duty.retireAddress = () => { throw Error('duty storage locked') }
    await renderBridge()
    await renderProvider()
    assert.deepEqual(context.value.registry.hosts, [moved, hostB])
    assert.equal(requests.length, 1)
    assert.deepEqual(acknowledged, [])
    assert.equal(pending[hostA.id], proof)
    checkMove()
    const { writeSync } = await import('node:fs')
    writeSync(1, JSON.stringify({ registry: expectedMetadata, pending, issuedAt }))
  `, 'android', dutySetup))
  runCase(`
    ${mountBridge}
    await renderBridge()
    await renderProvider()
    assert.deepEqual(requests, [])
    assert.deepEqual(retired, [hostA.id])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.deepEqual(pending, {})
    assert.deepEqual(removed, [])
  `, 'android', `
    const snapshot = ${JSON.stringify(snapshot)}
    Date.now = () => snapshot.issuedAt
    metadata.set('agentmates.hosts', snapshot.registry)
    ${dutySetup}
    assert.deepEqual(pending, snapshot.pending)
    duty.reconcileAddress = (id, origin, value, credential) => {
      assert.deepEqual([id, origin, value, credential], [hostA.id, moved.url, proof, 'native_fake-a'])
      if (pending[id] === value) retired.push(id)
    }
  `)
})

test('a failed offline duty removal preserves pairing and revocation proof until local retry', () => {
  runCase(`
    const key = 'agentmates.push.' + hostA.id
    const raw = JSON.stringify({ version: 1, tokens: ['fixture-token'] })
    secrets.set(key, raw)
    const stop = duty.removeHost
    duty.removeHost = () => { throw Error('duty storage unavailable') }
    await assert.rejects(context.value.remove(hostA.id), /移除未完成/)
    assert.equal(secrets.get(key), raw)
    assert.equal(await context.value.credential(hostA.id), 'native_fake-a')
    assert.equal(metadata.get('agentmates.hosts'), originalMetadata)
    assert.deepEqual(writes, [])
    assert.deepEqual(revocations, [[hostA.id, '/api/sessions/mobile-push', 'DELETE']])
    duty.removeHost = stop
    await context.value.remove(hostA.id)
    await renderProvider()
    assert.deepEqual(removed, [hostA.id])
    assert.equal(revocations.length, 2)
    assert.equal(secrets.has(key), false)
    assert.equal(await context.value.credential(hostA.id), null)
    assert.deepEqual(context.value.registry.hosts, [hostB])
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostB], selectedId: hostB.id })
    assert.ok(writes.splice(0).every(([action, key]) => action === 'secret-remove'
      ? key.endsWith(hostA.id) : action === 'metadata-set' && key === 'agentmates.hosts'))
  `, 'android', dutySetup)
})

test('a failed registry write after stopping duty preserves the original offline revocation proof', () => {
  runCase(`
    const key = 'agentmates.push.' + hostA.id
    const original = JSON.stringify({ version: 1, tokens: ['offline-token'], extra: 'preserve' })
    secrets.set(key, original)
    beforeWrite = async () => { throw Error('registry unavailable') }
    await assert.rejects(context.value.remove(hostA.id), /registry unavailable/)
    assert.deepEqual(removed, [hostA.id])
    assert.equal(metadata.get('agentmates.hosts'), originalMetadata)
    assert.equal(await context.value.credential(hostA.id), 'native_fake-a')
    assert.equal(secrets.get(key), original)
    assert.equal(module.pushRegistrations.isBlocked(hostA.id), false)
    beforeWrite = async () => {}
    await context.value.remove(hostA.id)
    await renderProvider()
    assert.equal(revocations.length, 2)
    assert.equal(secrets.has(key), false)
    assert.deepEqual(context.value.registry.hosts, [hostB])
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostB], selectedId: hostB.id })
    assert.ok(writes.splice(0).every(([, key]) => key.endsWith(hostA.id) || key === 'agentmates.hosts'))
  `, 'android', dutySetup)
})

test('older duty bridges with pending addresses only receive proof-specific acknowledgements', () => {
  runCase(`
    ${mountBridge}
    delete duty.retireAddress
    await renderBridge()
    assert.deepEqual(removed, [])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.deepEqual(pending, {})
    checkMove()
  `, 'android', dutySetup)
})

test('a verified push still retires the old connection on builds without duty address storage', () => {
  runCase(`
    delete duty.pendingAddresses
    delete duty.retireAddress
    const result = await context.value.recoverAddress({ hostId: hostA.id, addressProof: proof }, new AbortController().signal)
    assert.equal(result, 'verified')
    assert.deepEqual(removed, [hostA.id])
    assert.deepEqual(acknowledged, [])
    checkMove()
  `, 'android', dutySetup)
})

test('a cancelled write completing after resume cannot remove a replacement by ID on older builds', () => {
  runCase(`
    delete duty.pendingAddresses
    delete duty.retireAddress
    const controller = new AbortController()
    beforeWrite = async () => {
      emit('background')
      controller.abort()
      emit('active')
    }
    const result = await context.value.recoverAddress({ hostId: hostA.id, addressProof: proof }, controller.signal)
    assert.equal(result, 'retry')
    assert.deepEqual(removed, [])
    checkMove()
  `, 'android', dutySetup)
})

test.each(['same proof', 'newer proof'])('backgrounding during a verified write retires the old duty binding on return even if registration fails: %s', outcome => {
  runCase(`
    ${mountBridge}
    const newer = ${outcome === 'newer proof'} ? 'B'.repeat(64) : undefined
    const confirm = duty.confirmAddress
    duty.confirmAddress = (id, value) => {
      if (newer) pending[id] = newer
      confirm(id, value)
    }
    beforeWrite = async () => emit('background')
    await renderBridge()
    assert.deepEqual(acknowledged, [])
    assert.deepEqual(retired, [])
    assert.equal(pending[hostA.id], proof)
    await renderProvider()
    await renderBridge()
    assert.equal(context.value.registry.hosts[0].url, moved.url)
    emit('active')
    duty.setHost = () => { throw Error('registration unavailable') }
    module.backgroundDuty.set(hostA.id, { hostId: hostA.id, origin: moved.url })
    await Bun.sleep(0)
    assert.deepEqual(retired, [hostA.id])
    assert.deepEqual(removed, [])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.deepEqual(pending, newer ? { [hostA.id]: newer } : {})
    assert.equal(requests.length, 1)
    checkMove()
  `, 'android', dutySetup)
})

const restartCases = ['old', 'current', 'paired again', 'newer proof', 'legacy bridge', 'retry']
test.each(restartCases)('cold start after a background address commit: %s', outcome => {
  const snapshot = JSON.parse(runCase(`
    ${mountBridge}
    beforeWrite = async () => emit('background')
    await renderBridge()
    await renderProvider()
    assert.deepEqual(acknowledged, [])
    assert.deepEqual(retired, [])
    assert.deepEqual(removed, [])
    assert.equal(requests.length, 1)
    assert.equal(pending[hostA.id], proof)
    assert.deepEqual(context.value.registry.hosts, [moved, hostB])
    checkMove()
    const { writeSync } = await import('node:fs')
    writeSync(1, JSON.stringify({
      registry: metadata.get('agentmates.hosts'), pending, origin: hostA.url, issuedAt,
    }))
  `, 'android', dutySetup))
  runCase(`
    ${mountBridge}
    await renderBridge()
    await renderProvider()
    assert.deepEqual(context.value.registry.hosts, [moved, hostB])
    module.backgroundDuty.set(hostA.id, { hostId: hostA.id, origin: moved.url })
    if (outcome === 'retry') {
      assert.deepEqual(acknowledged, [])
      assert.deepEqual(retired, [])
      assert.equal(pending[hostA.id], proof)
      emit('background')
      emit('active')
      await Bun.sleep(0)
    }
    assert.equal(registrations, 1)
    assert.deepEqual(removed, [])
    assert.deepEqual(requests, [])
    assert.deepEqual(acknowledged, [[hostA.id, proof]])
    assert.deepEqual(pending, outcome === 'newer proof' ? { [hostA.id]: newer } : {})
    assert.deepEqual(retired, outcome === 'old' || outcome === 'retry' ? [hostA.id] : [],
      'cold start after registration failure must retire only the previous duty origin')
    const args = [hostA.id, moved.url, proof, 'native_fake-a']
    const expected = outcome === 'legacy bridge' ? [] : [args]
    if (outcome === 'retry') expected.push(args)
    assert.deepEqual(attempts, expected)
  `, 'android', `
    const outcome = ${JSON.stringify(outcome)}
    const snapshot = ${JSON.stringify(snapshot)}
    Date.now = () => snapshot.issuedAt
    metadata.set('agentmates.hosts', snapshot.registry)
    ${dutySetup}
    assert.deepEqual(pending, snapshot.pending)
    const attempts = []
    const newer = 'B'.repeat(64)
    const dutyOrigin = outcome === 'current' ? moved.url : snapshot.origin
    const binding = outcome === 'paired again' ? 'native_replacement' : 'native_fake-a'
    let registrations = 0
    duty.setHost = () => { registrations++; throw Error('registration unavailable') }
    if (outcome !== 'legacy bridge') duty.reconcileAddress = (id, origin, value, credential) => {
      attempts.push([id, origin, value, credential])
      if (outcome === 'retry' && attempts.length === 1) throw Error('duty storage unavailable')
      if (outcome === 'newer proof') pending[id] = newer
      if (id === hostA.id && origin !== dutyOrigin && credential === binding && pending[id] === value)
        retired.push(id)
    }
  `)
})

test('native provider publishes address progress and repair only for the verified computer', () => {
  runCase(`
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    mock.module('expo/fetch', () => ({ fetch: async url => {
      started.resolve()
      await gate.promise
      return { url, status: 200, ok: true, text: async () => '{"authenticated":false}' }
    } }))
    const task = context.value.recoverAddress({ hostId: hostA.id, addressProof: 'fixture' }, new AbortController().signal)
    await Promise.race([started.promise, task])
    await renderProvider()
    assert.equal(context.value.addressRecovery.get(hostA.id)?.status, 'checking')
    assert.equal(context.value.addressRecovery.has(hostB.id), false)
    gate.resolve()
    await assert.rejects(task, { status: 401 })
    await renderProvider()
    assert.equal(context.value.addressRecovery.get(hostA.id)?.status, 'repair')
    assert.equal(context.value.registry.hosts[0].url, hostA.url)
  `)
})

test('a late address check for a computer cannot change the selected phone or its credential', () => {
  runCase(`
    const started = Promise.withResolvers()
    const response = Promise.withResolvers()
    mock.module('expo/fetch', () => ({ fetch: async url => {
      started.resolve()
      await response.promise
      return { url, status: 200, ok: true, text: async () => '{"authenticated":false}' }
    } }))
    const probe = context.value.recoverAddress({ hostId: hostA.id, addressProof: 'fixture' }, new AbortController().signal)
    await Promise.race([started.promise, probe])
    assert.equal(await context.value.startPhone(), true)
    await renderProvider()
    selected = context.value.registry.selectedId
    assert.equal(selected, '@phone')
    assert.equal(context.value.addressRecovery.get(hostA.id).status, 'checking')
    response.resolve()
    await assert.rejects(probe, { status: 401 })
    await renderProvider()
    assert.equal(context.value.addressRecovery.get(hostA.id).status, 'repair')
    assert.equal(context.value.addressRecovery.has('@phone'), false)
    assert.equal(context.value.registry.selectedId, '@phone')
    assert.equal((await render()).client.credential, receipt.credential)
    assert.equal(launches, 1)
    assert.deepEqual(writes.splice(0), [['metadata-set', 'agentmates.phone.selected']])
  `, 'android')
})

test('native app startup owns one automatic update watcher on Android only', () => {
  runCase(`
    await Bun.sleep(0)
    assert.equal(updates, 1)
    providerSlots.forEach(slot => slot?.cleanup?.())
    assert.equal(updates, 0)
  `, 'android')
  runCase('assert.equal(updates, 0)')
})

test('Android enables the bundled renderer independently of the local runtime', () => {
  const bundled = 'runtime.workspaceAvailable = true'
  runCase(`
    assert.equal(context.value.workspaceAvailable, true)
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.equal(launches, 0)
  `, 'android', bundled)
  const fallback = 'assert.ok(!context.value.workspaceAvailable)'
  runCase(fallback, 'android')
  runCase(fallback, 'android', 'runtime.workspaceAvailable = false')
  runCase(fallback, 'android', 'runtime.available = false')
  runCase(`
    assert.equal(context.value.workspaceAvailable, true)
    assert.equal(context.value.startPhone, undefined)
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.equal(launches, 0)
    const page = context.value.drafts.workspace.bind(hostA.id)
    await page.load()
    page.update({ type: 'preference', key: 'agentmates-locale', value: 'en' })
    await flush()
    assert.equal(JSON.parse(saved.get('@ui')).preferences['agentmates-locale'], 'en')
  `, 'android', `
    runtime.available = false
    runtime.workspaceAvailable = true
    const saved = new Map()
    runtime.getWorkspaceItem = async key => saved.get(key) ?? null
    runtime.setWorkspaceItem = async (key, value) => { saved.set(key, value) }
  `)
  runCase(`
    assert.equal(context.value.workspaceAvailable, true)
    assert.equal(context.value.startPhone, undefined)
    assert.ok(!context.value.registry.selectedId)
    assert.equal(launches, 0)
  `, 'android', bundled + '; runtime.available = false; metadata.clear(); secrets.clear()')
  runCase(fallback, 'ios', bundled)
  runCase(fallback, 'web', bundled)
})

test('returning from the picker keeps the workspace client only while its credential and address match', () => {
  runCase(`
    selected = undefined
    const original = (await render()).client
    await context.value.select(hostA.id)
    await renderProvider()
    assert.equal((await render()).client, original)
    secrets.set('agentmates.host.fixture-a', 'native_rotated')
    await context.value.select(hostA.id)
    await renderProvider()
    const rotated = (await render()).client
    assert.notEqual(rotated, original)
    assert.equal(rotated.credential, 'native_rotated')
    const moved = { ...hostA, url: 'https://moved.fixture.invalid', addressUpdatedAt: 1 }
    expectedMetadata = JSON.stringify({ version: 1, hosts: [moved, hostB], selectedId: moved.id })
    metadata.set('agentmates.hosts', expectedMetadata)
    await context.value.select(moved.id)
    await renderProvider()
    const replacement = (await render()).client
    assert.notEqual(replacement, rotated)
    assert.equal(replacement.host.url, moved.url)
    assert.ok(writes.splice(0).every(([action]) => action.startsWith('metadata')))
  `, 'android', 'runtime.workspaceAvailable = true')
})

test('foreground resume recovers a saved credential after a temporary local read failure', () => {
  runCase(`
    read = async key => { if (reads.length === 1) throw new Error('keychain temporarily unavailable'); return secrets.get(key) ?? null }
    await render()
    assert.equal(connection.client, null)
    emit('background'); await advance(60000)
    assert.equal(reads.length, 1, 'do not retry while the phone is locked/backgrounded')
    emit('active'); await render()
    assert.equal(connection.client?.credential, 'native_fake-a', 'saved credential must recover without re-pairing')
    assert.equal(connection.error, '')
  `)
})

test('returning to a host clears an old credential error after a successful read', () => {
  runCase(`
    read = async key => { if (reads.length === 1) throw new Error('temporary read failure'); return secrets.get(key) ?? null }
    await render()
    selected = hostB.id; await render()
    assert.equal(connection.client?.credential, 'fake-lan-b')
    selected = hostA.id; await render()
    assert.equal(connection.client?.credential, 'native_fake-a')
    assert.equal(connection.error, '', 'a recovered host must not retain the previous pairing error')
  `)
})

test('temporary reads retry finitely in foreground and stop after recovery', () => {
  runCase(`
    read = async () => { throw new Error('storage unavailable') }
    await render()
    assert.equal(connection.credentialIssue, 'unavailable')
    for (const delay of [1000, 3000, 10000]) await advance(delay)
    assert.equal(reads.length, 4)
    assert.equal(timers.size, 0, 'persistent storage errors must not poll forever')
    read = async key => secrets.get(key) ?? null
    emit('background'); emit('active'); await render()
    assert.equal(connection.error, '')
    assert.equal(connection.credentialIssue, null)
    const client = connection.client
    emit('inactive'); emit('active'); await render()
    assert.equal(connection.client, client, 'ordinary foregrounding must preserve the established client')
    assert.equal(reads.length, 5)
  `)
})

test('a short local read failure recovers automatically while remaining in foreground', () => {
  runCase(`
    read = async key => { if (reads.length === 1) throw new Error('temporary read failure'); return secrets.get(key) ?? null }
    await render()
    await advance(1000); await render()
    assert.equal(connection.client?.credential, 'native_fake-a')
    assert.equal(connection.error, '')
    assert.equal(timers.size, 0)
    await advance(60000)
    assert.equal(reads.length, 2)
  `)
})

test('the H5 cookie/loopback empty credential remains a valid restored value', () => {
  runCase(`
    context.value = { ...context.value, credential: async () => '' }
    await render()
    assert.equal(connection.client?.credential, '')
    assert.equal(connection.credential, '')
    assert.equal(connection.credentialIssue, null)
    assert.equal(connection.error, '')
    emit('inactive'); emit('active'); await render()
    assert.equal(connection.credential, '')
    assert.equal(reads.length, 0, 'H5 must not fall back to native secret storage')
  `)
})

test('background startup defers credential reads until foreground', () => {
  runCase(`
    emit('background')
    await render()
    assert.equal(reads.length, 0)
    assert.equal(connection.client, null)
    emit('active'); await render()
    assert.equal(connection.client?.credential, 'native_fake-a')
  `)
})

test('a missing credential stays unavailable without deleting the paired host or retry polling', () => {
  runCase(`
    read = async () => null
    await render()
    assert.equal(connection.client, null)
    assert.equal(connection.credentialIssue, 'missing')
    assert.equal(connection.host.id, hostA.id)
    await advance(60000)
    assert.equal(reads.length, 2)
    assert.equal(connection.error.includes('移除'), false)
  `)
})

test('late reads from the old foreground cannot replace a recovered credential', () => {
  runCase(`
    let rejectOld
    read = key => reads.length === 1 ? new Promise((_, reject) => { rejectOld = reject }) : Promise.resolve(secrets.get(key) ?? null)
    await render()
    emit('background'); emit('active'); await render()
    assert.equal(connection.client?.credential, 'native_fake-a')
    rejectOld(new Error('stale failure')); await render()
    assert.equal(connection.error, '')
    assert.equal(connection.client?.credential, 'native_fake-a')
  `)
})

test('switching hosts and unmounting ignore late secret reads', () => {
  runCase(`
    let finishOld
    read = key => reads.length === 1 ? new Promise(resolve => { finishOld = resolve }) : Promise.resolve(secrets.get(key) ?? null)
    await render()
    selected = hostB.id; await render()
    finishOld('native_stale-a'); await render()
    assert.equal(connection.client?.credential, 'fake-lan-b')
    assert.equal(connection.credentialIssue, null)
    selected = hostA.id
    read = () => new Promise(resolve => { finishOld = resolve })
    await render(); unmount()
    finishOld('native_late-after-unmount'); await flush()
    assert.equal(timers.size, 0)
  `)
})

test('a failed reread cannot reuse a previous credential for the same host', () => {
  runCase(`
    await render()
    assert.equal(connection.client?.credential, 'native_fake-a')
    selected = hostB.id
    read = async () => { throw new Error('temporary storage failure') }
    await render()
    selected = hostA.id; await render()
    assert.equal(connection.client, null)
    assert.equal(connection.credential, undefined)
    assert.equal(connection.credentialIssue, 'unavailable')
  `)
})

test('a fresh standalone install opens the verified phone workspace without going through pairing', () => {
  runCase(`
    assert.equal(launches, 1)
    assert.equal(context.value.ready, true)
    selected = context.value.registry.selectedId
    assert.equal(selected, '@phone')
    assert.equal((await render()).client.instanceId, receipt.instanceId)
    assert.deepEqual(writes.splice(0), [['metadata-set', 'agentmates.phone.selected']])
    assert.equal(metadata.get('agentmates.phone.selected'), '1')
    assert.deepEqual(reads, [])
  `, 'android', "metadata.clear()")
})

test('pairing from this phone selects the computer and returning reuses the local connection', () => {
  runCase(`
    selected = undefined
    assert.equal((await render()).client.credential, 'private-launch')
    await context.value.add(hostA, 'native_paired')
    await renderProvider()
    const paired = (await render()).client
    assert.equal(paired.host.id, hostA.id)
    assert.equal(paired.credential, 'native_paired')
    assert.equal(paired.instanceId, undefined)
    assert.equal(metadata.has('agentmates.phone.selected'), false)
    assert.equal(await context.value.startPhone(), true)
    await renderProvider()
    const local = (await render()).client
    assert.equal(local.host.id, '@phone')
    assert.equal(local.instanceId, receipt.instanceId)
    assert.equal(local.credential, 'private-launch')
    assert.equal(metadata.get('agentmates.phone.selected'), '1')
    assert.deepEqual(context.value.registry.hosts.map(host => host.id), ['@phone', hostA.id])
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA], selectedId: hostA.id })
    assert.deepEqual(writes.splice(0), [
      ['metadata-set', 'agentmates.phone.selected'],
      ['secret-set', 'agentmates.host.fixture-a'],
      ['metadata-set', 'agentmates.hosts'],
      ['metadata-remove', 'agentmates.phone.selected'],
      ['metadata-set', 'agentmates.phone.selected'],
    ])
  `, 'android', 'metadata.clear(); secrets.clear()')
})

test('a saved pairing survives failed device selection, restart and retry without another credential write', () => {
  runCase(`
    selected = undefined
    const marker = 'agentmates.phone.selected'
    beforeWrite = async key => { if (key === marker) throw Error('storage unavailable') }
    await context.value.add(hostA, 'native_paired')
    await renderProvider()
    assert.equal(context.value.error, '')
    assert.match(context.value.phoneError, /已保存.*切换设备/)
    assert.deepEqual(context.value.registry.hosts.map(host => host.id), ['@phone', hostA.id])
    assert.equal((await render()).client.credential, receipt.credential)
    assert.equal(metadata.get(marker), '1')
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA], selectedId: hostA.id })
    assert.equal(metadata.get('agentmates.hosts'), expectedMetadata)
    assert.equal(await context.value.credential(hostA.id), 'native_paired')
    const navigation = []
    mock.module('expo-router', () => ({ router: { push: path => navigation.push(path) }, useFocusEffect: fn => fn() }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    const stub = (path, ...names) => mock.module('../src/ui/' + path, () => Object.fromEntries(names.map(name => [name, name])))
    stub('Logo', 'Logo')
    stub('Text', 'Text')
    stub('newtask/NewTask', 'NewTask')
    stub('home/HomeSearch', 'HomeSearch')
    stub('home/ArchivedSessions', 'ArchivedSessions')
    stub('home/ComputerCard', 'ComputerCard')
    stub('home/Welcome', 'Welcome')
    stub('home/LightRows', 'FilterPills', 'FloatingComposer', 'MoreSessions', 'OfflineRow',
      'ProjectHeader', 'ProjectSessionRow', 'RecentRow', 'SectionTitle')
    stub('chat/ChatDetails', 'GitSheet')
    mock.module('../src/ui/kit', () => ({
      useColors: () => ({}), ScreenView: 'ScreenView', Icon: 'Icon', Button: 'Button', FloatingButton: 'FloatingButton',
      InlineError: 'InlineError', EmptyState: 'EmptyState', Loading: 'Loading',
    }))
    mock.module('../src/state/DashboardContext', () => ({ useDashboard: () => ({
      fresh: true, snapshot: { hostId: '@phone', sessions: [], activity: [] },
    }) }))
    mock.module('../src/ui/home/useHostCardInfo', () => ({ useHostCardInfo: () => ({}) }))
    mock.module('../src/ui/home/useHomeGit', () => ({ useHomeGit: () => ({ groups: new Map(), refresh() {} }) }))
    mock.module('../src/ui/home/useBackgroundCounts', () => ({ useBackgroundCounts: () => ({}) }))
    const { Dashboard } = require('../src/ui/home/Dashboard')
    let locale = 'zh-CN'
    Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
    function nodes(node) {
      if (!node?.props) return []
      return [node, ...[node.props.children].flat(Infinity).flatMap(nodes)]
    }
    slots = []
    cursor = 0
    const home = nodes(Dashboard())
    assert.equal(home.find(node => node.type === 'InlineError').props.text, context.value.phoneError)
    const switcher = home.find(node => node.props.accessibilityLabel?.includes('切换设备'))
    assert.equal(switcher.props.disabled, false)
    switcher.props.onPress()
    assert.deepEqual(navigation, ['/hosts'])
    navigation.length = 0
    locale = 'en-US'
    cursor = 0
    const english = nodes(Dashboard())
    const recovery = english.find(node => node.type === 'InlineError').props.text
    assert.match(recovery, /Pairing was saved.*Switch devices/)
    const retry = english.find(node => node.props.accessibilityLabel?.includes('Switch devices'))
    assert.equal(retry.props.disabled, false)
    retry.props.onPress()
    assert.deepEqual(navigation, ['/hosts'])
    await flushEffects()
    slots.forEach(slot => slot?.cleanup?.())
    await assert.rejects(context.value.select(hostA.id), /切换.*重试/)
    await renderProvider()
    assert.equal(context.value.registry.selectedId, '@phone')
    beforeWrite = async () => {}
    unmount()
    providerSlots.forEach(slot => slot?.cleanup?.())
    providerSlots.length = connectionSlots.length = 0
    await renderProvider()
    await renderProvider()
    assert.equal((await render()).client.host.id, '@phone')
    assert.deepEqual(context.value.registry.hosts.map(host => host.id), ['@phone', hostA.id])
    await context.value.select(hostA.id)
    await renderProvider()
    assert.equal(context.value.phoneError, '')
    assert.equal(metadata.has(marker), false)
    assert.equal((await render()).client.credential, 'native_paired')
    assert.deepEqual(writes.splice(0).filter(([action]) => action.startsWith('secret')), [
      ['secret-set', 'agentmates.host.fixture-a'],
    ])
  `, 'android', 'metadata.clear(); secrets.clear()')
})

test('iOS, H5 and Android without the private workspace bridge keep native drafts in memory', () => {
  const setup = `
    const calls = []
    runtime.workspaceAvailable = true
    runtime.getWorkspaceItem = async key => { calls.push(['read', key]); return null }
    runtime.setWorkspaceItem = async key => { calls.push(['write', key]) }
  `
  const body = `
    const { taskDraftStore } = require('../src/ui/newtask/taskDraft')
    const { drafts, registry } = context.value
    selected = registry.selectedId
    assert.equal((await render()).client.host.id, selected)
    const store = taskDraftStore(drafts, selected)
    assert.equal(store.native, undefined)
    const draft = store.save({ ...store.load('/资料'), draft: '仅在内存' })
    store.setRequestId(draft.key, 'memory-only')
    const reopened = taskDraftStore(drafts, selected)
    assert.equal(reopened.load('/资料').draft, '仅在内存')
    assert.equal(reopened.requestId(draft.key), 'memory-only')
    await flush()
    assert.deepEqual(calls, [])
  `
  runCase(body, 'ios', setup)
  runCase(body, 'android', setup + 'runtime.workspaceAvailable = false')
  runCase(body, 'android', setup + 'delete runtime.setWorkspaceItem')
  runCase(body, 'android', setup + 'delete runtime.getWorkspaceItem')
  runCase(body + "assert.equal(selected, 'h5')", 'web', setup + `
    browserLocation = { origin: 'https://fixture.invalid', hostname: 'fixture.invalid' }
    const pairing = new Map([['agentmates-h5-server-url', browserLocation.origin], ['agentmates-h5-token', 'fixture']])
    globalThis.window = { localStorage: {
      getItem: key => pairing.get(key) ?? null,
      setItem: key => calls.push(['write', key]), removeItem: key => calls.push(['remove', key]),
    } }
    globalThis.fetch = () => { calls.push(['fetch']); throw Error('unexpected request') }
  `)
})

test('Android publishes a connection only after its own native draft is ready for route selection', () => {
  runCase(`
    const { drafts } = context.value
    const key = hostA.id + ':new:/资料'
    const page = drafts.workspace.bind(hostB.id)
    assert.equal((await render()).client, null)
    assert.equal(drafts.get(key), undefined)
    assert.deepEqual(deviceReads, [hostA.id])
    selected = hostB.id
    assert.deepEqual((await render()).client.host, hostB)
    first.resolve(JSON.stringify({
      version: 1, sequence: 0, preferences: {}, drafts: {}, sessionDrafts: {},
      nativeActive: key, nativeDrafts: { [key]: { composer: JSON.stringify({
        origin: key, path: '/资料', draft: '待核对', attachmentCount: 0, references: [], project: '', team: false,
      }) } },
    }))
    await flush()
    assert.equal((await render()).client.host.id, hostB.id)
    assert.equal(drafts.get(hostB.id + ':new:/资料'), undefined)
    selected = hostA.id
    assert.equal((await render()).client.host.id, hostA.id)
    assert.equal(drafts.get(key), '待核对')
    assert.deepEqual(deviceReads, [hostA.id, hostB.id])
    assert.equal(page.current(), true)
    assert.deepEqual(page.snapshot(), {})
  `, 'android', `
    const first = Promise.withResolvers()
    const deviceReads = []
    runtime.workspaceAvailable = true
    runtime.getWorkspaceItem = async key => {
      deviceReads.push(key)
      return key === hostA.id ? first.promise : null
    }
    runtime.setWorkspaceItem = async () => assert.fail('restoring a draft must be read-only')
  `)
})

test('the Android workspace uses private app storage and reports an unavailable attachment and save failure', () => {
  runCase(`
    const page = context.value.drafts.workspace.bind(hostA.id)
    await page.load()
    assert.deepEqual(page.snapshot().drafts.project, { composer: 'text' })
    page.update({ type: 'preference', key: 'agentmates-locale', value: 'en' })
    page.update({ type: 'draft', origin: 'project', composer: 'edited' })
    await flush()
    assert.equal(JSON.parse(saved.get('@ui')).preferences['agentmates-locale'], 'en')
    assert.deepEqual(alerts.map(alert => alert[0]), ['部分草稿附件已丢失', '无法保存工作区'])
    assert.equal(JSON.parse(saved.get(hostA.id)).drafts.project.composer, 'text')
  `, 'android', `
    const saved = new Map([[hostA.id, JSON.stringify({
      version: 1, sequence: 1, drafts: { project: { composer: 'text', file: 1 } },
      sessionDrafts: {}, preferences: {},
    })]])
    runtime.workspaceAvailable = true
    runtime.getWorkspaceItem = async key => saved.get(key) ?? null
    runtime.setWorkspaceItem = async (key, value) => {
      if (key === hostA.id) throw new Error('out of space')
      saved.set(key, value)
    }
  `)
})

test('removing a device retires native editors and pending turns before workspace deletion settles', () => {
  runCase(`
    const { parkComposer, parkedComposer } = require('../src/ui/chat/queue')
    const { taskDraftStore } = require('../src/ui/newtask/taskDraft')
    const { sessionHistory } = require('../src/core/historyCache')
    const { putPendingTask, peekPendingTask } = require('../src/core/pendingTask')
    module.pushRegistrations.removeHost = (_id, _client, removeLocal) => removeLocal()
    module.pushTokens.forget = async () => {}
    const { drafts, remove } = context.value
    const key = hostA.id + ':session'
    const editor = taskDraftStore(drafts, hostA.id)
    const other = taskDraftStore(drafts, hostB.id)
    const first = editor.load('/project')
    const second = other.load('/project')
    editor.setRequestId(first.key, 'create-a')
    other.setRequestId(second.key, 'create-b')
    const history = sessionHistory.store(hostA.id, 'session')
    history.write({ messages: [] })
    drafts.set(key, 'old text')
    parkComposer(key, { attachments: [], team: true })
    putPendingTask(hostA.id, 'session', { content: 'waiting', attachments: [] })
    const page = drafts.workspace.bind(hostA.id)
    const removal = remove(hostA.id)
    await deleting.promise
    assert.equal(page.current(), false)
    assert.equal(page.signal.aborted, true)
    if (!editor.owner.aborted) drafts.set(key, 'late cleanup')
    assert.equal(drafts.get(key), undefined)
    assert.equal(editor.current(first), false)
    assert.equal(editor.requestId(first.key), undefined)
    assert.equal(parkedComposer(key), undefined)
    assert.equal(peekPendingTask(hostA.id, 'session'), undefined)
    assert.equal(history.read(), undefined)
    assert.equal(other.current(second), true)
    assert.equal(other.requestId(second.key), 'create-b')
    finish.reject(Error('storage unavailable'))
    await removal
    assert.deepEqual(alerts.map(alert => alert[0]), ['电脑已移除'])
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostB], selectedId: hostB.id })
    assert.deepEqual(writes.splice(0).map(([action]) => action), ['secret-remove', 'secret-remove', 'metadata-set'])
  `, 'android', `
    const deleting = Promise.withResolvers()
    const finish = Promise.withResolvers()
    runtime.workspaceAvailable = true
    runtime.getWorkspaceItem = async () => null
    runtime.setWorkspaceItem = (key, value) => {
      assert.equal(key, hostA.id)
      assert.equal(value, null)
      deleting.resolve()
      return finish.promise
    }
  `)
})

test('a lost reply after clearing the phone marker reconciles the actual selection', () => {
  runCase(`
    beforeWrite = async (key, value) => {
      if (key !== 'agentmates.phone.selected' || value !== undefined) return
      metadata.delete(key)
      throw Error('lost reply')
    }
    await context.value.add(hostA, 'native_paired')
    await renderProvider()
    selected = undefined
    assert.equal((await render()).client.credential, 'native_paired')
    assert.equal(context.value.phoneError, '')
    assert.equal(metadata.has('agentmates.phone.selected'), false)
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA], selectedId: hostA.id })
    assert.deepEqual(writes.splice(0).filter(([action]) => action.startsWith('secret')), [
      ['secret-set', 'agentmates.host.fixture-a'],
    ])
  `, 'android', 'metadata.clear(); secrets.clear()')
})

test('a failed pairing write still rejects and leaves the verified phone selected', () => {
  runCase(`
    beforeWrite = async key => { if (key === 'agentmates.hosts') throw Error('cannot save') }
    await assert.rejects(context.value.add(hostA, 'native_paired'), /cannot save/)
    await renderProvider()
    assert.deepEqual(context.value.registry.hosts.map(host => host.id), ['@phone'])
    assert.equal(context.value.registry.selectedId, '@phone')
    assert.equal(context.value.phoneError, '')
    assert.equal(metadata.get('agentmates.phone.selected'), '1')
    assert.equal(secrets.size, 0)
    assert.deepEqual(writes.splice(0), [
      ['metadata-set', 'agentmates.phone.selected'],
      ['secret-set', 'agentmates.host.fixture-a'],
      ['metadata-set', 'agentmates.hosts'],
      ['secret-remove', 'agentmates.host.fixture-a'],
    ])
  `, 'android', 'metadata.clear(); secrets.clear()')
})

test('the registry serializes a blocked pairing before the newer computer selection', () => {
  runCase(`
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const selections = []
    beforeWrite = async (key, value) => {
      if (key !== 'agentmates.hosts') return
      selections.push(JSON.parse(value).selectedId)
      if (selections.length === 1) {
        started.resolve()
        await gate.promise
      }
    }
    const pairing = context.value.add(hostB, 'paired-b')
    await started.promise
    const newer = context.value.select(hostA.id)
    await flush()
    assert.deepEqual(selections, [hostB.id])
    gate.resolve()
    await Promise.all([pairing, newer])
    await renderProvider()
    assert.deepEqual(selections, [hostB.id, hostA.id])
    assert.deepEqual(context.value.registry.hosts.map(host => host.id), [hostA.id, hostB.id])
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.equal(await context.value.credential(hostB.id), 'paired-b')
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA, hostB], selectedId: hostA.id })
    assert.deepEqual(writes.splice(0), [
      ['metadata-set', 'agentmates.phone.selected'],
      ['secret-set', 'agentmates.host.fixture-b'],
      ['metadata-set', 'agentmates.hosts'],
      ['metadata-set', 'agentmates.hosts'],
      ['metadata-remove', 'agentmates.phone.selected'],
    ])
  `, 'android', `
    metadata.set('agentmates.hosts', JSON.stringify({ version: 1, hosts: [hostA], selectedId: hostA.id }))
    metadata.set('agentmates.phone.selected', '1')
    secrets.delete('agentmates.host.fixture-b')
  `)
})

test.each(['agentmates.hosts', 'agentmates.phone.selected'])('late computer switch at %s cannot replace a newer phone choice', key => {
  runCase(`
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const marker = 'agentmates.phone.selected'
    beforeWrite = async (key, value) => {
      if (key === ${JSON.stringify(key)} && (key !== marker || value === undefined)) {
        started.resolve()
        await gate.promise
      }
    }
    const previous = context.value.select(hostB.id)
    await started.promise
    const latest = context.value.startPhone()
    await flush()
    gate.resolve()
    await previous
    assert.equal(await latest, true)
    await renderProvider()
    selected = undefined
    assert.equal((await render()).client.credential, receipt.credential)
    assert.equal(metadata.get(marker), '1')
    assert.equal(context.value.phoneError, '')
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA, hostB], selectedId: hostB.id })
    assert.ok(writes.splice(0).every(([action]) => action.startsWith('metadata')))
  `, 'android')
})

test('a delayed phone selection write cannot override a newer computer after restart', () => {
  runCase(`
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const marker = 'agentmates.phone.selected'
    beforeWrite = async (key, value) => {
      if (key !== marker || value !== '1') return
      started.resolve()
      await gate.promise
    }
    const previous = context.value.startPhone()
    await started.promise
    const latest = context.value.select(hostB.id)
    await flush()
    gate.resolve()
    assert.equal(await previous, false)
    await latest
    await renderProvider()
    selected = undefined
    assert.equal((await render()).client.credential, 'fake-lan-b')
    assert.equal(metadata.has(marker), false)
    expectedMetadata = JSON.stringify({ version: 1, hosts: [hostA, hostB], selectedId: hostB.id })
    assert.deepEqual(writes.splice(0), [
      ['metadata-set', marker],
      ['metadata-set', 'agentmates.hosts'],
      ['metadata-remove', marker],
    ])
  `, 'android')
})

test('standalone startup keeps a failed local selection distinct from a saved remote computer', () => {
  runCase(`
    assert.equal(context.value.ready, true)
    assert.equal(launches, 1)
    assert.equal(context.value.registry.selectedId, '@phone')
    assert.match(context.value.phoneError, /启动失败/)
    selected = undefined
    assert.equal((await render()).client, null)
    assert.deepEqual(reads, [])
    assert.equal(await context.value.startPhone(), false)
  `, 'android', `
    metadata.set('agentmates.phone.selected', '1')
    runtime.start = async () => { launches++; throw Error('boot failed') }
  `)
})

test('a bundled app reopens a saved computer and a failed switch leaves it selected', () => {
  runCase(`
    assert.equal(launches, 0)
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.equal(await context.value.startPhone(), false)
    await renderProvider()
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.match(context.value.phoneError, /启动失败/)
    assert.equal((await render()).client.credential, 'native_fake-a')
  `, 'android', "runtime.start = async () => { launches++; throw Error('boot failed') }")
})

test('an ordinary Android install still starts on pairing', () => {
  runCase(`
    assert.equal(launches, 0)
    assert.equal(context.value.registry.selectedId, null)
    assert.equal(context.value.startPhone, undefined)
  `, 'android', "metadata.clear(); runtime.available = false")
})

test('Android selects a verified phone without persisting a port or bearer and switches back to a paired computer', () => {
  runCase(`
    await Promise.all([context.value.startPhone(), context.value.startPhone()])
    await renderProvider()
    assert.equal(launches, 1)
    selected = context.value.registry.selectedId
    assert.equal(selected, '@phone')
    assert.equal((await render()).client.credential, 'private-launch')
    assert.equal(connection.client.instanceId, 'local-id')
    assert.deepEqual(writes.splice(0), [['metadata-set', 'agentmates.phone.selected']])
    assert.equal(metadata.get('agentmates.phone.selected'), '1')
    assert.equal(metadata.get('agentmates.hosts'), originalMetadata)
    await context.value.select(hostA.id)
    await renderProvider()
    assert.equal(context.value.registry.selectedId, hostA.id)
    assert.equal(metadata.has('agentmates.phone.selected'), false)
    selected = hostA.id
    assert.equal((await render()).client.credential, 'native_fake-a')
    assert.deepEqual(writes.splice(0), [['metadata-set', 'agentmates.hosts'], ['metadata-remove', 'agentmates.phone.selected']])
  `, 'android')
})
