import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import axios, { type AxiosAdapter, type RawAxiosResponseHeaders } from 'axios'
import { offlineFetch } from '../../server/__tests__/helpers/offlineFetch.js'
import { clearWebFetchCache, getURLMarkdownContent, shouldSkipWebFetchPreflight } from './utils.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'

describe('shouldSkipWebFetchPreflight', () => {
  const originalDesktopServerUrl = readLegacyProductEnv('DESKTOP_SERVER_URL')

  beforeEach(() => {
    deleteEnvWithLegacy(process.env, 'DESKTOP_SERVER_URL')
  })

  afterEach(() => {
    if (originalDesktopServerUrl === undefined) {
      deleteEnvWithLegacy(process.env, 'DESKTOP_SERVER_URL')
    } else {
      process.env.ECHOFLOW_DESKTOP_SERVER_URL = originalDesktopServerUrl
    }
  })

  test('respects explicit true from settings', () => {
    expect(
      shouldSkipWebFetchPreflight({ skipWebFetchPreflight: true }),
    ).toBe(true)
  })

  test('respects explicit false from settings even on desktop', () => {
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:3456'

    expect(
      shouldSkipWebFetchPreflight({ skipWebFetchPreflight: false }),
    ).toBe(false)
  })

  test('defaults to enabled for desktop sessions', () => {
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:3456'

    expect(shouldSkipWebFetchPreflight({})).toBe(true)
  })

  test('defaults to disabled outside desktop sessions', () => {
    expect(shouldSkipWebFetchPreflight({})).toBe(false)
  })
})

describe('getURLMarkdownContent', () => {
  const html = '<p>Offline page</p>'
  const url = 'https://fixture.invalid/page'
  let previousAdapter: typeof axios.defaults.adapter
  let headers: RawAxiosResponseHeaders
  let pageRequests: number
  let pageAdapter: AxiosAdapter | undefined

  beforeEach(() => {
    previousAdapter = axios.defaults.adapter
    headers = {}
    pageRequests = 0
    pageAdapter = undefined
    axios.defaults.adapter = async config => {
      const ok = { config, status: 200, statusText: 'OK' }
      if (config.url === 'https://api.anthropic.com/api/web/domain_info?domain=fixture.invalid') {
        return { ...ok, headers: {}, data: { can_fetch: true } }
      }
      expect(config.url).toBe(url)
      expect(config.responseType).toBe('arraybuffer')
      pageRequests++
      if (pageAdapter) return pageAdapter(config)
      return { ...ok, headers, data: new TextEncoder().encode(html).buffer }
    }
  })

  afterEach(() => {
    axios.defaults.adapter = previousAdapter
    clearWebFetchCache()
  })

  test.each<[RawAxiosResponseHeaders, string, string]>([
    [{ 'content-type': 'text/html; charset=utf-8' }, 'text/html; charset=utf-8', 'Offline page'],
    [{ 'Content-Type': 'text/html' }, 'text/html', 'Offline page'],
    [{ 'content-type': ['text/html', 'text/plain'] }, 'text/html', 'Offline page'],
    [{ 'content-type': false }, '', html],
    [{}, '', html],
  ])('decodes and caches the response for headers %j', async (responseHeaders, contentType, content) => {
    headers = responseHeaders
    const page = await getURLMarkdownContent(url, new AbortController())
    expect(page).toMatchObject({ contentType, content, bytes: Buffer.byteLength(html) })
    expect(await getURLMarkdownContent(url, new AbortController())).toEqual(page)
    expect(pageRequests).toBe(1)
  })

  test('cancelling a media stream after the first chunk leaves the cache empty', async () => {
    const controller = new AbortController()
    let streamAborted = false
    const fetch = offlineFetch(async input => {
      if (!(input instanceof Request)) throw new Error('Expected an Axios fetch request')
      const body = new ReadableStream<Uint8Array>({
        start(source) { source.enqueue(Uint8Array.of(0x89, 0x50, 0x4e, 0x47)) },
        pull(source) {
          controller.abort()
          streamAborted = input.signal.aborted
          source.error(input.signal.reason)
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'image/png' } })
    })
    pageAdapter = axios.getAdapter('fetch', { env: { fetch } })
    await expect(getURLMarkdownContent(url, controller)).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    expect(streamAborted).toBe(true)
    expect(pageRequests).toBe(1)
    pageAdapter = undefined
    expect(await getURLMarkdownContent(url, new AbortController())).toMatchObject({ content: html })
    expect(pageRequests).toBe(2)
  })

  test.each([123, true, undefined])('ignores raw non-string Content-Type %j from a response interceptor', async value => {
    const interceptor = axios.interceptors.response.use(response => {
      if (response.config.url === url) response.headers = { 'content-type': value }
      return response
    })
    try {
      const page = await getURLMarkdownContent(url, new AbortController())
      expect(page).toMatchObject({ contentType: '', content: html, persistedPath: undefined })
    } finally {
      axios.interceptors.response.eject(interceptor)
    }
  })
})
