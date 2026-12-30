import { expect, test } from 'bun:test'
import { ApiClient } from './client'
import { sessionHistory } from './historyCache'
import { sessionKey, turnPrompts } from '../ui/results/resultsCache'
import { beginSessionMutation, bindSessionMutations, markSessionStale, takeSessionStale, watchSessionMutations } from './sessionStale'

const host = { id: 'desk', name: 'Desk', url: 'http://192.168.0.21:3456', auth: 'lan' as const }
const id = 'fa9913e9-a350-42ad-845f-575251c19631'

test('each mounted native route receives its own invalidation before a write and one final outcome', () => {
  const client = new ApiClient(host, 'fixture')
  const other = new ApiClient(host, 'fixture')
  const view = bindSessionMutations(client)
  view.welcome(() => {})
  view.ready()
  const events: string[] = []
  const watch = (owner: ApiClient, name: string, session = id) =>
    watchSessionMutations(owner, session, state => { events.push(name + '/' + state) })
  const closed = watch(other, 'closed')
  const stops = [
    closed, watch(other, 'covered'), watch(client, 'writer'),
    watch(new ApiClient(host, 'replacement'), 'rotated'),
    watch(new ApiClient({ ...host, id: 'another' }, 'fixture'), 'different host'),
    watch(other, 'different session', 'another'),
  ]
  try {
    const rewind = beginSessionMutation(client, id)
    expect(events.splice(0)).toEqual(['closed/pending', 'covered/pending', 'writer/pending'])
    closed()
    const remove = beginSessionMutation(other, id)
    expect(events.splice(0)).toEqual(['covered/pending', 'writer/pending'])
    remove('deleted')
    remove()
    expect(events).toEqual([])
    stops.push(watch(other, 'new visit'))
    rewind()
    expect(events.splice(0)).toEqual(['covered/deleted', 'writer/deleted'])
    expect(takeSessionStale(host.id, id, other)).toBe(true)
    for (const stop of stops) stop()
    beginSessionMutation(client, id)()
    expect(events).toEqual([])
    expect(takeSessionStale(host.id, id, client)).toBe(true)
  } finally {
    for (const stop of stops) stop()
    view.dispose()
  }
})

test('overlapping native mutations on different connections settle only their original readers', () => {
  const local = { ...host, id: 'separate' }
  const first = new ApiClient(local, 'first')
  const second = new ApiClient(local, 'second')
  const events: string[] = []
  const stopFirst = watchSessionMutations(first, id, state => events.push('first/' + state))
  const stopSecond = watchSessionMutations(second, id, state => events.push('second/' + state))
  try {
    const remove = beginSessionMutation(first, id)
    const rewind = beginSessionMutation(second, id)
    remove('deleted')
    expect(events).toEqual(['first/pending', 'second/pending', 'first/deleted'])
    expect(takeSessionStale(local.id, id, second)).toBe(false)
    rewind()
    expect(events.at(-1)).toBe('second/changed')
    expect(takeSessionStale(local.id, id, first)).toBe(false)
    expect(takeSessionStale(local.id, id, second)).toBe(true)
  } finally {
    stopFirst()
    stopSecond()
  }
})

test('a native mutation pauses the matching document immediately and settles exactly once', () => {
  const writer = new ApiClient(host, 'fixture')
  const reader = new ApiClient(host, 'fixture')
  const events: string[][] = []
  const view = bindSessionMutations(reader)
  view.welcome((session, state) => { events.push([session, state]) })
  view.ready()
  const finish = beginSessionMutation(writer, id)
  expect(events).toEqual([[id, 'pending']])
  finish()
  finish('deleted')
  expect(events).toEqual([[id, 'pending'], [id, 'changed']])
  expect(takeSessionStale(host.id, id, new ApiClient(host, 'rotated'))).toBe(false)
  expect(takeSessionStale(host.id, id, reader)).toBe(true)
  expect(takeSessionStale(host.id, id, reader)).toBe(false)
  view.dispose()
})

test('a rewound session is reloaded exactly once and only on its own host', () => {
  markSessionStale('host-a', 's1')
  expect(takeSessionStale('host-b', 's1')).toBe(false)
  expect(takeSessionStale('host-a', 's2')).toBe(false)
  expect(takeSessionStale('host-a', 's1')).toBe(true)
  expect(takeSessionStale('host-a', 's1')).toBe(false)
})

test('a replacement binding retires a late delete before it can clear new history or results', () => {
  const old = new ApiClient(host, 'old')
  const remove = beginSessionMutation(old, id)
  const next = new ApiClient(host, 'new')
  const view = bindSessionMutations(next)
  const history = sessionHistory.store(host.id, id)
  const key = sessionKey(host.id, id) + '\u0000turn'
  history.write({ messages: [] })
  turnPrompts.set(key, 'replacement')
  remove('deleted')
  expect(history.read()).toEqual({ messages: [] })
  expect(turnPrompts.get(key)).toBe('replacement')
  expect(takeSessionStale(host.id, id, next)).toBe(false)
  const states: string[] = []
  view.welcome((_, state) => { states.push(state) })
  view.ready()
  expect(states).toEqual([])
  beginSessionMutation(next, id)('deleted')
  history.write({ messages: [] })
  expect(history.read()).toBeUndefined()
  expect(turnPrompts.has(key)).toBe(false)
  expect(states).toEqual(['pending', 'deleted'])
  expect(takeSessionStale(host.id, id, next)).toBe(true)
  view.dispose()
})

test('a retired binding cannot unregister a replacement or consume a change on another phone instance', () => {
  const local = { ...host, id: '@phone', url: 'http://127.0.0.1:51877' }
  const fixture = (localInstanceId: string) => new ApiClient(local, 'fixture', { localInstanceId })
  const old = bindSessionMutations(fixture('old'))
  const remove = beginSessionMutation(fixture('old'), id)
  const next = bindSessionMutations(fixture('new'))
  const states: string[] = []
  next.welcome((_, state) => { states.push(state) })
  old.welcome(() => { throw Error('retired') })
  old.ready()
  old.dispose()
  next.ready()
  const finish = beginSessionMutation(fixture('new'), id)
  remove('deleted')
  finish('changed')
  expect(states).toEqual(['pending', 'changed'])
  expect(takeSessionStale(local.id, id, fixture('old'))).toBe(false)
  expect(takeSessionStale(local.id, id, fixture('new'))).toBe(true)
  next.dispose()
})

test('overlapping writes stay pending until all settle and a confirmed deletion wins', () => {
  const client = new ApiClient(host, 'fixture')
  const view = bindSessionMutations(client)
  const states: string[] = []
  view.welcome((_, state) => { states.push(state) })
  view.ready()
  markSessionStale(host.id, id)
  const rewind = beginSessionMutation(client, id)
  const remove = beginSessionMutation(new ApiClient(host, 'fixture'), id)
  remove('deleted')
  remove('changed')
  expect(takeSessionStale(host.id, id, client)).toBe(false)
  expect(states).toEqual(['pending', 'pending'])
  rewind()
  expect(states).toEqual(['pending', 'pending', 'deleted'])
  expect(takeSessionStale(host.id, id)).toBe(true)
  view.dispose()
})

test('an earlier post receipt cannot drop a newer change awaiting another welcome', async () => {
  const client = new ApiClient(host, 'fixture')
  const previous = bindSessionMutations(client)
  let acknowledge!: () => void
  const posted = new Promise<void>(resolve => { acknowledge = resolve })
  previous.welcome((_, state) => state === 'changed' ? posted : undefined)
  previous.ready()
  beginSessionMutation(client, id)()
  const remove = beginSessionMutation(client, id)
  acknowledge()
  await posted
  previous.dispose()
  const next = bindSessionMutations(client)
  const states: string[] = []
  next.welcome((_, state) => { states.push(state) })
  next.ready()
  remove('deleted')
  expect(states).toEqual(['pending', 'deleted'])
  expect(takeSessionStale(host.id, id, client)).toBe(true)
  next.dispose()
})

test.each(['throw', 'reject'])('a notifier that can %s neither blocks a mutation nor loses its outcome', async failure => {
  const client = new ApiClient({ ...host, id: failure }, 'fixture')
  const view = bindSessionMutations(client)
  const attempts: string[] = []
  view.welcome((_, state) => {
    attempts.push(state)
    if (failure === 'throw') throw new Error('document closed')
    return Promise.reject(new Error('port closed'))
  })
  view.ready()
  const finish = beginSessionMutation(client, id)
  const outcome = failure === 'throw' ? 'changed' : 'deleted'
  finish(outcome)
  finish()
  await Bun.sleep(0)
  expect(attempts).toEqual(['pending', outcome])
  expect(takeSessionStale(client.host.id, id, client)).toBe(true)
  view.dispose()
  const next = bindSessionMutations(client)
  const delivered: string[] = []
  next.welcome((_, state) => { delivered.push(state) })
  next.ready()
  expect(delivered).toEqual([outcome])
  next.dispose()
})

test('browser and non-transcript mutations stay native even if the document opens mid-write', () => {
  for (const [client, session] of [
    [new ApiClient({ ...host, page: true }, ''), id],
    [new ApiClient(host, 'fixture'), 'legacy-channel'],
  ] as const) {
    const finish = beginSessionMutation(client, session)
    const view = bindSessionMutations(client)
    const states: string[] = []
    view.welcome((_, state) => { states.push(state) })
    view.ready()
    finish()
    expect(states).toEqual([])
    expect(takeSessionStale(host.id, session, client)).toBe(true)
    view.dispose()
  }
})
