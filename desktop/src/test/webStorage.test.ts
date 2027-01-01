// @vitest-environment node
import { expect, it, vi } from 'vitest'

it.each(['configured', 'unavailable'])('defers the %s Node localStorage getter until first use', async state => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!
  const get = vi.fn(() => {
    if (state === 'unavailable') throw new Error('storage unavailable')
    return sessionStorage
  })
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get })
    vi.resetModules()
    await import('./webStorage')
    expect(get).not.toHaveBeenCalled()
    if (state === 'configured') {
      expect(localStorage).toBe(sessionStorage)
    } else {
      localStorage.setItem('key', 'value')
      expect(localStorage.getItem('key')).toBe('value')
    }
    expect(get).toHaveBeenCalledTimes(1)
  } finally {
    Object.defineProperty(globalThis, 'localStorage', original)
  }
})
