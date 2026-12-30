import { expect, test } from 'bun:test'
import { NETWORK_SETTLE_MS, watchNetwork, type NetworkSnapshot } from './networkWatcher'

function fixture(current?: () => Promise<NetworkSnapshot>) {
  let emit!: (state: NetworkSnapshot) => void
  let removals = 0
  const jobs = new Map<number, () => void>()
  let id = 0
  const timers = {
    set: (callback: () => void, delay: number) => {
      expect(delay).toBe(NETWORK_SETTLE_MS)
      jobs.set(++id, callback)
      return id
    },
    clear: (handle: unknown) => {
      jobs.delete(handle as number)
    },
  }
  let changes = 0
  let immediate = 0
  const stop = watchNetwork(
    (listener) => {
      emit = listener
      return { remove: () => { removals++ } }
    },
    () => changes++,
    timers,
    current,
    () => immediate++
  )
  return {
    emit: (state: NetworkSnapshot) => emit(state),
    settle: () => {
      for (const [key, run] of [...jobs]) {
        jobs.delete(key)
        run()
      }
    },
    changes: () => changes,
    immediate: () => immediate,
    pending: () => jobs.size,
    stop,
    removals: () => removals,
  }
}

test('switching from Wi-Fi to cellular asks the session to check its connection once things settle', () => {
  const f = fixture()
  f.emit({ type: 'WIFI', isConnected: true })
  expect(f.pending()).toBe(0)
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(1)
  expect(f.changes()).toBe(0)
  f.settle()
  expect(f.changes()).toBe(1)
})

test('a second loss cancels the pending recovery probe', () => {
  const device = fixture()
  device.emit({ type: 'WIFI', isConnected: true })
  device.emit({ type: 'CELLULAR', isConnected: true })
  device.emit({ type: 'NONE', isConnected: false })
  device.settle()
  expect(device.changes()).toBe(0)
})

test('a type-only offline report cancels a pending probe until connectivity returns', () => {
  const f = fixture()
  f.emit({ type: 'WIFI', isConnected: true })
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.emit({ type: 'NONE' })
  expect(f.immediate()).toBe(2)
  expect(f.pending()).toBe(0)
  f.emit({ type: 'NONE', isConnected: false })
  expect(f.immediate()).toBe(2)
  f.emit({ type: 'WIFI', isConnected: true })
  f.settle()
  expect(f.changes()).toBe(1)
  f.stop()
})

test('losing the network waits; getting it back checks at once', () => {
  const f = fixture()
  f.emit({ type: 'WIFI', isConnected: true })
  f.emit({ type: 'NONE', isConnected: false })
  expect(f.immediate()).toBe(1)
  expect(f.pending()).toBe(0)
  f.emit({ type: 'WIFI', isConnected: true })
  expect(f.immediate()).toBe(2)
  f.settle()
  expect(f.changes()).toBe(1)
})

const settleReads = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

test('the first real change is noticed even though this listener never gets an initial report', async () => {
  // Another part of the app subscribed first: the native observer is already running and
  // does not repeat the current state, so the only event this listener sees is the change.
  const f = fixture(async () => ({ type: 'WIFI', isConnected: true }))
  await settleReads()
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.settle()
  expect(f.changes()).toBe(1)
})

test('a failed read before the first report still invalidates first send and probes once', async () => {
  const f = fixture(async () => { throw Error('unavailable') })
  await f.stop.baselineReady
  expect(f.immediate()).toBe(0)
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(1)
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.changes()).toBe(0)
  f.settle()
  expect(f.changes()).toBe(1)
  f.stop()
  f.emit({ type: 'WIFI', isConnected: true })
  expect(f.immediate()).toBe(1)
  expect(f.pending()).toBe(0)
})

test('a failed read treats an early online report like a late one', async () => {
  const f = fixture(async () => { throw Error('unavailable') })
  f.emit({ type: 'WIFI', isConnected: true })
  await f.stop.baselineReady
  expect(f.immediate()).toBe(1)
  f.settle()
  expect(f.changes()).toBe(1)
  f.stop()
})

test('after a failed baseline the first offline report invalidates the send but only recovery probes', async () => {
  const f = fixture(async () => { throw Error('unavailable') })
  await f.stop.baselineReady
  f.emit({ type: 'NONE', isConnected: false })
  expect(f.immediate()).toBe(1)
  expect(f.pending()).toBe(0)
  f.emit({ type: 'WIFI', isConnected: true })
  expect(f.immediate()).toBe(2)
  f.settle()
  expect(f.changes()).toBe(1)
  f.stop()
})

test.each(['late', 'failed'])('an early transition is not repeated by a %s baseline', async kind => {
  const baseline = Promise.withResolvers<NetworkSnapshot>()
  const f = fixture(() => baseline.promise)
  f.emit({ type: 'WIFI', isConnected: true })
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(1)
  f.settle()
  if (kind === 'failed') baseline.reject(Error('unavailable'))
  else baseline.resolve({ type: 'WIFI', isConnected: true })
  await f.stop.baselineReady
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(1)
  expect(f.pending()).toBe(0)
  expect(f.changes()).toBe(1)
  f.stop()
})

test('a failed baseline after stopping cannot trigger a probe or remove the subscription twice', async () => {
  const baseline = Promise.withResolvers<NetworkSnapshot>()
  const f = fixture(() => baseline.promise)
  f.emit({ type: 'WIFI', isConnected: true })
  f.stop()
  baseline.reject(Error('unavailable'))
  await f.stop.baselineReady
  f.stop()
  expect(f.removals()).toBe(1)
  expect(f.immediate()).toBe(0)
  expect(f.pending()).toBe(0)
})

test('an interrupted baseline cannot seed a later subscription after its rejection', async () => {
  const first = Promise.withResolvers<NetworkSnapshot>()
  let initial = true
  const f = fixture(async () => {
    if (initial) return first.promise
    return { type: 'WIFI', isConnected: true }
  })
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.stop()
  first.reject(Error('unavailable'))
  await f.stop.baselineReady
  initial = false
  const stop = f.stop.resume()
  await stop.baselineReady
  expect(f.immediate()).toBe(0)
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(1)
  stop()
  expect(f.pending()).toBe(0)
})

test('an initial report that only repeats the current state is not a change', async () => {
  let read!: (state: NetworkSnapshot) => void
  const f = fixture(() => new Promise((resolve) => { read = resolve }))
  f.emit({ type: 'WIFI', isConnected: true })
  read({ type: 'WIFI', isConnected: true })
  await settleReads()
  expect(f.immediate()).toBe(0)
  f.settle()
  expect(f.changes()).toBe(0)
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.settle()
  expect(f.changes()).toBe(1)
})

test('a change reported before the current state could be read still counts', async () => {
  let read!: (state: NetworkSnapshot) => void
  const f = fixture(() => new Promise((resolve) => { read = resolve }))
  f.emit({ type: 'CELLULAR', isConnected: true })
  read({ type: 'WIFI', isConnected: true })
  await settleReads()
  expect(f.immediate()).toBe(1)
  expect(f.changes()).toBe(0)
  f.settle()
  expect(f.changes()).toBe(1)
})

test('a burst of reports collapses into one check, and stopping cancels it', () => {
  const f = fixture()
  f.emit({ type: 'WIFI', isConnected: true })
  f.emit({ type: 'CELLULAR', isConnected: true })
  f.emit({ type: 'WIFI', isConnected: true })
  expect(f.pending()).toBe(1)
  f.stop()
  f.emit({ type: 'CELLULAR', isConnected: true })
  expect(f.immediate()).toBe(2)
  expect(f.pending()).toBe(0)
  expect(f.removals()).toBe(1)
  expect(f.changes()).toBe(0)
})
