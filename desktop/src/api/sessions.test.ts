import { afterEach, describe, expect, it, vi } from 'vitest'
import { setApiConnection, setBaseUrl } from './client'
import { sessionsApi, type CreateSessionRequest, type SidebarTeamReview } from './sessions'

describe('sessionsApi', () => {
  const requestId = '11111111-1111-4111-8111-111111111111'

  afterEach(() => {
    setBaseUrl('http://127.0.0.1:3456')
    vi.restoreAllMocks()
  })

  it('scopes prompt, optimization, pin and exclusive byte page requests to their URL and body contracts', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    const signal = new AbortController().signal
    await sessionsApi.optimizeDraft(null, 'draft', signal, { providerId: 'antigravity-acp', modelId: 'fixture-model' })
    await sessionsApi.optimizeDraft('s-1', 'text', signal, { providerId: 'ignored' })
    await sessionsApi.appendPrompt({ sessionId: 's-1', display: 'hello' })
    await sessionsApi.promptHistory({ sessionId: 's-1', project: '/work #1', projectRoot: '/work' }, signal)
    await sessionsApi.pinSession('s-1', true)
    await sessionsApi.backgroundOutput('s-1', 'bash-2', signal, 42)
    expect(fetchMock.mock.calls.map(([url, init]) => [
      init?.method, String(url).replace('http://127.0.0.1:3456', ''),
      typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    ])).toEqual([
      ['POST', '/api/sessions/optimize-draft', { text: 'draft', providerId: 'antigravity-acp', modelId: 'fixture-model' }],
      ['POST', '/api/sessions/s-1/optimize-draft', { text: 'text' }],
      ['POST', '/api/sessions/prompt-history', { sessionId: 's-1', display: 'hello' }],
      ['GET', '/api/sessions/prompt-history?limit=100&project=%2Fwork+%231&projectRoot=%2Fwork&sessionId=s-1', null],
      ['POST', '/api/desktop-ui/preferences/sidebar/pin', { sessionId: 's-1', pinned: true }],
      ['GET', '/api/sessions/s-1/background-tasks/bash-2/output?before=42', null],
    ])
  })

  it('keeps legacy create bodies and sends the same launch to recover-create without a recovery flag', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ sessionId: 'existing' }))
    const launch: CreateSessionRequest = {
      workDir: '/work',
      repository: { branch: 'feature/one', worktree: true },
      agentProfile: 'standard',
      expertise: { version: 1, ids: ['research'] },
      permissionMode: 'acceptEdits',
      requestId,
    }
    await sessionsApi.create()
    await sessionsApi.create('/work')
    await sessionsApi.create(launch)
    await expect(sessionsApi.create({ ...launch, recoverOnly: true })).resolves.toEqual({ sessionId: 'existing' })
    const createUrl = 'http://127.0.0.1:3456/api/sessions'
    expect(request.mock.calls.map(([url, init]) => [init?.method, url, JSON.parse(String(init?.body))])).toEqual([
      ['POST', createUrl, {}],
      ['POST', createUrl, { workDir: '/work' }],
      ['POST', createUrl, launch],
      ['POST', createUrl + '/recover-create', launch],
    ])
  })

  it.each([undefined, '', '  '])('rejects recover-create with requestId %j before sending a request', async id => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    await expect(sessionsApi.create({ requestId: id, recoverOnly: true })).rejects.toMatchObject({
      name: 'ApiError', status: 400, body: { error: 'BAD_REQUEST' },
    })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([401, 403, 404, 405, 409])('preserves recover-create status %i without retrying or creating', async status => {
    const body = { message: 'Recovery refused' }
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(body, { status }))
    await expect(sessionsApi.create({ requestId, recoverOnly: true })).rejects.toMatchObject({ status, body })
    const sessions = request.mock.calls.filter(([url]) => String(url).includes('/api/sessions'))
    expect(sessions.map(([url, init]) => [init?.method, url])).toEqual([
      ['POST', 'http://127.0.0.1:3456/api/sessions/recover-create'],
    ])
  })

  it.each([{}, { sessionId: '  ' }, { sessionId: 1 }])('rejects an unconfirmed creation receipt %j without replay', async body => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(body))
    await expect(sessionsApi.create({ requestId })).rejects.toThrow()
    await expect(sessionsApi.create({ requestId, recoverOnly: true })).rejects.toThrow()
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/sessions', '/api/sessions/recover-create',
    ])
  })

  it.each([200, 204])('rejects an empty %i response for a first create and a subsequent recovery', async status => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status }))
    await expect(sessionsApi.create({ requestId })).rejects.toThrow()
    await expect(sessionsApi.create({ requestId, recoverOnly: true })).rejects.toThrow()
    const writes = request.mock.calls.filter(([url]) => String(url).includes('/api/sessions'))
    expect(writes.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/sessions', '/api/sessions/recover-create',
    ])
  })

  it.each([200, 409])('aborts a late %i recovery receipt after reauthorization at the same address', async status => {
    let complete!: (response: Response) => void
    const delayed = new Promise<Response>(resolve => { complete = resolve })
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed)
    const url = 'http://127.0.0.1:3456'
    try {
      setApiConnection(url, 'fixture-a')
      const pending = sessionsApi.create({ requestId, recoverOnly: true })
      setApiConnection(url, 'fixture-b')
      complete(Response.json({ sessionId: 'previous' }, { status }))
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(request).toHaveBeenCalledOnce()
      expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    } finally {
      setApiConnection(url, null)
    }
  })

  it.each([401, 403, 404, 405, 409])('never falls back to an explicit delete on a %i placeholder response', async status => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}, { status }))
    await expect(sessionsApi.discardPlaceholder('placeholder')).rejects.toMatchObject({ status })
    const sessions = request.mock.calls.filter(([url]) => String(url).includes('/api/sessions/'))
    expect(sessions.map(([url, init]) => [init?.method, url])).toEqual([
      ['POST', 'http://127.0.0.1:3456/api/sessions/placeholder/discard-placeholder'],
    ])
  })

  it('requests the attention scope and treats old hosts as coarse live activity', async () => {
    const signal = new AbortController().signal
    const legacy = { sessions: [{ id: 's', activityState: 'waiting' }] }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(legacy))
      .mockResolvedValueOnce(Response.json({ ...legacy, scope: 'attention', version: 2 }))
    expect(await sessionsApi.getAttention(signal)).toEqual({
      version: 1, scope: 'attention', complete: false,
      sessions: [{ ...legacy.sessions[0], complete: false, decisions: [] }],
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3456/api/sessions/live-status?scope=attention')
    await expect(sessionsApi.getAttention(signal)).rejects.toThrow()
  })

  it('queries archived sessions separately and changes archive state without deleting history', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', {
      headers: { 'Content-Type': 'application/json' },
    }))
    await sessionsApi.list({ archived: true, limit: 50 })
    await sessionsApi.listProjectHistory({ projectRoot: '/workspace/repo', archived: true, limit: 50 })
    await sessionsApi.setArchived('session-1', true)
    await sessionsApi.setArchived('session-1', false)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3456/api/sessions?limit=50&archived=true')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:3456/api/sessions/project-history?projectRoot=%2Fworkspace%2Frepo&limit=50&archived=true')
    expect(fetchMock.mock.calls.slice(2).map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ['http://127.0.0.1:3456/api/sessions/session-1/archive', 'PATCH', '{"archived":true}'],
      ['http://127.0.0.1:3456/api/sessions/session-1/archive', 'PATCH', '{"archived":false}'],
    ])
  })

  it('lists a project history page without excluding sessions older than 30 days', async () => {
    const session = {
      id: 'old-session',
      title: 'Archived work',
      createdAt: '2020-01-01T00:00:00.000Z',
      modifiedAt: '2020-01-02T00:00:00.000Z',
      messageCount: 12,
      projectPath: '/workspace/older project',
      workDir: '/workspace/older project',
      workDirExists: true,
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      sessions: [session],
      total: 51,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await sessionsApi.list({ project: session.projectPath, limit: 25, offset: 50 })

    expect(result).toEqual({ sessions: [session], total: 51 })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:3456/api/sessions?project=%2Fworkspace%2Folder+project&limit=25&offset=50')
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('requests one bounded sidebar preview per project', async () => {
    const response = {
      sessions: [],
      projects: [{ projectRoot: '/workspace/repo', total: 42 }],
      total: 42,
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    expect(await sessionsApi.list({ view: 'sidebar', perProjectLimit: 6 })).toEqual(response)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:3456/api/sessions?view=sidebar&perProjectLimit=6',
    )
  })

  it('reads team reviews in the bounded sidebar response and accepts a legacy preview without them', async () => {
    const review: SidebarTeamReview = {
      sessionId: 'lead', planId: 'plan', incarnationId: 'run', revision: 3,
      session: {
        id: 'lead', title: 'Older lead', messageCount: 2, projectPath: '/repo',
        createdAt: '2026-01-01T00:00:00Z', modifiedAt: '2026-01-02T00:00:00Z',
        workDir: '/repo', workDirExists: true,
      },
    }
    const preview = { sessions: [], total: 7 }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...preview, teamReviews: [review] }))
      .mockResolvedValueOnce(Response.json(preview))
    const params = { view: 'sidebar', perProjectLimit: 6 } as const
    expect((await sessionsApi.list(params)).teamReviews).toEqual([review])
    expect(await sessionsApi.list(params)).toEqual(preview)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fetches one historical session summary without requesting its messages', async () => {
    const summary = {
      id: 'historical-session',
      title: 'Old conversation',
      runtimeProviderId: 'fixture-provider',
      runtimeModelId: 'fixture-model',
      permissionMode: 'plan',
      workspaceState: 'worktree_removed',
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(summary), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    expect(await sessionsApi.getSummary(summary.id)).toEqual(summary)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3456/api/sessions/historical-session/summary')
  })

  it('requests only status from the session inspector', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', {
      headers: { 'Content-Type': 'application/json' },
    }))

    await sessionsApi.getInspection('session-1', { statusOnly: true })

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3456/api/sessions/session-1/inspection?statusOnly=1')
  })

  it.each([
    [{ projectRoot: '/workspace/repo with spaces', limit: 50, cursor: 'opaque+/=' }, 'projectRoot=%2Fworkspace%2Frepo+with+spaces&limit=50&cursor=opaque%2B%2F%3D'],
    [{ projectRoot: '/workspace/repo', limit: 50, beforeModifiedAt: '2026-08-01T00:00:00.000Z', beforeId: 'boundary-id' }, 'projectRoot=%2Fworkspace%2Frepo&limit=50&beforeModifiedAt=2026-08-01T00%3A00%3A00.000Z&beforeId=boundary-id'],
  ])('requests logical project history with an opaque cursor or initial boundary', async (params, expectedQuery) => {
    const page = { sessions: [], nextCursor: 'next-page' }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(page), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    expect(await sessionsApi.listProjectHistory(params)).toEqual(page)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:3456/api/sessions/project-history?${expectedQuery}`)
  })

  it.each(['list', 'summary', 'project'] as const)('cancels an in-flight history %s request when the caller aborts', async (resource) => {
    const controller = new AbortController()
    let requestSignal: AbortSignal | null | undefined
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_url, init) => {
      requestSignal = init?.signal
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve
        requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), { once: true })
      })
    })
    const options = { signal: controller.signal }
    const request = (resource === 'list'
      ? sessionsApi.list({ project: '/workspace/repo', limit: 25, offset: 25 }, options)
      : resource === 'summary'
        ? sessionsApi.getSummary('historical-session', options)
        : sessionsApi.listProjectHistory({ projectRoot: '/workspace/repo', limit: 50 }, options)).catch(error => error)

    try {
      expect(requestSignal?.aborted).toBe(false)
      controller.abort()

      expect(requestSignal?.aborted).toBe(true)
      await expect(request).resolves.toMatchObject({ name: 'AbortError' })
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      resolveFetch(new Response(JSON.stringify({ sessions: [], total: 0 })))
      await request
    }
  })

  it.each(['create', 'recover-create', 'branch', 'preview', 'rewind'])('drops a late %s result after switching hosts and back', async operation => {
    let complete!: (response: Response) => void
    const delayed = new Promise<Response>(resolve => { complete = resolve })
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed)
    const run = () => {
      if (operation === 'create') return sessionsApi.create('/work')
      if (operation === 'recover-create') return sessionsApi.create({ requestId, recoverOnly: true })
      if (operation === 'branch') return sessionsApi.branch('same-session', { targetMessageId: 'question' })
      return sessionsApi.rewind('same-session', { targetUserMessageId: 'question', dryRun: operation === 'preview' })
    }
    setBaseUrl('http://127.0.0.1:49237')
    const pending = run()
    const signal = request.mock.calls[0]![1]?.signal
    setBaseUrl('http://127.0.0.1:49238')
    setBaseUrl('http://127.0.0.1:49237')
    complete(Response.json({ sessionId: 'old-host', previewToken: 'stale' }))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal?.aborted).toBe(true)
    expect(request).toHaveBeenCalledOnce()
    request.mockResolvedValueOnce(Response.json({ sessionId: 'new-host' }))
    await expect(run()).resolves.toMatchObject({ sessionId: 'new-host' })
  })

  it('posts branch requests to the session branch endpoint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      sessionId: 'branch-session',
      title: 'Branch',
      workDir: '/workspace/repo',
      sourceSessionId: 'source-session',
      targetMessageId: 'message-1',
    }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    }))

    setBaseUrl('http://127.0.0.1:49237')
    const result = await sessionsApi.branch('source-session', {
      targetMessageId: 'message-1',
      title: 'Branch',
    })

    expect(result.sessionId).toBe('branch-session')
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:49237/api/sessions/source-session/branch')
    expect(init).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        targetMessageId: 'message-1',
        title: 'Branch',
      }),
    })
  })

  it('deduplicates concurrent Git info requests for the same session', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    let resolveFetch!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => {
      resolveFetch = resolve
    }))

    const first = sessionsApi.getGitInfo('session-1')
    const second = sessionsApi.getGitInfo('session-1')

    expect(fetchMock).toHaveBeenCalledOnce()
    resolveFetch(new Response(JSON.stringify({
      branch: 'main',
      repoName: 'repo',
      workDir: '/repo',
      changedFiles: 0,
      worktree: null,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toEqual(secondResult)

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      branch: 'main',
      repoName: 'repo',
      workDir: '/repo',
      changedFiles: 1,
      worktree: null,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    await sessionsApi.getGitInfo('session-1')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fetches a single trace call from the call detail endpoint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      call: { id: 'call-1', sessionId: 'session-1' },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await sessionsApi.getTraceCall('session-1', 'call-1')

    expect(result.call.id).toBe('call-1')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:3456/api/sessions/session-1/trace/calls/call-1')
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('reads pet activity without opening a websocket session', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      state: 'thinking',
      activityState: 'waiting',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await sessionsApi.getChatStatus('session-1')

    expect(result.state).toBe('thinking')
    expect(result.activityState).toBe('waiting')
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:3456/api/sessions/session-1/chat/status')
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('searches the session workspace with an encoded query', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      state: 'ok',
      query: 'Mental Health Controller',
      truncated: false,
      entries: [],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await sessionsApi.searchWorkspace('session-1', 'Mental Health Controller')

    expect(result.query).toBe('Mental Health Controller')
    expect(result.truncated).toBe(false)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:3456/api/sessions/session-1/workspace/search?query=Mental+Health+Controller')
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('downloads a workspace document as a blob from the raw route with an encoded path', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(bytes, {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' },
    }))

    const blob = await sessionsApi.getWorkspaceRaw('session-1', 'docs/论文 final.pdf')

    expect(blob.size).toBe(bytes.byteLength)
    expect(blob.type).toBe('application/pdf')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:3456/api/sessions/session-1/workspace/raw?path=docs%2F%E8%AE%BA%E6%96%87+final.pdf')
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('surfaces a refused document download as an API error instead of a blob', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('too large', { status: 413 }))

    await expect(sessionsApi.getWorkspaceRaw('session-1', 'big.docx')).rejects.toMatchObject({ status: 413 })
  })

  describe('document download timing', () => {
    // A hung transfer must be cut off, but a whole file over a remote link is
    // far slower than the JSON the default two-minute limit is sized for.
    function hangingFetch() {
      const seen: { signal?: AbortSignal } = {}
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        seen.signal = init?.signal ?? undefined
        seen.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }))
      return seen
    }

    // What the promise rejected with, without leaving an unawaited assertion behind.
    const settle = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

    afterEach(() => {
      vi.useRealTimers()
    })

    it('allows ten minutes rather than the default request timeout', async () => {
      vi.useFakeTimers()
      const seen = hangingFetch()

      const settled = settle(sessionsApi.getWorkspaceRaw('session-1', 'a.pdf'))
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(seen.signal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(seen.signal?.aborted).toBe(true)
      expect(await settled).toMatchObject({ name: 'AbortError' })
    })

    it('stops as soon as the caller cancels', async () => {
      const seen = hangingFetch()
      const caller = new AbortController()

      const settled = settle(sessionsApi.getWorkspaceRaw('session-1', 'a.pdf', caller.signal))
      expect(seen.signal?.aborted).toBe(false)

      caller.abort()
      expect(seen.signal?.aborted).toBe(true)
      expect(await settled).toMatchObject({ name: 'AbortError' })
    })
  })

  it('preserves optional local index progress from session list responses', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      sessions: [],
      total: 0,
      index: {
        mode: 'on',
        state: 'building',
        discovered: 12,
        indexed: 4,
        degradedSources: 0,
        databaseBytes: 4096,
        walBytes: 0,
        lastUpdatedAt: '2026-07-15T00:00:00.000Z',
        lastErrorCode: null,
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await sessionsApi.list()

    expect(result.index).toMatchObject({
      mode: 'on',
      state: 'building',
      discovered: 12,
      indexed: 4,
    })
  })
})

describe('full session history assembly', () => {
  afterEach(() => vi.restoreAllMocks())

  const page = (id: string, cursor: string | null, extra = {}) => ({
    messages: [{ id, type: 'assistant', content: id }],
    taskNotifications: [{ taskId: id }],
    page: {
      nextCursor: cursor,
      hasMore: cursor !== null,
      historyComplete: false,
      sourceVersion: 'fixture-version',
      scannedBytes: 10,
      omittedOversizedEntries: 0,
      ...extra,
    },
  })
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

  it('joins every raw page chronologically before returning and clears transport cursors', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('result', 'middle')))
      .mockResolvedValueOnce(response(page('call', 'oldest', { previousCursor: 'newer' })))
      .mockResolvedValueOnce(response(page('user', null, { previousCursor: 'middle' })))
    const result = await sessionsApi.getFullHistory('fixture')
    expect(result.messages.map(message => message.id)).toEqual(['user', 'call', 'result'])
    expect(result.taskNotifications?.map(notice => notice.taskId)).toEqual(['user', 'call', 'result'])
    expect(result.page).toMatchObject({ nextCursor: null, hasMore: false, historyComplete: true, scannedBytes: 30 })
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://127.0.0.1:3456/api/sessions/fixture/messages?mode=full',
      'http://127.0.0.1:3456/api/sessions/fixture/messages?cursor=middle&batch=1',
      'http://127.0.0.1:3456/api/sessions/fixture/messages?cursor=oldest&batch=1',
    ])
  })

  it('discards a late response after changing hosts and retries from the newest page', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'opaque+/=')))
      .mockImplementationOnce(async () => {
        setBaseUrl('http://127.0.0.1:3457')
        setBaseUrl('http://127.0.0.1:3456')
        return response(page('stale', null))
      })
      .mockResolvedValueOnce(response(page('fresh', null, { historyComplete: true })))
    await expect(sessionsApi.getFullHistory('fixture', { signal: new AbortController().signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock.mock.calls[1]?.[0]).toContain('cursor=opaque%2B%2F%3D&batch=1')
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect((await sessionsApi.getFullHistory('fixture')).messages.map(row => row.id)).toEqual(['fresh'])
    expect(fetchMock.mock.calls[2]?.[0]).toContain('messages?mode=full')
  })

  it('keeps the single-request fast path', async () => {
    const original = page('all', null, { historyComplete: true })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(original))
    expect(await sessionsApi.getFullHistory('fixture')).toEqual(original)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not treat a missing continuation cursor as a complete export', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older')))
      .mockResolvedValueOnce(response(page('old', null, { hasMore: true })))
    await expect(sessionsApi.getFullHistory('fixture')).rejects.toThrow('cursor did not advance')
  })

  it('times out one reader independently and restarts it without reusing a partial transcript', async () => {
    vi.useFakeTimers()
    try {
      let starts = 0
      const requests: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const target = new URL(String(url))
        if (target.pathname === '/api/diagnostics/events') return new Response(null, { status: 204 })
        requests.push(target.search)
        if (target.searchParams.has('mode')) {
          starts++
          return response(page('new-' + starts, starts === 1 ? 'stalled' : 'older'))
        }
        if (target.searchParams.get('cursor') === 'stalled') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
          })
        }
        return response(page('old', null))
      })
      const first = sessionsApi.getFullHistory('fixture', { timeout: 1000 }).catch(error => error)
      const second = await sessionsApi.getFullHistory('fixture')
      expect(second.messages.map(row => row.id)).toEqual(['old', 'new-2'])
      await vi.advanceTimersByTimeAsync(1000)
      expect(await first).toMatchObject({ message: 'Request timed out after 1s' })
      const retry = await sessionsApi.getFullHistory('fixture')
      expect(retry.messages.map(row => row.id)).toEqual(['old', 'new-3'])
      expect(requests.slice(-2)).toEqual(['?mode=full', '?cursor=older&batch=1'])
      expect(requests).toHaveLength(6)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [{ omittedOversizedEntries: 2 }, { omittedOversizedEntries: 3 }, 5, false],
    [{}, { contentTruncated: true }, 0, true],
  ])('retains incomplete-content evidence after exhausting cursors', async (newestExtra, oldestExtra, omitted, truncated) => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older', newestExtra)))
      .mockResolvedValueOnce(response(page('old', null, oldestExtra)))
    expect((await sessionsApi.getFullHistory('fixture')).page).toMatchObject({
      hasMore: false, historyComplete: false, omittedOversizedEntries: omitted, contentTruncated: truncated,
    })
  })

  it('rejects a changed source instead of returning a mixed transcript', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older')))
      .mockResolvedValueOnce(response(page('old', null, { sourceVersion: 'changed' })))
    await expect(sessionsApi.getFullHistory('fixture')).rejects.toThrow('Session history changed')
  })

  it('rejects a cursor cycle instead of looping forever', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older')))
      .mockResolvedValueOnce(response(page('old', 'older')))
    await expect(sessionsApi.getFullHistory('fixture')).rejects.toThrow('cursor did not advance')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects a failed continuation without exposing its successfully loaded tail', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older')))
      .mockResolvedValueOnce(response({ error: 'HISTORY_CHANGED', message: 'Rewritten' }, 409))
    await expect(sessionsApi.getFullHistory('fixture')).rejects.toThrow()
  })

  it('forwards cancellation into an in-flight continuation', async () => {
    const controller = new AbortController()
    let continuationStarted!: () => void
    const started = new Promise<void>(resolve => { continuationStarted = resolve })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(page('new', 'older')))
      .mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        expect(init?.signal).toBeDefined()
        init?.signal?.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        continuationStarted()
      }))
    const request = sessionsApi.getFullHistory('fixture', { signal: controller.signal })
    await started
    controller.abort()
    await expect(request).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('honors cancellation before starting a continuation', async () => {
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      controller.abort()
      return response(page('new', 'older'))
    })
    await expect(sessionsApi.getFullHistory('fixture', { signal: controller.signal })).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
