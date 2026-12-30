import { afterEach, describe, expect, it, vi } from 'vitest'
import { getDefaultBaseUrl, setBaseUrl } from './client'
import { tasksApi } from './tasks'

describe('tasksApi', () => {
  afterEach(() => {
    setBaseUrl(getDefaultBaseUrl())
    vi.restoreAllMocks()
  })

  it('sends a creation UUID only in the query and keeps the unkeyed request compatible', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ task: { id: 'abc12345' } }, { status: 201 }))
    const input = { name: 'Check', prompt: 'Build', cron: '0 9 * * *' }
    const requestId = 'c6ca605a-eb39-4bc1-9796-7041515c5d23'
    await tasksApi.create({ ...input, requestId })
    await tasksApi.create(input)
    expect(fetchMock.mock.calls.map(([url, options]) => [String(url), options?.method, JSON.parse(String(options?.body))])).toEqual([
      [getDefaultBaseUrl() + '/api/scheduled-tasks?requestId=' + requestId, 'POST', input],
      [getDefaultBaseUrl() + '/api/scheduled-tasks', 'POST', input],
    ])
  })

  it.each([undefined, {}, { task: { id: ' ' } }])('requires a task identity in the creation receipt %j', async reply => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply ? Response.json(reply) : new Response(null, { status: 204 }))
    await expect(tasksApi.create({ name: 'Check', prompt: 'Build', cron: '0 9 * * *' })).rejects.toThrow()
  })

  it('sends the observed revision as a conflict guard instead of a writable field', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ task: { id: 'task' } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    await tasksApi.update('task', { enabled: false, revision: 4 })
    const request = fetchMock.mock.calls[0]?.[1]
    expect(JSON.parse(String(request?.body))).toEqual({ enabled: false, expectedRevision: 4 })
  })

  it('omits host projections from an edit while preserving the revision and review reset', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ task: { id: 'task' } }))
    const edit = {
      name: 'Edited', revision: 4, reviewResetRunId: 'run', cronRunsOnce: true as const,
      scheduleAnchorAt: 123, nextRunAt: 456, deferredReason: 'session_busy' as const,
    }
    await tasksApi.update('task', edit)
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      name: 'Edited', expectedRevision: 4, reviewResetRunId: 'run',
    })
  })

  it.each([4, undefined])('guards run and deletion using the observed revision %s', async revision => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }))
    await tasksApi.runTask('task', revision)
    await tasksApi.delete('task', revision)

    const [run, remove] = fetchMock.mock.calls
    expect(run?.[1]?.method).toBe('POST')
    expect(remove?.[1]?.method).toBe('DELETE')
    expect(run?.[1]?.body).toBe(JSON.stringify(revision === undefined ? {} : { expectedRevision: revision }))
    expect(remove?.[1]?.body).toBe(revision === undefined ? undefined : JSON.stringify({ expectedRevision: revision }))
  })

  it('serializes the terminal completion floor with summary pagination', async () => {
    setBaseUrl('http://127.0.0.1:49237')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ runs: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(tasksApi.getRecentRuns(50, {
      cursor: 'next page',
      summaryOnly: true,
      completedAfterMs: 1_777_766_430_000,
    })).resolves.toEqual({ runs: [] })

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:49237/api/scheduled-tasks/runs?limit=50&cursor=next+page&summaryOnly=true&completedAfterMs=1777766430000',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('passes the opaque history cursor in the query and preserves replacement page metadata', async () => {
    const page = { runs: [], nextCursor: 'fresh', revision: 2, revisionToken: 'sqlite:new', reset: true }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(page))
    await expect(tasksApi.getTaskRuns('task', { limit: 100, cursor: 'a /+?=', summaryOnly: true })).resolves.toEqual(page)
    const [url, options] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe(getDefaultBaseUrl() + '/api/scheduled-tasks/task/runs?limit=100&cursor=a+%2F%2B%3F%3D&summaryOnly=true')
    expect(options?.method).toBe('GET')
  })

  it('forwards history cancellation to the GET without serializing the signal', async () => {
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) =>
      new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      }),
    )
    const read = tasksApi.getTaskRuns('task', { limit: 100, summaryOnly: true, signal: controller.signal })
    controller.abort()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    const [url, options] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe(getDefaultBaseUrl() + '/api/scheduled-tasks/task/runs?limit=100&summaryOnly=true')
    expect(options?.method).toBe('GET')
    expect(options?.signal?.aborted).toBe(true)
  })
})
