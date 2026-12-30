import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lookupCrossref } from './crossref'

const doi = '10.1038/nature14539'
const metadata = {
  status: 'ok',
  message: { DOI: doi.toUpperCase(), title: ['Deep learning'], issued: { 'date-parts': [[2015, 5, 28]] } },
}
const request = vi.fn<typeof fetch>()

// The shared request queue sees a single, monotonically increasing clock.
beforeAll(() => { vi.useFakeTimers() })
afterAll(() => { vi.useRealTimers() })

beforeEach(() => {
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  vi.unstubAllGlobals()
  request.mockReset()
})

async function lookup() {
  const response = lookupCrossref(doi, new AbortController().signal)
  await vi.advanceTimersByTimeAsync(500)
  return response
}

describe('lookupCrossref', () => {
  it('sends only a DOI to the fixed public endpoint and verifies the returned registration', async () => {
    request.mockResolvedValueOnce(Response.json(metadata))
    expect(await lookup()).toEqual({ status: 'found', title: 'Deep learning', year: 2015 })
    expect(request.mock.calls).toEqual([[
      'https://api.crossref.org/works/10.1038%2Fnature14539',
      {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
        signal: expect.any(AbortSignal),
      },
    ]])
  })

  it('refuses a URL, a malformed DOI, a hidden parameter or an overlong identifier before fetching', async () => {
    for (const invalid of ['https://example.org/' + doi, '10.12/bad', doi + '?query=private', doi + '\nsource', doi + 'x'.repeat(256)]) {
      expect(await lookupCrossref(invalid, new AbortController().signal)).toEqual({ status: 'failed' })
    }
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    [404, 'missing'], [429, 'limited'], [500, 'failed'], [401, 'failed'],
  ] as const)('distinguishes HTTP %d from a successful lookup', async (status, expected) => {
    request.mockResolvedValueOnce(new Response('', { status }))
    expect(await lookup()).toEqual({ status: expected })
  })

  it('rejects malformed, mismatched, empty and unreasonably large records', async () => {
    const records = [
      Response.json({ ...metadata, status: 'error' }),
      Response.json({ ...metadata, message: { ...metadata.message, DOI: '10.5555/other' } }),
      Response.json({ ...metadata, message: { ...metadata.message, title: [' '] } }),
      new Response('<html>Bad gateway</html>'),
      Response.json(metadata, { headers: { 'Content-Length': '5000000' } }),
      Response.json({ ...metadata, padding: 'x'.repeat(1_100_000) }),
    ]
    for (const record of records) {
      request.mockResolvedValueOnce(record)
      expect(await lookup()).toEqual({ status: 'failed' })
    }
  })

  it('keeps requests serial, drops cancelled queue entries and releases the slot on timeout', async () => {
    request.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    request.mockResolvedValueOnce(Response.json(metadata))
    const first = lookupCrossref(doi, new AbortController().signal)
    const cancelled = new AbortController()
    const second = lookupCrossref('10.5555/queued', cancelled.signal)
    const third = lookupCrossref(doi, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(500)
    cancelled.abort()
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await first).toEqual({ status: 'timeout' })
    expect(await second).toEqual({ status: 'failed' })
    expect(await third).toMatchObject({ status: 'found' })
    expect(request).toHaveBeenCalledTimes(2)
  })
})
