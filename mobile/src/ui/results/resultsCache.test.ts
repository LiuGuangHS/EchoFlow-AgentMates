import { expect, test } from 'bun:test'
import {
  BoundedCache, checkpointDiffs, checkpointLists, forgetSessionResults, sessionKey, turnPrompts, workspaceStatuses,
} from './resultsCache'

test('bounded cache evicts the least recently written entry', () => {
  const cache = new BoundedCache<number>(2)
  cache.set('a', 1)
  cache.set('b', 2)
  cache.set('a', 3)
  cache.set('c', 4)
  expect(cache.has('b')).toBe(false)
  expect(cache.get('a')).toBe(3)
  expect(cache.get('c')).toBe(4)
  expect(cache.size).toBe(2)
})

test('session keys keep hosts apart', () => {
  expect(sessionKey('host-a', 's1')).not.toBe(sessionKey('host-b', 's1'))
  expect(sessionKey('ab', 'c')).not.toBe(sessionKey('a', 'bc'))
})

test('only the latest live reader can fill a cache slot and a direct write takes precedence', () => {
  const cache = new BoundedCache<number>(2)
  const scope = sessionKey('desk', 's')
  const previous = new AbortController()
  const first = cache.beginRead(scope, previous.signal)
  const next = new AbortController()
  const second = cache.beginRead(scope, next.signal)
  expect(first()).toBe(false)
  previous.abort()
  expect(cache.beginRead(scope, previous.signal)()).toBe(false)
  expect(second()).toBe(true)
  cache.set(scope, 7)
  expect(second()).toBe(false)
  expect(cache.get(scope)).toBe(7)
  const turn = cache.beginRead(scope + '\u0000turn', next.signal)
  const other = cache.beginRead(sessionKey('desk', 's2'), next.signal)
  cache.forgetSession(scope)
  expect(turn()).toBe(false)
  expect(other()).toBe(true)
  next.abort()
  expect(other()).toBe(false)
})

test('forgetting results clears all turn and file entries for exactly one host and session', () => {
  const target = sessionKey('desk', 's')
  const scopes = [target, sessionKey('desk', 's2'), sessionKey('other', 's')]
  const paths = ['\u0000a\u0000src/one', '\u0000b\u0000src/two']
  for (const scope of scopes) {
    checkpointLists.set(scope, [])
    workspaceStatuses.set(scope, { state: 'ok', changedFiles: [] })
    turnPrompts.set(scope + '\u0000turn', 'question')
    for (const path of paths) checkpointDiffs.set(scope + path, { state: 'ok', path })
  }
  forgetSessionResults('desk', 's')
  for (const scope of scopes) {
    expect(checkpointLists.has(scope)).toBe(scope !== target)
    expect(workspaceStatuses.has(scope)).toBe(scope !== target)
    expect(turnPrompts.has(scope + '\u0000turn')).toBe(scope !== target)
    for (const path of paths) expect(checkpointDiffs.has(scope + path)).toBe(scope !== target)
  }
  forgetSessionResults('desk', 's2')
  forgetSessionResults('other', 's')
})
