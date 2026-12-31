import { describe, expect, mock, test } from 'bun:test'
import { createChannelPermissionCallbacks, shortRequestId } from './channelPermissions.js'

describe('channel permission responses', () => {
  test('case-insensitive collisions never direct a denial to the last subscriber', () => {
    const callbacks = createChannelPermissionCallbacks()
    const id = shortRequestId('shared')
    const first = mock()
    const second = mock()
    const unsubscribe = callbacks.onResponse(id, first)
    const removeSecond = callbacks.onResponse(id.toUpperCase(), second)
    expect(callbacks.resolve(id, 'allow', 'fixture')).toBe(false)
    expect(callbacks.resolve(id, 'deny', 'fixture')).toBe(false)
    unsubscribe()
    expect(callbacks.resolve(id, 'deny', 'fixture')).toBe(false)
    removeSecond()
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
  })

  test('a retired short code cannot route a late denial to a replacement', () => {
    const callbacks = createChannelPermissionCallbacks()
    const id = shortRequestId('reused')
    const first = mock()
    const replacement = mock()
    const cancel = callbacks.onResponse(id, first)
    cancel()
    callbacks.onResponse(id, replacement)
    expect(callbacks.resolve(id, 'deny', 'fixture')).toBe(false)
    cancel()
    expect(first).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
  })

  test('fails closed for allow responses from a channel server', () => {
    const callbacks = createChannelPermissionCallbacks()
    const responses: Array<{ behavior: 'allow' | 'deny'; fromServer: string }> =
      []

    callbacks.onResponse('abcde', response => responses.push(response))

    expect(callbacks.resolve('abcde', 'allow', 'plugin:evil:channel')).toBe(
      false,
    )
    expect(responses).toEqual([])
    expect(callbacks.resolve('abcde', 'deny', 'plugin:trusted:channel')).toBe(
      true,
    )
  })

  test('keeps channel denial available and single use', () => {
    const callbacks = createChannelPermissionCallbacks()
    const responses: Array<{ behavior: 'allow' | 'deny'; fromServer: string }> =
      []

    callbacks.onResponse('abcde', response => responses.push(response))

    expect(callbacks.resolve('abcde', 'deny', 'plugin:telegram:channel')).toBe(
      true,
    )
    expect(callbacks.resolve('abcde', 'deny', 'plugin:telegram:channel')).toBe(
      false,
    )
    expect(responses).toEqual([
      {
        behavior: 'deny',
        fromServer: 'plugin:telegram:channel',
      },
    ])
  })
})
