import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'
import { encodeWav } from '../features/voiceInput/wav'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
const localDevice = { name: 'Fixture phone', projectRoot: '/private/project' }
const outbound: WorkspaceRequest[] = []
const port = {
  postMessage(data: string) {
    outbound.push(JSON.parse(data))
  },
}

// WorkspaceAssets forwards the native message port as a source-less event.
function receive(event: WorkspaceEvent) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
}

function takeId(expected: 'request' | 'connect') {
  const message = outbound.shift()
  if (message?.type !== 'request' && message?.type !== 'connect') {
    throw new Error('Expected a native ' + expected + ', got ' + message?.type)
  }
  expect(message.type).toBe(expected)
  return message.id
}

// A device switch replaces the entire WebView, including its module singletons.
async function loadRenderer() {
  vi.resetModules()
  const workspace = await import('./phoneWorkspace')
  const client = await import('../api/client')
  const runtime = await import('./desktopRuntime')
  const { voiceApi } = await import('../api/voice')
  const { wsManager } = await import('../api/websocket')
  return { ...workspace, ...client, ...runtime, voiceApi, wsManager }
}

let renderer: Awaited<ReturnType<typeof loadRenderer>>

async function start(device: { name: string; projectRoot?: string; remote?: boolean; voice?: boolean } = localDevice) {
  const started = renderer.initializePhoneWorkspace()
  expect(outbound.shift()).toEqual({ type: 'hello' })
  receive({ type: 'welcome', ...device })
  await started
  return renderer.getPhoneWorkspace()!
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubEnv('MODE', 'phone-workspace')
  vi.stubGlobal('AgentMates', port)
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  const browserSocket = vi.fn(() => { throw new Error('Unexpected browser socket') })
  vi.stubGlobal('WebSocket', Object.assign(browserSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))
  renderer = await loadRenderer()
})

afterEach(() => {
  try {
    renderer.wsManager.disconnectAll()
    window.dispatchEvent(new Event('pagehide'))
    expect(fetch).not.toHaveBeenCalled()
    expect(WebSocket).not.toHaveBeenCalled()
  } finally {
    outbound.length = 0
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.resetModules()
  }
})

describe('phone workspace bootstrap', () => {
  it('ignores a port in ordinary browser mode', async () => {
    vi.stubEnv('MODE', 'test')
    await renderer.initializePhoneWorkspace()
    expect(renderer.getPhoneWorkspace()).toBeNull()
    expect(outbound).toEqual([])
  })

  it('requires the Android host in the packaged renderer', async () => {
    vi.stubGlobal('AgentMates', undefined)
    await expect(renderer.initializePhoneWorkspace()).rejects.toThrow('Missing Android workspace host')
    expect(renderer.getPhoneWorkspace()).toBeNull()
    await expect(renderer.initializeDesktopServerUrl()).rejects.toThrow('Android workspace unavailable')
    await expect(renderer.api.get('/api/models')).rejects.toThrow('Android workspace unavailable')
    await expect(renderer.apiGetBlob('/api/image')).rejects.toThrow('Android workspace unavailable')
    expect(() => renderer.wsManager.connect(sessionId)).toThrow('Android workspace unavailable')
    await renderer.rawRecordDiagnosticEvent({ type: 'error', summary: 'Startup failure' })
  })

  it('hands the desktop provider link to the native host instead of a second WebView window', async () => {
    await start()
    const { browserHost } = await import('./desktopHost/browserHost')
    const popup = vi.spyOn(window, 'open').mockReturnValue(null)
    await browserHost.shell.open('https://example.org/keys')
    expect(outbound).toEqual([{ type: 'external', url: 'https://example.org/keys' }])
    expect(popup).not.toHaveBeenCalled()
  })

  it('restores a detached draft without re-sending file data on each keystroke', async () => {
    const composer = { input: 'draft', mentions: [], workDir: '/private/project', team: false }
    const attachments = [{ name: 'file.md', id: '1', type: 'file' as const, data: 'data:text/plain;base64,YQ==' }]
    const started = renderer.initializePhoneWorkspace()
    expect(outbound.shift()).toEqual({ type: 'hello' })
    receive({ type: 'welcome', ...localDevice, composer: JSON.stringify(composer), attachments: JSON.stringify(attachments) })
    await started
    const workspace = renderer.getPhoneWorkspace()!
    expect(workspace.newDraft).toEqual({ ...composer, attachments })
    expect(outbound).toEqual([])
    workspace.saveNewDraft({ ...workspace.newDraft!, input: 'draft 2' })
    workspace.saveNewDraft({ ...workspace.newDraft!, attachments: [] })
    workspace.saveNewDraft()
    const edited = JSON.stringify({ ...composer, input: 'draft 2' })
    expect(outbound).toEqual([
      { type: 'draft', composer: edited },
      { type: 'draft', composer: edited, attachments: '[]' },
      { type: 'draft', composer: null },
    ])
  })

  it.each([
    ['composer', '{'],
    ['composer', 'null'],
    ['attachments', '{'],
    ['attachments', '{}'],
  ] as const)('rejects a broken welcome draft (%s = %s) before connecting', async (field, value) => {
    const rejected = vi.fn()
    void renderer.initializePhoneWorkspace().catch(rejected)
    const workspace = renderer.getPhoneWorkspace()!
    const previous = { input: 'keep me', workDir: '/private/project', team: true, attachments: [] }
    workspace.newDraft = previous
    const draft = { composer: JSON.stringify({ input: 'replacement', workDir: '/repo', team: false }), attachments: '[]' }
    draft[field] = value
    receive({ type: 'welcome', name: 'Computer', remote: true, voice: true, ...draft })

    // Flush promise callbacks without advancing to the handshake timeout.
    await vi.advanceTimersByTimeAsync(0)
    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
    expect(vi.getTimerCount()).toBe(0)
    expect(workspace).toMatchObject({ connected: false, name: '', remote: false, voice: false })
    expect(workspace.newDraft).toBe(previous)
    expect(renderer.getPhoneTransport).toThrow('Android workspace unavailable')

    workspace.startup('failed')
    receive({ type: 'welcome', ...localDevice, composer: JSON.stringify({ input: 'late' }) })
    expect(workspace.connected).toBe(false)
    expect(workspace.projectRoot).toBeUndefined()
    expect(workspace.newDraft).toBe(previous)
    expect(outbound).toEqual([{ type: 'hello' }, { type: 'failed' }])
  })

  it('preserves unknown draft fields when the welcome omits attachments', async () => {
    const composer = { input: 'draft', workDir: '/private/project', team: false, extra: { version: 2 } }
    const started = renderer.initializePhoneWorkspace()
    receive({ type: 'welcome', ...localDevice, composer: JSON.stringify(composer) })
    await started
    expect(renderer.getPhoneWorkspace()?.newDraft).toEqual({ ...composer, attachments: [] })
    expect(outbound).toEqual([{ type: 'hello' }])
  })

  it('waits for a native welcome and ignores unrelated page messages', async () => {
    const ready = vi.fn()
    const started = renderer.initializePhoneWorkspace().then(ready)
    const concurrent = renderer.initializePhoneWorkspace()
    expect(outbound).toEqual([{ type: 'hello' }])
    const wrongDevice = { type: 'welcome', name: 'Wrong device' }
    window.dispatchEvent(new MessageEvent('message', { source: window, data: JSON.stringify(wrongDevice) }))
    for (const data of [wrongDevice, '{', 'null', '{"type":"unknown"}', '{"type":"welcome","name":{}}',
      '{"type":"welcome","name":"Wrong device","projectRoot":42}', '{"type":"welcome","name":"Wrong device","remote":"true"}']) {
      window.dispatchEvent(new MessageEvent('message', { data }))
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(ready).not.toHaveBeenCalled()
    expect(renderer.getPhoneWorkspace()?.name).not.toBe(wrongDevice.name)
    receive({ type: 'welcome', ...localDevice })
    await Promise.all([started, concurrent])
    receive({ type: 'welcome', name: 'Another device' })
    expect(renderer.getPhoneWorkspace()).toMatchObject(localDevice)
    expect(renderer.getPhoneWorkspace()?.remote).toBe(false)
    expect(renderer.getPhoneWorkspace()?.newDraft).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports a missing reply as a startup failure and stops at the handshake', async () => {
    const timedOut = expect(renderer.initializePhoneWorkspace()).rejects.toThrow('Android workspace did not respond')
    await vi.advanceTimersByTimeAsync(10_000)
    await timedOut
    receive({ type: 'welcome', ...localDevice })
    expect(renderer.getPhoneWorkspace()?.name).toBe('')
    renderer.getPhoneWorkspace()!.startup('failed')
    expect(outbound).toEqual([{ type: 'hello' }, { type: 'failed' }])
  })

  it('uses only the asset origin and clears prior credentials before signaling server readiness', async () => {
    const phone = await start()
    const original = { url: window.location.href, state: window.history.state }
    const storage = window.localStorage
    const { H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY } = renderer
    storage.setItem(H5_SERVER_URL_STORAGE_KEY, 'https://old.example')
    storage.setItem(H5_TOKEN_STORAGE_KEY, 'fixture-legacy-token')
    try {
      window.history.replaceState(null, '', '/?serverUrl=https://query.example&h5Token=fixture-query')
      renderer.setBaseUrl('https://previous.example')
      renderer.setAuthToken('fixture-previous')
      const ready = renderer.whenDesktopServerReady()
      const reads = vi.spyOn(Storage.prototype, 'getItem')
      await expect(renderer.initializeDesktopServerUrl()).resolves.toBe(window.location.origin)
      await ready
      expect(renderer.getServerBaseUrl()).toBe(window.location.origin)
      expect(renderer.getAuthToken()).toBeNull()
      expect(renderer.readStoredH5Connection()).toEqual({ serverUrl: null, token: null })
      await expect(renderer.saveAndVerifyH5Connection('https://other.example', 'fixture')).rejects.toThrow()
      renderer.clearStoredH5Connection()
      expect(reads).not.toHaveBeenCalledWith(H5_TOKEN_STORAGE_KEY)
      expect(reads).not.toHaveBeenCalledWith(H5_SERVER_URL_STORAGE_KEY)
      expect(storage.getItem(H5_TOKEN_STORAGE_KEY)).toBe('fixture-legacy-token')
      phone.startup('ready')
      expect(outbound).toEqual([{ type: 'ready' }])
    } finally {
      storage.removeItem(H5_SERVER_URL_STORAGE_KEY)
      storage.removeItem(H5_TOKEN_STORAGE_KEY)
      window.history.replaceState(original.state, '', original.url)
    }
  })

  it('hands off navigation and back requests once, including after switching to a new device', async () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    const phone = await start()
    phone.openFiles(sessionId)
    phone.navigate('settings')
    phone.navigate('dashboard')
    phone.setBackEnabled(true)
    receive({ type: 'back' })
    expect(back).toHaveBeenCalledOnce()
    phone.setBackEnabled(false)
    phone.navigate('hosts')
    expect(outbound.splice(0)).toEqual([
      { type: 'files', sessionId },
      { type: 'navigate', page: 'settings' },
      { type: 'navigate', page: 'dashboard' },
      { type: 'backEnabled', enabled: true },
      { type: 'backEnabled', enabled: false },
      { type: 'navigate', page: 'hosts' },
    ])

    window.dispatchEvent(new Event('pagehide'))
    receive({ type: 'back' })
    expect(back).toHaveBeenCalledOnce()
    renderer = await loadRenderer()
    const remote = await start({ name: 'Remote computer', remote: true })
    expect(remote.name).toBe('Remote computer')
    expect(remote.remote).toBe(true)
    expect(remote.projectRoot).toBeUndefined()
    expect(phone.name).toBe(localDevice.name)
    receive({ type: 'back' })
    expect(back).toHaveBeenCalledTimes(2)
    remote.navigate('phone')
    expect(outbound).toEqual([{ type: 'navigate', page: 'phone' }])
  })

  it('delivers native settings actions only to the current desktop menu listener', async () => {
    await start()
    const { browserHost } = await import('./desktopHost/browserHost')
    const navigate = vi.fn()
    const stop = await browserHost.window.onNativeMenuNavigate(navigate)
    receive({ type: 'settings', tab: 'providers' })
    receive({ type: 'settings', tab: 'general' })
    receive({ type: 'settings', tab: 'quota' } as unknown as WorkspaceEvent)
    stop()
    receive({ type: 'settings', tab: 'providers' })
    expect(navigate.mock.calls).toEqual([['providers'], ['settings']])
    expect(outbound).toEqual([])
  })
})

describe('native file handoff', () => {
  async function files(workDir: string) {
    const { useWorkspaceContentStore } = await import('../stores/workspaceContentStore')
    useWorkspaceContentStore.setState({ statusBySession: {
      [sessionId]: { state: 'not_git_repo', workDir, repoName: null, branch: null, isGitRepo: false, changedFiles: [] },
    } })
    const { openPreviewLink } = await import('./openPreviewLink')
    return openPreviewLink
  }

  it('uses the session project instead of the global phone root, decoding only authored hrefs', async () => {
    await start()
    const open = await files('/private/project/notes')
    expect(open('file:///private/project/notes/tasks.md#L3', sessionId)).toBe(true)
    open('./docs/My%20Notes.md:12', sessionId)
    open({ path: 'docs/literal%20name.md' }, sessionId)
    open('index.html', sessionId)
    open('source.zip', sessionId)
    expect(outbound).toEqual(['tasks.md', 'docs/My Notes.md', 'docs/literal%20name.md', 'index.html', 'source.zip']
      .map(path => ({ type: 'file', sessionId, path })))
  })

  it('uses Windows workdir boundaries for paired paths and stops on page retirement', async () => {
    await start({ name: 'Computer', remote: true })
    const open = await files('C:/Work/Repo/')
    open('c:\\work\\repo\\docs\\tasks.md:5', sessionId)
    open('C:/Work/Repo-other/tasks.md', sessionId)
    open('D:/work/repo/tasks.md', sessionId)
    window.dispatchEvent(new Event('pagehide'))
    open('tasks.md', sessionId)
    expect(outbound).toEqual([{ type: 'file', sessionId, path: 'docs/tasks.md' }])
  })

  it('rejects another project, missing session scope and traversal before a file lookup or target discovery', async () => {
    await start()
    const open = await files('/private/project/notes')
    const { buildOpenWithMenuItemsForHref } = await import('./openWithMenuItems')
    const { useOpenTargetStore } = await import('../stores/openTargetStore')
    const targets = vi.spyOn(useOpenTargetStore.getState(), 'getTargetsForPath').mockResolvedValue([])
    for (const path of ['../outside.md', '%2e%2e/outside.md', 'src/../../outside.md', '/private/project/tasks.md',
      '/private/project/notes2/tasks.md', 'file://other/private/project/notes/tasks.md', '~/notes/tasks.md']) {
      open(path, sessionId)
      expect(await buildOpenWithMenuItemsForHref(path, { sessionId, t: key => key })).toEqual([])
    }
    open('tasks.md', '../other')
    open('/private/project/notes/tasks.md', '12345678-1234-1234-1234-123456789012')
    await Promise.resolve()
    expect(targets).not.toHaveBeenCalled()
    expect(outbound).toEqual([])
  })
})

describe('paired voice input over the native port', () => {
  const options = { providerId: 'sensevoice-local', language: 'zh' } as const
  const wav = encodeWav(Float32Array.of(-1, 0.5, 1))

  it('forwards the WAV through the same port as the catalog, with neither browser fetch nor browser credentials', async () => {
    vi.useRealTimers()
    await start({ name: 'LAN computer', voice: true })
    await renderer.initializeDesktopServerUrl()
    expect(renderer.isDesktopRuntime()).toBe(false)
    expect(renderer.getAuthToken()).toBeNull()
    const catalog = renderer.voiceApi.catalog()
    expect(outbound[0]).toMatchObject({ method: 'GET', path: '/api/voice/catalog' })
    receive({ type: 'response', id: takeId('request'), status: 200, body: { supported: true } })
    await expect(catalog).resolves.toEqual({ supported: true })

    const result = renderer.voiceApi.transcribe(wav, options)
    await vi.waitFor(() => expect(outbound).toHaveLength(1))
    expect(outbound[0]).toEqual({
      type: 'request', id: expect.any(Number), method: 'POST', path: '/api/voice/transcribe',
      body: { ...options, wavBase64: 'UklGRioAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQYAAAAAgABA/38=' },
    })
    receive({ type: 'response', id: takeId('request'), status: 200, body: { text: 'hello' } })
    await expect(result).resolves.toEqual({ text: 'hello' })
  })

  it('aborts only the active upload and ignores a late success without retrying it', async () => {
    vi.useRealTimers()
    await start({ name: 'Remote', remote: true, voice: true })
    const controller = new AbortController()
    const result = renderer.voiceApi.transcribe(wav, { ...options, signal: controller.signal })
    await vi.waitFor(() => expect(outbound).toHaveLength(1))
    const id = takeId('request')
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    receive({ type: 'response', id, status: 200, body: { text: 'late' } })
    expect(outbound.splice(0)).toEqual([{ type: 'cancel', id }])

    const failed = renderer.voiceApi.transcribe(wav, options)
    await vi.waitFor(() => expect(outbound).toHaveLength(1))
    receive({ type: 'response', id: takeId('request'), status: 409, body: { error: 'voice/not-ready' } })
    await expect(failed).rejects.toMatchObject({ status: 409, body: { error: 'voice/not-ready' } })
    expect(outbound).toEqual([])
  })

  it('skips cancelled conversions and over-limit recordings before sending to Expo', async () => {
    await start({ name: 'LAN computer', voice: true })
    const caller = new AbortController()
    const pending = renderer.voiceApi.transcribe(wav, { ...options, signal: caller.signal })
    caller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(renderer.voiceApi.transcribe(wav, { ...options, signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    const oversized = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: 'audio/wav' })
    await expect(renderer.voiceApi.transcribe(oversized, options)).rejects.toMatchObject({ status: 400 })
    expect(outbound).toEqual([])
  })

  it.each([localDevice, { name: 'Older computer', remote: true }])('requires the voice capability for $name', async device => {
    await start(device)
    await expect(renderer.voiceApi.transcribe(wav, options)).rejects.toThrow()
    expect(outbound).toEqual([])
  })
})

describe('desktop API over the native port', () => {
  beforeEach(async () => {
    await start()
    await renderer.initializeDesktopServerUrl()
  })

  it('ignores malformed receipts and accepts a valid response only for the pending request', async () => {
    const models = renderer.api.get('/api/models')
    const id = takeId('request')
    for (const fields of [{ id: '1' }, { id: 0 }, { id: -1 }, { id: 1.5 }, { id, status: '200' }, { id, status: 600 }]) {
      const data = JSON.stringify({ type: 'response', status: 200, body: 'wrong', ...fields })
      window.dispatchEvent(new MessageEvent('message', { data }))
    }
    receive({ type: 'response', id, status: 200, body: { models: [] } })
    await expect(models).resolves.toEqual({ models: [] })
  })

  it('matches concurrent reads and writes by id, preserving query, payload and empty responses', async () => {
    const path = '/api/sessions?limit=5'
    const body = { workDir: '/private/project/笔记', permissionMode: 'default' }
    const sessions = renderer.api.get(path)
    const created = renderer.api.post('/api/sessions', body)
    const removed = renderer.api.delete('/api/sessions/' + sessionId)
    expect(outbound).toEqual([
      { type: 'request', id: expect.any(Number), method: 'GET', path },
      { type: 'request', id: expect.any(Number), method: 'POST', path: '/api/sessions', body },
      { type: 'request', id: expect.any(Number), method: 'DELETE', path: '/api/sessions/' + sessionId },
    ])
    const read = takeId('request')
    const write = takeId('request')
    const remove = takeId('request')
    expect(read).toBeLessThan(write)
    expect(write).toBeLessThan(remove)
    receive({ type: 'response', id: remove, status: 204 })
    receive({ type: 'response', id: write, status: 200, body: { sessionId } })
    receive({ type: 'response', id: read, status: 200, body: { sessions: [] } })
    await expect(Promise.all([sessions, created, removed])).resolves.toEqual([{ sessions: [] }, { sessionId }, undefined])
  })

  it('keeps a 204 body empty even if the port serializes the missing value as null', async () => {
    const response = renderer.getPhoneWorkspace()!.request('DELETE', '/api/sessions/' + sessionId, new AbortController().signal)
    receive({ type: 'response', id: takeId('request'), status: 204, body: null })
    const empty = await response
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
    expect(await empty.text()).toBe('')
  })

  it('preserves host API errors and never retries a failed mutation or exports diagnostics', async () => {
    const failure = { code: 'INVALID_MODEL', message: 'Model unavailable' }
    const update = renderer.api.put('/api/models/current', { model: 'fixture' })
    receive({ type: 'response', id: takeId('request'), status: 400, body: failure })
    await expect(update).rejects.toMatchObject({
      name: 'ApiError', status: 400, body: failure, message: failure.message,
    })

    const rename = renderer.api.patch('/api/sessions/' + sessionId, { title: 'New title' })
    receive({ type: 'response', id: takeId('request'), status: 0 })
    await expect(rename).rejects.toThrow('Host unavailable')
    await renderer.rawRecordDiagnosticEvent({ type: 'error', summary: 'Private fixture data' })
    expect(outbound).toEqual([])
  })

  it('skips already aborted calls and cancels only the in-flight request owned by the caller', async () => {
    const aborted = AbortSignal.abort()
    await expect(renderer.api.get('/api/models', { signal: aborted })).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound).toEqual([])

    const caller = new AbortController()
    const request = renderer.api.get('/api/models', { signal: caller.signal })
    const id = takeId('request')
    const next = new AbortController()
    const other = renderer.api.get('/api/models', { signal: next.signal })
    const otherId = takeId('request')
    const reason = new Error('Device changed')
    caller.abort(reason)
    await expect(request).rejects.toBe(reason)
    expect(outbound.splice(0)).toEqual([{ type: 'cancel', id }])
    receive({ type: 'response', id, status: 200, body: ['stale'] })
    receive({ type: 'response', id: otherId, status: 200, body: ['current'] })
    await expect(other).resolves.toEqual(['current'])
    next.abort()
    expect(outbound).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a timed-out mutation once and ignores late success', async () => {
    const result = renderer.api.post('/api/sessions', {}, { timeout: 2_000 })
    const id = takeId('request')
    const timeout = expect(result).rejects.toThrow('Request timed out after 2s')
    await vi.advanceTimersByTimeAsync(2_000)
    await timeout
    receive({ type: 'response', id, status: 200, body: { sessionId } })
    expect(outbound).toEqual([{ type: 'cancel', id }])
  })

  it('retires pending calls, subscriptions and reconnect timers when the device changes', async () => {
    const { wsManager, api } = renderer
    const pending = api.post('/api/sessions')
    const id = takeId('request')
    wsManager.connect(sessionId)
    const socket = takeId('connect')
    receive({ type: 'open', id: socket })
    const listener = vi.fn()
    wsManager.onMessage(sessionId, listener)
    wsManager.connect('other')
    receive({ type: 'closed', id: takeId('connect') })
    window.dispatchEvent(new Event('pagehide'))
    receive({ type: 'response', id, status: 200, body: { sessionId } })
    receive({ type: 'message', id: socket, data: '{"type":"pong"}' })
    await expect(pending).rejects.toThrow()
    await expect(api.get('/api/sessions')).rejects.toThrow()
    expect(listener).not.toHaveBeenCalled()
    expect(wsManager.getConnectedSessionIds()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(outbound).toEqual([{ type: 'close', id: socket }, { type: 'cancel', id }])
  })

  const imagePath = '/api/sessions/' + sessionId + '/tool-images/tool-1/0?variant=full'

  it('decodes the host image into a typed blob with the original binary bytes', async () => {
    const result = renderer.apiGetBlob(imagePath)
    expect(outbound).toEqual([
      { type: 'request', method: 'GET', path: imagePath, id: expect.any(Number), image: true },
    ])
    receive({ type: 'response', id: takeId('request'), status: 200, body: 'data:image/png;base64,iVBORw0KGgo=' })
    const blob = await result
    expect(blob.type).toBe('image/png')
    // jsdom Blob uses FileReader. Some Node versions return a native Blob.
    vi.useRealTimers()
    const bytes = await (blob.arrayBuffer?.() ?? new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(blob)
    }))
    expect([...new Uint8Array(bytes)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  })

  it.each(['data:image/png;base64,', 'data:text/plain;base64,QQ==', 'https://other.example/asset',
    'data:image/svg+xml;base64,QQ==', 'data:image/png,QQ==', {}])(
    'rejects invalid inline image data without fetching it (%s)', async (body) => {
      const image = renderer.apiGetBlob(imagePath)
      receive({ type: 'response', id: takeId('request'), status: 200, body })
      await expect(image).rejects.toThrow('Invalid image')
    },
  )

  it('propagates image cancellation and host errors through the blob API', async () => {
    const caller = new AbortController()
    const image = renderer.apiGetBlob(imagePath, { signal: caller.signal })
    const id = takeId('request')
    caller.abort()
    await expect(image).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound.splice(0)).toEqual([{ type: 'cancel', id }])

    const retry = renderer.apiGetBlob(imagePath, { cache: 'no-store' })
    receive({ type: 'response', id: takeId('request'), status: 404, body: { message: 'No image' } })
    await expect(retry).rejects.toMatchObject({ name: 'ApiError', status: 404 })
  })
})

describe('session sockets over the native port', () => {
  beforeEach(async () => {
    await start({ name: 'Remote computer' })
    await renderer.initializeDesktopServerUrl()
  })

  it('routes simultaneous sessions and API replies by id and flushes only the connected queue', async () => {
    const { wsManager, api } = renderer
    const queued = { type: 'user_message', content: 'Review the notes' } as const
    wsManager.send(sessionId, queued)
    wsManager.connect(sessionId)
    const models = api.get('/api/models')
    wsManager.connect('other')
    expect(outbound).toEqual([
      { type: 'connect', id: expect.any(Number), sessionId },
      { type: 'request', id: expect.any(Number), method: 'GET', path: '/api/models' },
      { type: 'connect', id: expect.any(Number), sessionId: 'other' },
    ])
    const id = takeId('connect')
    const request = takeId('request')
    const otherId = takeId('connect')
    expect(id).toBeLessThan(request)
    expect(request).toBeLessThan(otherId)
    const first = vi.fn()
    const second = vi.fn()
    const unsubscribe = wsManager.onMessage(sessionId, first)
    wsManager.onMessage('other', second)
    receive({ type: 'open', id: otherId })
    expect(wsManager.isConnected('other')).toBe(true)
    expect(wsManager.isConnected(sessionId)).toBe(false)
    expect(outbound).toEqual([])
    receive({ type: 'open', id })
    expect(outbound.splice(0)).toEqual([{ type: 'send', id, data: JSON.stringify(queued) }])

    const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: ['req'], turnActive: true }
    const error = { type: 'error', message: 'Host busy', code: 'BUSY' }
    receive({ type: 'message', id, data: '{' })
    receive({ type: 'message', id, data: JSON.stringify({ ...snapshot, toolRequestIds: [7] }) })
    receive({ type: 'message', id, data: JSON.stringify(snapshot) })
    receive({ type: 'message', id: otherId, data: JSON.stringify(error) })
    receive({ type: 'response', id: request, status: 200, body: ['model'] })
    await expect(models).resolves.toEqual(['model'])
    expect(first).toHaveBeenCalledExactlyOnceWith(snapshot)
    expect(second).toHaveBeenCalledExactlyOnceWith(error)

    const waiting = { type: 'permission_request', toolName: 'Read', requestId: 'pending', submitting: true }
    receive({ type: 'message', id, data: JSON.stringify(waiting) })
    expect(first).toHaveBeenLastCalledWith(waiting)
    unsubscribe()
    receive({ type: 'message', id, data: JSON.stringify(snapshot) })
    expect(first).toHaveBeenCalledTimes(2)

    const decision = { type: 'permission_response', requestId: 'req', allowed: false } as const
    wsManager.send(sessionId, decision)
    expect(outbound.splice(0)).toEqual([{ type: 'send', id, data: JSON.stringify(decision) }])
    wsManager.disconnectAll()
    expect(outbound).toEqual([{ type: 'close', id }, { type: 'close', id: otherId }])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers from a host close without replaying decisions or forwarding stale frames', async () => {
    const { wsManager } = renderer
    wsManager.connect(sessionId)
    const id = takeId('connect')
    const onMessage = vi.fn()
    const onState = vi.fn()
    wsManager.onMessage(sessionId, onMessage)
    wsManager.onConnectionState(sessionId, onState)
    receive({ type: 'message', id, data: JSON.stringify({ type: 'pong' }) })
    receive({ type: 'open', id })
    const first = { type: 'user_message', content: 'First' } as const
    wsManager.send(sessionId, first)
    expect(outbound.splice(0)).toEqual([{ type: 'send', id, data: JSON.stringify(first) }])
    receive({ type: 'closed', id })
    expect(onState).toHaveBeenLastCalledWith('reconnecting')
    expect(() => wsManager.send(sessionId, {
      type: 'permission_response', requestId: 'expired', allowed: true,
    })).toThrow('Approval requires a connected session')
    const queued = { type: 'user_message', content: 'Continue' } as const
    wsManager.send(sessionId, queued)
    await vi.advanceTimersByTimeAsync(1_000)
    const replacement = takeId('connect')
    expect(replacement).toBeGreaterThan(id)
    receive({ type: 'open', id: replacement })
    receive({ type: 'open', id: replacement })
    expect(onState).toHaveBeenLastCalledWith('connected')
    expect(outbound.splice(0)).toEqual([
      { type: 'send', id: replacement, data: JSON.stringify(queued) },
      { type: 'send', id: replacement, data: JSON.stringify({ type: 'sync_state' }) },
    ])
    receive({ type: 'message', id, data: JSON.stringify({ type: 'pong' }) })
    receive({ type: 'closed', id })
    expect(onMessage).not.toHaveBeenCalled()
    expect(wsManager.isConnected(sessionId)).toBe(true)
    const approve = () => wsManager.send(sessionId, { type: 'permission_response', requestId: 'req', allowed: false })
    expect(approve).toThrow('Approval requires a connected session')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(outbound.splice(0)).toEqual([{ type: 'send', id: replacement, data: JSON.stringify({ type: 'ping' }) }])
    receive({ type: 'message', id: replacement, data: JSON.stringify({ type: 'pong' }) })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ type: 'pong' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(wsManager.isConnected(sessionId)).toBe(true)
    wsManager.disconnect(sessionId)
    expect(onState).toHaveBeenLastCalledWith('disconnected')
    receive({ type: 'closed', id: replacement })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(outbound).toEqual([{ type: 'close', id: replacement }])
  })

  it('waits for the current native close before confirming a session can be discarded', async () => {
    const { wsManager } = renderer
    wsManager.connect(sessionId)
    const id = takeId('connect')
    receive({ type: 'open', id })
    wsManager.disconnect(sessionId)
    expect(outbound.shift()).toEqual({ type: 'close', id })
    const firstClose = wsManager.getDisconnectSignal(sessionId)
    expect(firstClose).toBeInstanceOf(Promise)
    wsManager.connect(sessionId)
    expect(await firstClose).toBe(false)
    const replacement = takeId('connect')
    wsManager.disconnect(sessionId)
    const currentClose = wsManager.getDisconnectSignal(sessionId)
    receive({ type: 'closed', id })
    expect(wsManager.getDisconnectSignal(sessionId)).toBe(currentClose)
    receive({ type: 'closed', id: replacement })
    expect(await currentClose).toBe(true)
  })

  it('rejects direct writes before open and closes a pending native socket only once', () => {
    const socket = renderer.getPhoneWorkspace()!.connect(sessionId)
    const id = takeId('connect')
    const closed = vi.fn()
    socket.onclose = closed
    expect(socket.readyState).toBe(WebSocket.CONNECTING)
    expect(() => socket.send('early')).toThrow('Session disconnected')
    socket.close()
    socket.close()
    receive({ type: 'open', id })
    expect(socket.readyState).toBe(WebSocket.CLOSING)
    expect(closed).not.toHaveBeenCalled()
    receive({ type: 'closed', id })
    receive({ type: 'closed', id })
    expect(socket.readyState).toBe(WebSocket.CLOSED)
    expect(() => socket.send('late')).toThrow('Session disconnected')
    expect(closed).toHaveBeenCalledExactlyOnceWith(expect.any(CloseEvent))
    expect(outbound).toEqual([{ type: 'close', id }])
  })
})
