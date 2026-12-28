import { expect, test } from 'bun:test'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from './fileStateCache.js'

const file = { content: 'a', timestamp: 1, offset: undefined, limit: undefined }

test('the default read cache evicts the least recently used file at the shared entry limit', () => {
  const cache = createFileStateCacheWithSizeLimit()
  for (let index = 0; index < READ_FILE_STATE_CACHE_SIZE; index++) {
    cache.set(String(index), file)
  }
  cache.get('0')
  cache.set('next', file)
  expect(cache.size).toBe(READ_FILE_STATE_CACHE_SIZE)
  expect(cache.has('0')).toBe(true)
  expect(cache.has('1')).toBe(false)
  expect(cache.has('next')).toBe(true)
})

test('explicit entry and byte limits both apply to normalized file paths', () => {
  const cache = createFileStateCacheWithSizeLimit(2, 4)
  cache.set('folder/../first', file)
  cache.set('second', file)
  cache.set('third', file)
  expect(cache.has('first')).toBe(false)
  cache.set('folder/../third', { ...file, content: '中文' })
  expect(cache.has('third')).toBe(false)
  expect(cache.has('second')).toBe(true)
})
