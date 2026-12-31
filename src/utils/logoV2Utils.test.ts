import { expect, test } from 'bun:test'
import { truncatePath } from './logoV2Utils.js'

test('Logo paths keep the longest fitting suffix in directory order and count wide characters', () => {
  const path = '~/workspace/工具/lib/src'
  expect(truncatePath(path, 8)).toBe('~/…/src')
  expect(truncatePath(path, 15)).toBe('~/…/lib/src')
  expect(truncatePath(path, 16)).toBe('~/…/工具/lib/src')
  expect(truncatePath(path, 32)).toBe(path)
})
