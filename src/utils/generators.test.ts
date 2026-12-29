import { expect, test } from 'bun:test'
import { all, fromArray, toArray } from './generators.js'

test('all starts the next queued generator on completion and keeps falsy yields', async () => {
  const started: string[] = []
  async function* first() {
    started.push('first')
    yield 0
    yield undefined
    yield 1
  }
  async function* second() {
    started.push('second')
    yield 2
  }

  const merged = all([first(), second()], 1)
  expect(await merged.next()).toEqual({ done: false, value: 0 })
  expect(started).toEqual(['first'])
  expect(await toArray(merged)).toEqual([1, 2])
  expect(started).toEqual(['first', 'second'])
})

test('all yields ready results while another generator is waiting', async () => {
  const ready = Promise.withResolvers<string>()
  async function* pending() {
    yield await ready.promise
  }
  const merged = all([pending(), fromArray(['ready'])])
  try {
    expect(await merged.next()).toEqual({ done: false, value: 'ready' })
  } finally {
    ready.resolve('later')
  }
  expect(await toArray(merged)).toEqual(['later'])
})
