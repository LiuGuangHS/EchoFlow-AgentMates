import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { createServer } from 'node:http'
import * as sdk from '@modelcontextprotocol/sdk/client/auth.js'
import * as storage from '../../utils/secureStorage/index.js'
import { AuthenticationCancelledError, performMCPOAuthFlow } from './auth.js'

const host = '127.0.0.1'

async function bind(port = 0) {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing callback address')
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

let port: number
let controller: AbortController

beforeEach(async () => {
  controller = new AbortController()
  const listener = await bind()
  port = listener.port
  await listener.close()
  spyOn(storage, 'getSecureStorage').mockReturnValue({
    name: 'fixture', read: () => null, readAsync: async () => null,
    update: () => ({ success: true }), delete: () => true,
  })
  spyOn(sdk, 'discoverOAuthServerInfo').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  controller.abort()
  mock.restore()
})

function start(onWaitingForCallback?: (submit: (url: string) => void) => void) {
  return performMCPOAuthFlow('callback-fixture', {
    type: 'http', url: 'https://fixture.invalid/', oauth: { callbackPort: port },
  }, () => {}, controller.signal, { skipBrowserOpen: true, onWaitingForCallback })
}

async function reusable() {
  const listener = await bind(port)
  await listener.close()
}

test('synchronous manual denial does not leave a new callback listener behind', async () => {
  const auth = spyOn(sdk, 'auth').mockResolvedValue('REDIRECT')
  await expect(start(submit => submit('http://localhost/callback?error=access_denied'))).rejects.toThrow('access_denied')
  await reusable()
  expect(auth).not.toHaveBeenCalled()
})

test('direct SDK authorization releases the port without a second exchange', async () => {
  const auth = spyOn(sdk, 'auth').mockResolvedValue('AUTHORIZED')
  const timer = setTimeout(() => controller.abort(), 1000)
  try {
    await start()
    expect(auth).toHaveBeenCalledTimes(1)
    await reusable()
  } finally {
    clearTimeout(timer)
  }
})

for (const scenario of ['missing code', 'denied', 'state mismatch', 'exchange failure', 'cancel'] as const) {
  test('releases the callback port after ' + scenario, async () => {
    const ready = Promise.withResolvers<string>()
    spyOn(sdk, 'auth').mockImplementation(async (provider, options) => {
      if (options.authorizationCode) throw new Error('exchange failure')
      ready.resolve(await provider.state!())
      return 'REDIRECT'
    })
    const result = start().then(() => undefined, error => error)
    const state = await Promise.race([ready.promise, result.then(error => { throw error })])
    if (scenario === 'cancel') {
      controller.abort()
      expect(await result).toBeInstanceOf(AuthenticationCancelledError)
    } else {
      const query = new URLSearchParams({ state })
      if (scenario === 'denied') query.set('error', 'access_denied')
      if (scenario === 'state mismatch') query.set('state', 'other')
      if (scenario === 'exchange failure') query.set('code', 'fixture')
      const response = await fetch(`http://${host}:${port}/callback?${query}`, { signal: AbortSignal.timeout(1000) })
      await response.text()
      expect(response.status).toBe(scenario === 'missing code' || scenario === 'state mismatch' ? 400 : 200)
      expect((await result).message).toContain(scenario === 'denied' ? 'access_denied' : scenario)
    }
    await reusable()
  })
}

test('late SDK failure cannot close a retry using the same port', async () => {
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<never>()
  const retry = Promise.withResolvers<string>()
  const auth = spyOn(sdk, 'auth')
    .mockImplementationOnce(() => {
      started.resolve()
      return late.promise
    })
    .mockImplementationOnce(async provider => {
      retry.resolve(await provider.state!())
      return 'REDIRECT'
    })
    .mockResolvedValueOnce('AUTHORIZED')
  const first = start()
  await started.promise
  controller.abort()
  await expect(first).rejects.toBeInstanceOf(AuthenticationCancelledError)
  controller = new AbortController()
  const second = start()
  const state = await retry.promise
  late.reject(new Error('late SDK failure'))
  const base = `http://${host}:${port}`
  const unrelated = await fetch(base + '/favicon.ico', { signal: AbortSignal.timeout(1000) })
  await unrelated.text()
  expect(unrelated.status).toBe(404)
  const query = new URLSearchParams({ state, code: 'fixture' })
  const callback = await fetch(base + '/callback?' + query, { signal: AbortSignal.timeout(1000) })
  await callback.text()
  expect(callback.status).toBe(200)
  await second
  expect(auth).toHaveBeenCalledTimes(3)
  expect(auth.mock.calls[2]?.[1].authorizationCode).toBe('fixture')
  await reusable()
})

test('SDK failure frees the listener and a conflicting retry never closes another owner', async () => {
  const auth = spyOn(sdk, 'auth').mockRejectedValue(new Error('offline SDK failure'))
  await expect(start()).rejects.toThrow('offline SDK failure')
  const other = await bind(port)
  try {
    await expect(start()).rejects.toThrow('already in use')
    expect(auth).toHaveBeenCalledTimes(1)
    await expect(bind(port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  } finally {
    await other.close()
  }
  await reusable()
})
