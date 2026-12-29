import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  api,
  apiGetBlob,
  ApiError,
  ApiResponseParseError,
  getApiUrl,
  getAuthToken,
  getBaseUrl,
  getDefaultBaseUrl,
  rawRecordDiagnosticEvent,
  setAuthToken,
  setBaseUrl,
} from './client'
import { connectionSignal, subscribeConnection } from './connectionLifetime'
import { wsManager } from './websocket'
import { browserHost } from '../lib/desktopHost/browserHost'
import {
  clearStoredH5Connection, initializeDesktopServerUrl, readStoredH5Connection, saveAndVerifyH5Connection,
} from '../lib/desktopRuntime'

describe('verified H5 client connections', () => {
  const a = 'https://server.test/first'
  const b = 'https://server.test/second'
  const health = () => Response.json({ status: 'ok' })
  const verified = () => Response.json({ ok: true })

  afterEach(() => {
    vi.restoreAllMocks()
    history.replaceState({}, '', '/')
    clearStoredH5Connection()
    localStorage.clear()
    setBaseUrl(getDefaultBaseUrl())
  })

  it('sends exactly one verification when a previous health check completes late', async () => {
    let finish!: (response: Response) => void
    const slow = new Promise<Response>(resolve => { finish = resolve })
    const posts: [string, string | null][] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (url === a + '/health') return slow
      if (url === b + '/health') return health()
      posts.push([String(url), new Headers(options?.headers).get('Authorization')])
      return verified()
    })
    const earlier = saveAndVerifyH5Connection(a, 'fixture-a').catch(error => error)
    await saveAndVerifyH5Connection(b, 'fixture-b')
    finish(health())
    expect.soft(await earlier).toMatchObject({ name: 'AbortError' })
    expect.soft(posts).toEqual([[b + '/api/h5-access/verify', 'Bearer fixture-b']])
    expect([getBaseUrl(), getAuthToken()]).toEqual([b, 'fixture-b'])
    expect(readStoredH5Connection()).toEqual({ serverUrl: b, token: 'fixture-b' })
  })

  it('publishes the new address and credential together only after a valid verification body', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
      String(url).endsWith('/health') ? health() : verified())
    await saveAndVerifyH5Connection(a, 'fixture-a')
    const owner = connectionSignal()
    const changes: [string, string | null, ReturnType<typeof readStoredH5Connection>][] = []
    const release = subscribeConnection(() => {
      changes.push([getBaseUrl(), getAuthToken(), readStoredH5Connection()])
    })
    const disconnect = vi.spyOn(wsManager, 'disconnectAll')
    try {
      for (const failure of [Response.json({ ok: false }), new Response(null, { status: 204 }), new Response(null, { status: 401 })]) {
        fetch.mockResolvedValueOnce(health()).mockResolvedValueOnce(failure)
        await expect.soft(saveAndVerifyH5Connection(b, 'fixture-b')).rejects.toMatchObject({ name: 'H5ConnectionRequiredError' })
        expect.soft([getBaseUrl(), getAuthToken()]).toEqual([a, 'fixture-a'])
        expect.soft(readStoredH5Connection()).toEqual({ serverUrl: a, token: 'fixture-a' })
      }
      expect.soft(owner.aborted).toBe(false)
      expect.soft(changes).toEqual([])
      expect.soft(disconnect).not.toHaveBeenCalled()
      await saveAndVerifyH5Connection(b, 'fixture-b')
      expect(owner.aborted).toBe(true)
      expect(changes).toEqual([[b, 'fixture-b', { serverUrl: b, token: 'fixture-b' }]])
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      release()
    }
  })

  it.each([200, 401])('ignores a late %i from browser startup after a manual connection', async status => {
    let finish!: (response: Response) => void
    const slow = new Promise<Response>(resolve => { finish = resolve })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (url === a + '/api/h5-access/verify') return slow
      return String(url).endsWith('/health') ? health() : verified()
    })
    history.replaceState({}, '', '/?serverUrl=' + encodeURIComponent(a) + '&h5Token=fixture-a&keep=yes#anchor')
    const earlier = initializeDesktopServerUrl().catch(error => error)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await saveAndVerifyH5Connection(b, 'fixture-b')
    finish(Response.json({ ok: status === 200 }, { status }))
    expect.soft(await earlier).toMatchObject({ name: 'AbortError' })
    expect.soft([getBaseUrl(), getAuthToken()]).toEqual([b, 'fixture-b'])
    expect.soft(readStoredH5Connection()).toEqual({ serverUrl: b, token: 'fixture-b' })
    expect(location.href).not.toContain('fixture-')
    expect(location.search).toContain('keep=yes')
    expect(location.hash).toBe('#anchor')
    // AppShell starts bootstrap again when the form succeeds.
    await expect(initializeDesktopServerUrl()).resolves.toBe(b)
    expect(fetch.mock.calls.filter(([url]) => url === b + '/api/h5-access/verify')).toHaveLength(1)
  })

  it('cancels an in-flight verification on disconnect even if the transport ignores abort', async () => {
    let finish!: (response: Response) => void
    const slow = new Promise<Response>(resolve => { finish = resolve })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(health()).mockReturnValueOnce(slow)
    const pending = saveAndVerifyH5Connection(a, 'fixture-a').catch(error => error)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    clearStoredH5Connection()
    finish(verified())
    expect.soft(await pending).toMatchObject({ name: 'AbortError' })
    expect.soft(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(getAuthToken()).toBeNull()
    expect(readStoredH5Connection()).toEqual({ serverUrl: null, token: null })
  })

  it.each([200, 503])('discards an old session GET (%i) without reporting it to a new host', async status => {
    let finish!: (response: Response) => void
    const slow = new Promise<Response>(resolve => { finish = resolve })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (url === a + '/api/sessions') return slow
      return String(url).endsWith('/health') ? health() : verified()
    })
    await saveAndVerifyH5Connection(a, 'fixture-a')
    const pending = api.get('/api/sessions').catch(error => error)
    await saveAndVerifyH5Connection(b, 'fixture-b')
    finish(Response.json({ sessions: [], message: 'first server metadata' }, { status }))
    expect.soft(await pending).toMatchObject({ name: 'AbortError' })
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('diagnostics'))).toHaveLength(0)
  })
})

describe('api diagnostics reporting', () => {
  it.each([
    [502, 'upstream outage', 'upstream outage'],
    [503, '{"detail":"partial', '{"detail":"partial'],
    [504, '', 'API error 504'],
    [404, '{"message":"absent"}', 'absent'],
  ] as const)('consumes the %i response once and records the raw read cost', async (status, raw, message) => {
    const response = new Response(raw, { status })
    const read = vi.spyOn(response, 'text')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response).mockResolvedValue(new Response())
    await expect(api.get('/api/single-read-' + status)).rejects.toMatchObject({ status, message })
    expect(read).toHaveBeenCalledOnce()
    const details = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).details
    expect(details).toMatchObject({ status, responseChars: raw.length, responseReadMs: expect.any(Number) })
  })

  it('redacts a bearer and the request credential from a broken text response', async () => {
    setAuthToken('fixture-h5-token')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('error fixture-h5-token Authorization: Bearer fixture-bearer', { status: 503 }))
      .mockResolvedValue(new Response())
    const error = await api.get('/api/invalid-text').catch(reason => reason)
    expect(error).toBeInstanceOf(ApiError)
    if (!(error instanceof ApiError)) throw error
    expect(error.body).toContain('error')
    expect(JSON.stringify([error.body, fetchMock.mock.calls[1]![1]?.body])).not.toMatch(/fixture-h5-token|fixture-bearer/)
  })

  it('passes cache bypass to fetch for an explicit image retry while keeping authentication', async () => {
    setBaseUrl('http://127.0.0.1:3456')
    setAuthToken('fixture-image-token')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('png', { status: 200 }))
    await apiGetBlob('/preview-fs/s1/late.png', { cache: 'no-store' })
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:3456/preview-fs/s1/late.png', expect.objectContaining({
      cache: 'no-store',
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-image-token' }),
    }))
  })
  afterEach(() => {
    window.history.replaceState({}, '', '/')
    vi.useRealTimers()
    setAuthToken(null)
    setBaseUrl(getDefaultBaseUrl())
    Reflect.deleteProperty(window, 'desktopHost')
    vi.restoreAllMocks()
  })

  it('never uploads public pairing material or errors to desktop diagnostics', async () => {
    window.history.replaceState({}, '', '/remote#pair=fixture-secret')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await rawRecordDiagnosticEvent({ type: 'error', summary: 'fixture', details: { url: window.location.href } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('recovers a desktop GET after the sidecar restarts on a new port', async () => {
    const firstUrl = 'http://127.0.0.1:49231'
    const recoveredUrl = 'http://127.0.0.1:49232'
    const getServerUrl = vi.fn().mockResolvedValue(recoveredUrl)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      runtime: {
        ...browserHost.runtime,
        getServerUrl,
      },
    }
    setBaseUrl(firstUrl)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `${firstUrl}/api/sessions/session-1/messages`) {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      if (url === `${recoveredUrl}/api/sessions/session-1/messages`) {
        return Promise.resolve(Response.json({ messages: [] }))
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    })

    await expect(api.get('/api/sessions/session-1/messages')).resolves.toEqual({ messages: [] })

    expect(getServerUrl).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${firstUrl}/api/sessions/session-1/messages`,
      `${recoveredUrl}/api/sessions/session-1/messages`,
    ])
  })

  it('times out a GET while desktop server recovery is still pending', async () => {
    let releaseRecovery!: (url: string) => void
    const getServerUrl = vi.fn(() => new Promise<string>(resolve => { releaseRecovery = resolve }))
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      runtime: { ...browserHost.runtime, getServerUrl },
    }
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))

    try {
      await expect(api.get('/api/scheduled-tasks', { timeout: 20 }))
        .rejects.toThrow('Request timed out')
      expect(getServerUrl).toHaveBeenCalledTimes(1)
    } finally {
      releaseRecovery('http://127.0.0.1:49232')
      await Promise.resolve()
      await Promise.resolve()
    }
  })

  it('does not replay a desktop mutation after a transport failure', async () => {
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:49232')
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      runtime: {
        ...browserHost.runtime,
        getServerUrl,
      },
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      if (String(input).endsWith('/api/providers/test')) {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    })

    await expect(api.post('/api/providers/test', { value: 'once' })).rejects.toThrow('Failed to fetch')

    expect(getServerUrl).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/providers/test')))
      .toHaveLength(1)
  })

  it('coalesces recovery when concurrent desktop GETs observe the same sidecar exit', async () => {
    const firstUrl = 'http://127.0.0.1:49241'
    const recoveredUrl = 'http://127.0.0.1:49242'
    let releaseRecovery!: (url: string) => void
    const getServerUrl = vi.fn(() => new Promise<string>(resolve => {
      releaseRecovery = resolve
    }))
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      runtime: {
        ...browserHost.runtime,
        getServerUrl,
      },
    }
    setBaseUrl(firstUrl)
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.startsWith(firstUrl)) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(Response.json({ url }))
    })

    const firstRequest = api.get<{ url: string }>('/api/sessions/session-1/messages')
    const secondRequest = api.get<{ url: string }>('/api/sessions/session-2/messages')
    await vi.waitFor(() => expect(getServerUrl).toHaveBeenCalledTimes(1))
    releaseRecovery(recoveredUrl)

    await expect(Promise.all([firstRequest, secondRequest])).resolves.toEqual([
      { url: `${recoveredUrl}/api/sessions/session-1/messages` },
      { url: `${recoveredUrl}/api/sessions/session-2/messages` },
    ])
    expect(getServerUrl).toHaveBeenCalledTimes(1)
  })

  it('does not send Authorization for default local requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await api.get('/api/status')

    const [, init] = fetchMock.mock.calls[0]!
    expect((init as RequestInit).headers).toMatchObject({
      'Content-Type': 'application/json',
    })
    expect((init as RequestInit & { headers?: Record<string, string> }).headers?.Authorization).toBeUndefined()
  })

  it('resolves relative asset URLs against the configured API base URL', () => {
    setBaseUrl('http://127.0.0.1:49237')

    expect(getApiUrl('/api/open-targets/icons/finder')).toBe(
      'http://127.0.0.1:49237/api/open-targets/icons/finder',
    )
    expect(getApiUrl('https://example.com/icon.png')).toBe('https://example.com/icon.png')
  })

  it('adds Authorization when an H5 token is configured', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    setAuthToken('h5_x')
    await api.get('/api/status')

    const [, init] = fetchMock.mock.calls[0]!
    expect((init as RequestInit & { headers?: Record<string, string> }).headers).toMatchObject({
      Authorization: 'Bearer h5_x',
    })
  })

  it('reports non-diagnostics API failures without request bodies', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Nope' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    await expect(api.post('/api/providers/test', { apiKey: 'sk-should-not-report' })).rejects.toThrow('Nope')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const diagnosticCall = fetchMock.mock.calls[1]
    expect(diagnosticCall).toBeDefined()
    const [diagnosticUrl, diagnosticInit] = diagnosticCall!
    expect(String(diagnosticUrl)).toContain('/api/diagnostics/events')
    const body = JSON.parse(String((diagnosticInit as RequestInit).body))
    expect(body.type).toBe('client_api_request_failed')
    expect(body.details.path).toBe('/api/providers/test')
    expect(JSON.stringify(body)).not.toContain('sk-should-not-report')
  })

  it('does not leak the H5 token in diagnostics payloads', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    setAuthToken('h5_super_secret')

    await expect(api.get('/api/status')).rejects.toThrow('Unauthorized')

    const [, diagnosticInit] = fetchMock.mock.calls[1]!
    const body = JSON.parse(String((diagnosticInit as RequestInit).body))
    expect(JSON.stringify(body)).not.toContain('h5_super_secret')
  })

  it('does not recursively report diagnostics endpoint failures', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'diagnostics down' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(api.get('/api/diagnostics/status')).rejects.toThrow('diagnostics down')

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('propagates caller cancellation without reporting an API failure', async () => {
    const controller = new AbortController()
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:49252')
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      runtime: {
        ...browserHost.runtime,
        getServerUrl,
      },
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockImplementation((_url, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    }))

    const request = api.get('/api/scheduled-tasks/runs/run-1', {
      signal: controller.signal,
    })
    controller.abort()

    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getServerUrl).not.toHaveBeenCalled()
  })

  it('defaults local API requests to a 120 second timeout', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockImplementation((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/api/slow')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          })
        })
      }

      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      } as Response)
    })

    const request = expect(api.get('/api/slow')).rejects.toThrow('Request timed out after 120s')

    await vi.advanceTimersByTimeAsync(120_000)
    await request

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [, diagnosticInit] = fetchMock.mock.calls[1]!
    const body = JSON.parse(String((diagnosticInit as RequestInit).body))
    expect(body.type).toBe('client_api_request_failed')
    expect(body.details.message).toBe('Request timed out after 120s')
  })

  it('keeps the timeout active until the response body is consumed', async () => {
    let requestSignal: AbortSignal | undefined
    let bodyReadStarted = false
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockImplementation((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/api/slow-body')) {
        requestSignal = init?.signal ?? undefined
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => new Promise((_resolve, reject) => {
            bodyReadStarted = true
            requestSignal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            })
          }),
        } as Response)
      }

      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      } as Response)
    })

    await expect(api.get('/api/slow-body', { timeout: 20 })).rejects.toThrow('Request timed out after 0s')

    expect(bodyReadStarted).toBe(true)
    expect(requestSignal?.aborted).toBe(true)
  })

  it('can report raw client exceptions', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await rawRecordDiagnosticEvent({
      type: 'client_window_error',
      severity: 'error',
      summary: 'boom',
      details: { filename: 'App.tsx' },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call).toBeDefined()
    const [, init] = call!
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.type).toBe('client_window_error')
  })

  it('drains diagnostics response bodies before releasing the request', async () => {
    let resolveBody!: () => void
    const bodyConsumed = new Promise<void>(resolve => {
      resolveBody = resolve
    })
    const arrayBuffer = vi.fn(async () => {
      await bodyConsumed
      return new ArrayBuffer(0)
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce({ arrayBuffer } as unknown as Response)

    let settled = false
    const request = rawRecordDiagnosticEvent({
      type: 'client_window_error',
      severity: 'error',
      summary: 'drain me',
    }).then(() => {
      settled = true
    })

    await Promise.resolve()
    expect(arrayBuffer).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)

    resolveBody()
    await request
    expect(settled).toBe(true)
  })

  it('bounds raw diagnostics requests when the local server is unresponsive', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockImplementation((_url, init) => {
      signal = init?.signal ?? undefined
      expect(signal).toBeInstanceOf(AbortSignal)
      return new Promise<Response>((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve(new Response(null, { status: 503 }))
        })
      })
    })

    const request = rawRecordDiagnosticEvent({
      type: 'client_api_request_failed',
      severity: 'warn',
      summary: 'server stalled',
    })

    await vi.advanceTimersByTimeAsync(5_000)
    await request

    expect(signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('flags an oversized 200 body as too large without downloading it', async () => {
    let bodyRead = false
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockImplementation(() => Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-length': '541817705',
        'content-type': 'application/json',
      }),
      text: () => {
        bodyRead = true
        return Promise.resolve('')
      },
    } as unknown as Response))

    const error = await api.get('/api/sessions/huge/messages').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(ApiResponseParseError)
    expect((error as ApiResponseParseError).tooLarge).toBe(true)
    expect((error as ApiResponseParseError).bytes).toBe(541_817_705)
    // Reading it would only burn memory: this runtime cannot make a string
    // that long, so the answer is already known.
    expect(bodyRead).toBe(false)
  })

  it('reports a truncated 200 body with byte counts instead of a bare SyntaxError', async () => {
    const truncated = '{"messages":['
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValue(new Response(truncated, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))

    const error = await api.get('/api/sessions/truncated/messages').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(ApiResponseParseError)
    expect((error as ApiResponseParseError).tooLarge).toBe(false)
    expect((error as ApiResponseParseError).readChars).toBe(truncated.length)

    const diagnosticCall = fetchMock.mock.calls.find(
      ([url]) => String(url).endsWith('/api/diagnostics/events'),
    )
    const details = JSON.parse(String((diagnosticCall?.[1] as RequestInit | undefined)?.body)).details
    expect(details.readChars).toBe(truncated.length)
    expect(details.contentType).toBe('application/json')
  })
})

describe('ApiError keeps the upstream failure reason', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    setBaseUrl(getDefaultBaseUrl())
    setAuthToken(null)
  })

  it('surfaces a non-empty upstream detail ahead of message', () => {
    const error = new ApiError(502, {
      error: 'Bad Gateway',
      detail: 'upstream model quota exhausted',
      message: 'request failed',
    })
    expect(error.message).toBe('upstream model quota exhausted')
  })

  it('falls back to message when detail is missing or blank', () => {
    expect(new ApiError(400, { message: 'invalid request' }).message).toBe('invalid request')
    expect(new ApiError(400, { detail: '   ', message: 'invalid request' }).message).toBe('invalid request')
  })

  it('keeps a non-empty string body and a status-only fallback', () => {
    expect(new ApiError(503, 'maintenance window').message).toBe('maintenance window')
    expect(new ApiError(503, { detail: '' }).message).toBe('API error 503')
  })

  it('does not swallow the upstream detail when a request fails', async () => {
    setBaseUrl('http://127.0.0.1:3456')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: 'Bad Gateway', detail: 'gateway refused the model', message: 'request failed' }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    ))

    await expect(api.get('/api/sessions/session-1/messages')).rejects.toThrow('gateway refused the model')
  })
})
