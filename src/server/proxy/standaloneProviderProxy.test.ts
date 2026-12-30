import { afterEach, expect, spyOn, test } from 'bun:test'
import { ensureStandaloneProviderProxy, stopStandaloneProviderProxyForTests } from './standaloneProviderProxy.js'

afterEach(() => stopStandaloneProviderProxyForTests())

function listen(port = 0) {
  return Bun.serve<unknown>({ hostname: '127.0.0.1', port, fetch: () => new Response('') })
}

test.each(['new', 'cached'])('discards a %s proxy without a TCP port and retries on the next call', async state => {
  const listener = listen()
  const port = listener.port
  const serve = spyOn(Bun, 'serve').mockReturnValueOnce(listener)
  try {
    if (!port) throw new Error('Expected a bound probe port')
    if (state === 'cached') expect(ensureStandaloneProviderProxy()).toBe(port)
    Object.defineProperty(listener, 'port', { value: undefined })
    expect(ensureStandaloneProviderProxy).toThrow('The standalone provider proxy requires a TCP port')
    expect(serve).toHaveBeenCalledTimes(1)
    await listen(port).stop(true)
    const next = ensureStandaloneProviderProxy()
    const response = await fetch(`http://127.0.0.1:${next}/health`)
    expect(await response.json()).toEqual({ status: 'ok' })
  } finally {
    serve.mockRestore()
    await listener.stop(true)
  }
})

test('a failed port read releases the cached listener and preserves the original error', async () => {
  const listener = listen()
  const port = listener.port
  const serve = spyOn(Bun, 'serve').mockReturnValueOnce(listener)
  try {
    if (!port) throw new Error('Expected a bound probe port')
    expect(ensureStandaloneProviderProxy()).toBe(port)
    const failure = new Error('port read failed')
    Object.defineProperty(listener, 'port', { get() { throw failure } })
    expect(ensureStandaloneProviderProxy).toThrow(failure)
    await listen(port).stop(true)
    expect(ensureStandaloneProviderProxy()).toBeGreaterThan(0)
  } finally {
    serve.mockRestore()
    await listener.stop(true)
  }
})

test('reuses the loopback proxy until stop and releases its port before the next start', async () => {
  const port = ensureStandaloneProviderProxy()
  expect(ensureStandaloneProviderProxy()).toBe(port)
  const response = await fetch(`http://127.0.0.1:${port}/health`)
  expect(await response.json()).toEqual({ status: 'ok' })
  stopStandaloneProviderProxyForTests()
  const probe = listen(port)
  try {
    const next = ensureStandaloneProviderProxy()
    expect(next).not.toBe(port)
    expect((await fetch(`http://127.0.0.1:${next}/health`)).status).toBe(200)
  } finally {
    await probe.stop(true)
  }
})
