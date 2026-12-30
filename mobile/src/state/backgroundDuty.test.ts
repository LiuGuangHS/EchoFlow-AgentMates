import { expect, test } from 'bun:test'
import { BackgroundDuty, type DutyHost } from './backgroundDuty'

const host = (id: string): DutyHost => ({
  hostId: id,
  hostName: `Mac ${id}`,
  origin: 'http://192.168.1.8:3456',
  headers: { Authorization: 'Bearer fixture' },
  token: 'p'.repeat(43),
})

function fixture(failures = 0) {
  const calls: string[] = []
  let remaining = failures
  const fail = () => {
    if (remaining-- > 0) throw new Error('service unavailable')
  }
  const duty = new BackgroundDuty({
    setHost: (json) => { fail(); calls.push(`set:${JSON.parse(json).hostId}`) },
    removeHost: (id) => { fail(); calls.push(`remove:${id}`) },
    retireAddress: (id) => { fail(); calls.push(`retire:${id}`) },
    retainHosts: (json) => { fail(); calls.push(`retain:${JSON.parse(json).join(',')}`) },
    setAppActive: (active) => calls.push(`active:${active}`),
  })
  return { duty, calls }
}

test('each registration result touches only its own computer', () => {
  // At launch, home answers first while the office computer is still offline:
  // the office stays in the service's own list instead of being overwritten.
  const f = fixture()
  f.duty.set('home', host('home'))
  f.duty.set('office', undefined)
  expect(f.calls).toEqual(['set:home', 'remove:office'])
})

test('an unchanged re-registration is sent again so the service can restore a dropped computer', () => {
  const f = fixture()
  f.duty.set('home', host('home'))
  f.duty.set('home', host('home'))
  expect(f.calls).toEqual(['set:home', 'set:home'])
})

test('the host list is pruned to the computers the phone still has', () => {
  const f = fixture()
  f.duty.retain(['home', 'office'])
  expect(f.calls).toEqual(['retain:home,office'])
})

test('failed duty pruning retries only the latest registry before resuming workers', () => {
  const f = fixture(2)
  f.duty.retain(['home'])
  f.duty.retain(['office'])
  f.duty.setAppActive(true)
  f.duty.setAppActive(true)
  expect(f.calls).toEqual(['retain:office', 'active:true', 'active:true'])
})

test('a failed stop retries before the next foreground restart and skips a replaced pairing', () => {
  const f = fixture(1)
  const removed = new AbortController()
  const current = new AbortController()
  f.duty.setAppActive(false)
  f.duty.retireAddress('office', 'https://old.invalid', 'office-proof', 'native_fixture', removed.signal)
  f.duty.retireAddress('home', 'https://old.invalid', 'home-proof', 'native_fixture', current.signal)
  removed.abort()
  expect(f.calls).toEqual(['active:false'])
  f.duty.setAppActive(true)
  expect(f.calls).toEqual(['active:false', 'active:true'])
  f.duty.setAppActive(false)
  f.duty.setAppActive(true)
  f.duty.setAppActive(true)
  expect(f.calls.slice(2)).toEqual(['active:false', 'retire:home', 'active:true', 'active:true'])
})

test('a failing or missing native module never throws into registration', () => {
  const f = fixture(3)
  expect(() => {
    f.duty.set('home', host('home'))
    f.duty.set('home', undefined)
    f.duty.retain([])
  }).not.toThrow()
  const absent = new BackgroundDuty(null)
  expect(() => {
    absent.set('home', host('home'))
    absent.retain(['home'])
    absent.setAppActive(true)
  }).not.toThrow()
})
