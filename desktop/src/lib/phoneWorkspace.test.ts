import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'
import { encodeWav } from '../features/voiceInput/wav'
import { appendReplayedUserMessage, extractRestoredUserDisplay, mapHistoryMessagesToUiMessages, reconcileFirstDraft } from '../stores/chatStore'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
const pendingCreationId = 'f7aceac1-734a-4658-8ea7-5ab064108203'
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

async function start(device: Omit<Extract<WorkspaceEvent, { type: 'welcome' }>, 'type'> = localDevice) {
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
  it.each(['local', 'lan', 'remote'])('shares the settings catalog with the native %s workspace', async host => {
    const local = host === 'local'
    const phone = await start(local ? localDevice : { name: 'Paired computer', remote: host === 'remote' })
    for (const tab of ['mcp', 'agents', 'skills', 'plugins', 'providers', 'runtime', 'general', 'activity'] as const) {
      expect(renderer.canOpenPhoneSettingsTab(tab, phone), tab).toBe(true)
    }
    for (const tab of ['network', 'data', 'memory'] as const) {
      expect(renderer.canOpenPhoneSettingsTab(tab, phone), tab).toBe(local)
    }
    for (const tab of ['voice', 'computerUse'] as const) {
      expect(renderer.canOpenPhoneSettingsTab(tab, phone), tab).toBe(!local)
    }
    for (const tab of ['h5Access', 'remoteHosts', 'terminal', 'browserUse', 'diagnostics'] as const) {
      expect(renderer.canOpenPhoneSettingsTab(tab, phone), tab).toBe(false)
    }
  })

  it('sends generated files only to the local native picker and reports success, cancellation and failure', async () => {
    vi.useRealTimers()
    const phone = await start({ name: 'Computer', remote: true, fileExport: true })
    const png = new Blob([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1)], { type: 'image/png' })
    const name = 'agentmates-token-usage-20261229.png'
    for (const [index, status] of [200, 204, 500].entries()) {
      const id = index + 1
      const saved = phone.saveExport(name, png)
      await vi.waitFor(() => expect(outbound).toHaveLength(1))
      expect(outbound.shift()).toEqual({ type: 'saveExport', id, name, data: 'iVBORw0KGgoB' })
      receive({ type: 'response', id, status })
      if (status === 500) await expect(saved).rejects.toThrow()
      else await expect(saved).resolves.toBe(status === 200)
    }
    await expect(phone.saveExport(name, new Blob([new Uint8Array(9 * 1024 * 1024 + 1)]))).rejects.toThrow()
    const late = phone.saveExport(name, png)
    await vi.waitFor(() => expect(outbound).toHaveLength(1))
    window.dispatchEvent(new Event('pagehide'))
    await expect(late).rejects.toThrow()
    expect(outbound.at(-1)).toEqual({ type: 'cancel', id: 4 })
  })

  it('exports the same full session via the local picker and distinguishes cancellation from failure', async () => {
    vi.useRealTimers()
    await start({ ...localDevice, fileExport: true, markdownExport: true })
    const { runSessionMarkdown } = await import('./sessionMarkdown')
    for (const status of [204, 500, 200, 'cancel'] as const) {
      const controller = new AbortController()
      const save = runSessionMarkdown(sessionId, '计划', 'export', controller.signal)
      const read = outbound.shift()
      expect(read).toMatchObject({ type: 'request', method: 'GET', path: '/api/sessions/' + sessionId + '/messages?mode=full' })
      if (read?.type !== 'request') throw Error('Missing history read')
      receive({ type: 'response', id: read.id, status: 200, body: { messages: [] } })
      await vi.waitFor(() => expect(outbound).toHaveLength(1))
      const id = read.id + 1
      expect(outbound.shift()).toMatchObject({ type: 'saveExport', id, sessionId, name: '计划.md' })
      if (status === 'cancel') {
        controller.abort()
        expect(outbound.shift()).toEqual({ type: 'cancel', id })
        receive({ type: 'response', id, status: 200 })
      } else receive({ type: 'response', id, status })
      const expected = status === 200 ? 'common.fileSaved' : status === 500 ? 'sidebar.exportFailed' : undefined
      await expect(save).resolves.toBe(expected)
    }
  })

  it('fails explicitly on a package without the local save picker', async () => {
    const phone = await start()
    await expect(phone.saveExport('A.echoflow-skin.zip', new Blob(['zip']))).rejects.toThrow()
    expect(outbound).toEqual([])
  })

  it('requires both export flags for Markdown and ignores malformed or late capabilities', async () => {
    const phone = await start({ name: 'Earlier host', markdownExport: true, fileExport: 'true' as unknown as boolean })
    receive({ type: 'welcome', ...localDevice, fileExport: true, durableDrafts: true })
    expect(phone).toMatchObject({ fileExport: false, markdownExport: false, durableDrafts: false })
    await expect(phone.saveExport('draft.md', new Blob(['# draft\n']), {
      sessionId, signal: new AbortController().signal,
    })).rejects.toThrow()
    expect(outbound).toEqual([])
  })

  it('binds Markdown export to a session and cancels encoding and the pending picker', async () => {
    vi.useRealTimers()
    const phone = await start({ ...localDevice, fileExport: true, markdownExport: true })
    const markdown = new Blob(['# draft\n'], { type: 'text/markdown' })
    const invalid = { sessionId: '../other', signal: new AbortController().signal }
    await expect(phone.saveExport('draft.md', markdown, invalid)).rejects.toThrow('Session export unavailable')
    await expect(phone.saveExport('empty.md', new Blob())).rejects.toThrow()
    const encoding = new AbortController()
    const skipped = phone.saveExport('draft.md', markdown, { sessionId, signal: encoding.signal })
    encoding.abort()
    await expect(skipped).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound).toEqual([])
    const picker = new AbortController()
    const result = phone.saveExport('draft.md', markdown, { sessionId, signal: picker.signal })
    await vi.waitFor(() => expect(outbound).toHaveLength(1))
    expect(outbound.shift()).toEqual({ type: 'saveExport', id: 1, name: 'draft.md', data: btoa('# draft\n'), sessionId })
    picker.abort()
    receive({ type: 'response', id: 1, status: 200 })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound).toEqual([{ type: 'cancel', id: 1 }])
  })

  it('aborts an export when the connection changes during encoding, even if its address is restored', async () => {
    vi.useRealTimers()
    const phone = await start({ ...localDevice, fileExport: true, markdownExport: true })
    const abort = vi.spyOn(FileReader.prototype, 'abort')
    const saving = phone.saveExport('A.echoflow-skin.zip', new Blob(['zip']))
    const session = { sessionId, signal: new AbortController().signal }
    const markdown = phone.saveExport('draft.md', new Blob(['# draft\n']), session)
    const original = renderer.getBaseUrl()
    renderer.setBaseUrl('https://replacement.example')
    renderer.setBaseUrl(original)
    await Promise.all([saving, markdown].map(result => expect(result).rejects.toMatchObject({ name: 'AbortError' })))
    expect(abort).toHaveBeenCalledTimes(2)
    expect(outbound).toEqual([])
  })

  it('retires a failed document before a late storage receipt can release its first send', async () => {
    const phone = await start({ ...localDevice, durableDrafts: true })
    const launch = renderer.watchPhoneFirstSend()
    phone.creating.add('pending')
    const committed = phone.flushDrafts(launch.signal)
    phone.startup('failed')
    receive({ type: 'response', id: 1, status: 204 })
    await expect(committed).rejects.toThrow()
    expect(launch.signal.aborted).toBe(true)
    expect(phone.connected).toBe(false)
    expect(phone.creating.size).toBe(0)
    window.dispatchEvent(new Event('pagehide'))
    expect(outbound.filter(item => item.type === 'cancel')).toEqual([{ type: 'cancel', id: 1 }])
  })

  it('cancels a paired first handshake on the native network change and removes the listener on page replacement', async () => {
    await start({ name: 'Paired laptop', remote: true })
    const first = renderer.watchPhoneFirstSend()
    receive({ type: 'networkChanged' })
    expect(first.signal.aborted).toBe(true)
    window.dispatchEvent(new Event('pagehide'))
    const next = renderer.watchPhoneFirstSend()
    receive({ type: 'networkChanged' })
    expect(next.signal.aborted).toBe(false)
    next.abort()
  })

  it.each([localDevice, { name: 'Computer', remote: true }])('cancels a waiting launch and checks the existing session once on return to $name', async host => {
    await start(host)
    const { wsManager } = renderer
    wsManager.connect(sessionId)
    const id = takeId('connect')
    receive({ type: 'open', id })
    const ready = renderer.watchPhoneFirstSend()
    receive({ type: 'visibility', active: true })
    expect(ready.signal.aborted).toBe(false)
    receive({ type: 'visibility', active: false })
    expect(ready.signal.aborted).toBe(true)
    expect(outbound).toEqual([])
    receive({ type: 'visibility', active: true })
    receive({ type: 'visibility', active: true })
    expect(outbound.splice(0)).toEqual([{ type: 'send', id, data: JSON.stringify({ type: 'ping' }) }])
    receive({ type: 'message', id, data: JSON.stringify({ type: 'pong' }) })
    vi.advanceTimersByTime(10_001)
    expect(wsManager.isSynchronized(sessionId)).toBe(true)
    expect(outbound).toEqual([])
    receive({ type: 'visibility', active: false })
    receive({ type: 'visibility', active: true })
    vi.advanceTimersByTime(10_001)
    expect(outbound.splice(0)).toEqual([
      { type: 'send', id, data: JSON.stringify({ type: 'ping' }) }, { type: 'close', id },
    ])
    receive({ type: 'closed', id })
    vi.advanceTimersByTime(1_000)
    const next = takeId('connect')
    receive({ type: 'open', id: next })
    expect(outbound).toEqual([{ type: 'send', id: next, data: JSON.stringify({ type: 'sync_state' }) }])
  })

  it('delivers only visibility transitions, ignoring network changes on the local device', async () => {
    await start()
    const first = renderer.watchPhoneFirstSend()
    const visibility = vi.fn()
    window.addEventListener('phone-foreground', visibility)
    window.addEventListener('phone-background', visibility)
    try {
      receive({ type: 'networkChanged' })
      receive({ type: 'visibility', active: true })
      receive({ type: 'visibility', active: 0 as unknown as boolean })
      expect(first.signal.aborted).toBe(false)
      for (const active of [false, false, true, true]) receive({ type: 'visibility', active })
      expect(first.signal.aborted).toBe(true)
      window.dispatchEvent(new Event('pagehide'))
      receive({ type: 'visibility', active: false })
      expect(visibility.mock.calls.map(([event]) => event.type)).toEqual(['phone-background', 'phone-foreground'])
    } finally {
      first.abort()
      window.removeEventListener('phone-foreground', visibility)
      window.removeEventListener('phone-background', visibility)
    }
  })

  it.each([true, false, undefined])('reads the phone launcher flag from a paired bridge (%s)', async canStartPhone => {
    const workspace = await start({ name: 'Desk', canStartPhone })
    expect(workspace.canStartPhone).toBe(canStartPhone ?? true)
  })

  it('keeps a handoff request pending through unnumbered native broadcasts', async () => {
    const phone = await start({ name: 'Desk', remote: true, handoff: true })
    expect(phone.handoff).toBe(true)
    const prepared = renderer.api.post('/api/workspace-handoff/prepare', { sessionId, review: false })
    const id = takeId('request')
    for (const notice of [{ type: 'visibility', active: true }, { type: 'networkChanged' }]) {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(notice) }))
    }
    const body = { id: crypto.randomUUID(), sessionId, hostId: crypto.randomUUID(), expiresAt: Date.now() + 60_000 }
    receive({ type: 'response', id, status: 200, body })
    await expect(prepared).resolves.toEqual(body)
    expect(outbound).toEqual([])
  })

  it('uses the native photo picker and cancels on scope changes or document replacement', async () => {
    const phone = await start({ ...localDevice, photoPicker: true })
    expect(phone.photoPicker).toBe(true)
    const controller = new AbortController()
    const photos = phone.pickImages('photos', controller.signal)
    expect(outbound.shift()).toEqual({ type: 'pickImages', source: 'photos', id: 1 })
    const body = [{ name: '照片.jpg', data: 'YQ==' }]
    receive({ type: 'response', id: 1, status: 200, body })
    await expect(photos).resolves.toEqual(body)
    for (const [offset, name] of ['NotAllowedError', 'QuotaExceededError'].entries()) {
      const pick = phone.pickImages('camera', controller.signal)
      const id = 2 + offset
      expect(outbound.shift()).toEqual({ type: 'pickImages', source: 'camera', id })
      receive({ type: 'response', id, status: offset ? 413 : 403 })
      await expect(pick).rejects.toMatchObject({ name })
    }
    const aborted = phone.pickImages('camera', controller.signal)
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound.pop()).toEqual({ type: 'cancel', id: 4 })
    receive({ type: 'response', id: 4, status: 200, body })
    const late = phone.pickImages('photos', new AbortController().signal)
    window.dispatchEvent(new Event('pagehide'))
    await expect(late).rejects.toThrow('Host unavailable')
    expect(outbound.pop()).toEqual({ type: 'cancel', id: 5 })
  })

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

  it.each([false, true])('opens a native browser only on the selected live socket (remote=%s)', async remote => {
    const phone = await start({ name: 'Desk', remote, browserViewer: true })
    expect(phone.browserViewer).toBe(true)
    const target = {
      hostId: 'local', sessionId, turnId: 'turn', messageId: 'm', runId: 'run', tabId: 'a+b', driver: 'system' as const,
      origin: 'https://private.example', image: 'YQ==',
    }
    phone.connect('other')
    receive({ type: 'open', id: takeId('connect') })
    const first = phone.connect(sessionId)
    const id = takeId('connect')
    expect(phone.openBrowser(sessionId)).toBe(false)
    receive({ type: 'open', id })
    expect(phone.openBrowser('other', target)).toBe(false)
    expect(phone.openBrowser(sessionId, { ...target, hostId: 'foreign' })).toBe(false)
    expect(phone.openBrowser(sessionId)).toBe(true)
    expect(phone.openBrowser(sessionId, target)).toBe(true)
    expect(outbound.splice(0)).toEqual([
      { type: 'browser', id },
      { type: 'browser', id, target: { runId: 'run', tabId: 'a+b' } },
    ])
    phone.connect(sessionId)
    const replacement = takeId('connect')
    expect(phone.openBrowser(sessionId)).toBe(false)
    receive({ type: 'open', id: replacement })
    expect(phone.openBrowser(sessionId)).toBe(true)
    expect(outbound.shift()).toEqual({ type: 'browser', id: replacement })
    first.close()
    expect(outbound.shift()).toEqual({ type: 'close', id })
    receive({ type: 'closed', id })
    expect(phone.openBrowser(sessionId)).toBe(true)
    expect(outbound).toEqual([{ type: 'browser', id: replacement }])
    window.dispatchEvent(new Event('pagehide'))
    expect(phone.openBrowser(sessionId)).toBe(false)
  })

  it.each([{ name: 'Legacy', voice: true }, { ...localDevice, browserViewer: true }])(
    'never infers browser viewing from another capability on $name', async device => {
      const phone = await start(device)
      phone.connect(sessionId)
      receive({ type: 'open', id: takeId('connect') })
      expect(phone.browserViewer).toBe(false)
      expect(phone.openBrowser(sessionId)).toBe(false)
      expect(outbound).toEqual([])
    },
  )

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

  it('restores drafts by their original project, including one redirected before sending', async () => {
    const a = { input: 'first', workDir: 'D:/elsewhere', origin: 'D:/Repo', team: true, mentions: [] }
    const b = { input: 'second', workDir: '/Repo', origin: '/Repo', team: false }
    const started = renderer.initializePhoneWorkspace()
    outbound.shift()
    receive({
      type: 'welcome', name: 'Desk', activeDraft: '/Repo',
      drafts: {
        'd:/repo': { composer: JSON.stringify(a), attachments: '[{"name":"a.md"}]' },
        '/Repo': { composer: JSON.stringify(b) },
      },
    })
    await started
    const phone = renderer.getPhoneWorkspace()!
    const first = phone.getProjectDraft('d:\\REPO\\')
    expect(first).toEqual({ ...a, attachments: [{ name: 'a.md' }] })
    expect(phone.getProjectDraft('D:/elsewhere')).toBeUndefined()
    expect(phone.getProjectDraft('/repo')).toBeUndefined()
    expect(phone.newDraft).toEqual({ ...b, attachments: [] })
    phone.saveNewDraft(first, 'D:/Repo/')
    expect(phone.newDraft).toBe(first)
    phone.saveNewDraft(undefined, '/Repo')
    expect(phone.newDraft).toBe(first)
    expect(phone.getProjectDraft('/Repo')).toBeUndefined()
    expect(outbound).toEqual([
      { type: 'draft', origin: 'd:/repo', composer: JSON.stringify(a) },
      { type: 'draft', origin: '/Repo', composer: null },
    ])
    phone.saveNewDraft(undefined, 'D:/REPO')
    expect(phone.newDraft).toBeUndefined()
  })

  it('keeps a redirected first turn and its retry separate from both project editors', async () => {
    const phone = await start()
    const origin = '/private/project/A'
    const target = '/private/project/B'
    const draft = { input: 'from A', origin, workDir: target, team: true, attachments: [] }
    phone.saveNewDraft({ ...draft, input: 'from B', origin: target }, target)
    phone.saveNewDraft(draft, origin)
    phone.transferFirstDraft(sessionId, draft, origin)
    expect(phone.getProjectDraft(sessionId)).toBeUndefined()
    expect(phone.getProjectDraft(origin)).toBeUndefined()
    expect(phone.getProjectDraft(target)?.input).toBe('from B')
    const retry = phone.restoreFirstDraft(sessionId)!
    expect(retry).toMatchObject({ input: 'from A', agentTeam: true, retryFirstSend: true })
    phone.saveNewDraft({ ...draft, input: 'new A' }, origin)
    phone.saveSessionDraft(sessionId, { ...retry, input: 'retry' })
    phone.saveNewDraft(undefined, target)
    expect(phone.getSessionDraft(sessionId)?.input).toBe('retry')
    expect(phone.getProjectDraft(origin)?.input).toBe('new A')
    phone.saveNewDraft(undefined, origin)
    expect(phone.newDraft).toBeUndefined()
    expect(outbound.at(-1)).toEqual({ type: 'draft', origin, composer: null })
    expect(phone.getSessionDraft(sessionId)?.input).toBe('retry')
  })

  it('keeps the original project and the retry session separate through a redirected first turn', async () => {
    const phone = await start()
    const origin = '/private/project/A'
    const target = '/private/project/B'
    const draft = { input: 'from A', origin, workDir: target, team: true, attachments: [] }
    phone.saveNewDraft({ ...draft, input: 'from B', origin: target }, target)
    phone.saveNewDraft(draft, origin, sessionId)
    phone.saveNewDraft(undefined, target)
    expect(phone.draftSessionId).toBe(sessionId)
    expect(phone.getProjectDraft(sessionId)).toBeUndefined()
    expect(phone.getProjectDraft(origin)).toBe(draft)
    phone.saveNewDraft({ ...draft, input: 'retry' }, origin, sessionId)
    expect(phone.getProjectDraft(origin)?.input).toBe('retry')
    phone.saveNewDraft(undefined, origin)
    expect(phone.draftSessionId).toBeUndefined()
    expect(phone.newDraft).toBeUndefined()
    expect(outbound.at(-1)).toEqual({ type: 'draft', origin, composer: null })
  })

  it('edits and clears a pre-project draft in the native slot that holds its attachments', async () => {
    const started = renderer.initializePhoneWorkspace()
    const origin = '/private/project/A'
    const composer = JSON.stringify({ input: 'old', workDir: origin, team: false })
    receive({ type: 'welcome', ...localDevice, composer, attachments: '[{"name":"old.md"}]' })
    await started
    const phone = renderer.getPhoneWorkspace()!
    const edited = { ...phone.newDraft!, input: 'retry', origin }
    phone.saveNewDraft(edited, origin, sessionId)
    phone.saveNewDraft(undefined, origin)
    expect(outbound).toEqual([
      { type: 'hello' },
      { type: 'draft', composer: JSON.stringify({ input: 'retry', workDir: origin, team: false, origin }) },
      { type: 'draft', composer: null },
    ])
    phone.saveNewDraft(edited, origin)
    expect(outbound.at(-1)).toMatchObject({ type: 'draft', origin, attachments: '[{"name":"old.md"}]' })
  })

  it('does not activate any partially decoded project list', async () => {
    const started = renderer.initializePhoneWorkspace()
    receive({
      type: 'welcome', ...localDevice, activeDraft: 'a',
      drafts: {
        a: { composer: '{"input":"a","workDir":"a"}' },
        b: { composer: '{"input":"b","workDir":"b"}', attachments: '{}' },
      },
    })
    await expect(started).rejects.toThrow('Invalid Android workspace draft')
    expect(renderer.getPhoneWorkspace()?.connected).toBe(false)
    expect(renderer.getPhoneWorkspace()?.newDraft).toBeUndefined()
  })

  it('delivers native selections only to a registered, live workspace', async () => {
    const phone = await start()
    const open = vi.fn()
    const stop = phone.onNativeTarget(open)
    receive({ type: 'target', target: { type: 'session', sessionId: '../bad' } })
    receive({ type: 'target', target: { type: 'session', sessionId, title: 'Title' } })
    receive({ type: 'target', target: { type: 'scheduled' } })
    receive({ type: 'target', target: { type: 'new', workDir: '/private/project' } })
    stop()
    receive({ type: 'target', target: { type: 'scheduled' } })
    expect(open.mock.calls).toEqual([
      [{ type: 'session', sessionId, title: 'Title' }], [{ type: 'scheduled' }],
      [{ type: 'new', workDir: '/private/project' }],
    ])
  })

  it('holds native session events after welcome until the renderer subscribes and retires them with the view', async () => {
    const started = renderer.initializePhoneWorkspace()
    const event = { type: 'sessionInvalidated', sessionId, state: 'pending' } as const
    receive({ ...event, state: 'deleted' })
    receive({ type: 'welcome', name: 'Desk', remote: true })
    receive(event)
    await started
    const phone = renderer.getPhoneWorkspace()!
    const first = vi.fn()
    const stop = phone.onSessionInvalidated(first)
    expect(first.mock.calls).toEqual([[sessionId, 'pending']])
    receive({ ...event, state: 'changed' })
    stop()
    receive({ ...event, state: 'deleted' })
    const next = vi.fn()
    phone.onSessionInvalidated(next)
    window.dispatchEvent(new Event('pagehide'))
    receive(event)
    expect(first.mock.calls).toEqual([[sessionId, 'pending'], [sessionId, 'changed']])
    expect(next.mock.calls).toEqual([[sessionId, 'deleted']])
    expect(outbound).toEqual([{ type: 'hello' }])
  })

  it('accepts only the native port and leaves submitted identities, follow-up drafts and queue bytes with their owner', async () => {
    const phone = await start({
      ...localDevice, durableDrafts: true,
      sessionDrafts: { [sessionId]: { composer: JSON.stringify({ input: 'submitted', pendingFirstSend: true, pendingFirstUuid: 'receipt' }) } },
      followupDrafts: { [sessionId]: { composer: JSON.stringify({ input: 'new text' }), attachments: '[{"name":"edit.png"}]' } },
      queues: { [sessionId]: JSON.stringify([
        { id: 'q', content: 'sent', displayContent: 'sent', createdAt: 1, delivery: 'uncertain', interruptedCli: 'mine' },
      ]) },
    })
    const first = phone.getPendingFirstDraft(sessionId)
    const followup = phone.getSessionDraft(sessionId)
    const queue = phone.getQueue(sessionId)
    const listener = vi.fn()
    const stop = phone.onSessionInvalidated(listener)
    const event = { type: 'sessionInvalidated', sessionId, state: 'deleted' } as const
    const data = JSON.stringify(event)
    window.dispatchEvent(new MessageEvent('message', { data, source: window }))
    window.dispatchEvent(new MessageEvent('message', { data, origin: 'https://other.example' }))
    receive({ ...event, sessionId: 'other' })
    receive({ ...event, state: 'delete' } as unknown as WorkspaceEvent)
    receive({ ...event, host: 'other' } as unknown as WorkspaceEvent)
    expect(listener).not.toHaveBeenCalled()
    receive({ ...event, state: 'pending' })
    receive({ ...event, state: 'changed' })
    stop()
    expect(listener.mock.calls).toEqual([[sessionId, 'pending'], [sessionId, 'changed']])
    expect(phone.getPendingFirstDraft(sessionId)).toBe(first)
    expect(first?.pendingFirstUuid).toBe('receipt')
    expect(phone.getSessionDraft(sessionId)).toBe(followup)
    expect(followup).toMatchObject({ input: 'new text', attachments: [{ name: 'edit.png' }] })
    expect(phone.getQueue(sessionId)).toBe(queue)
    expect(queue).toMatchObject([{ id: 'q', delivery: 'uncertain', paused: true, interruptedCli: 'mine' }])
    expect(outbound).toEqual([])
  })

  it('stops draining startup invalidations if the first callback retires the document', async () => {
    const phone = await start({ name: 'Desk' })
    receive({ type: 'sessionInvalidated', sessionId, state: 'pending' })
    receive({ type: 'sessionInvalidated', sessionId, state: 'deleted' })
    const listener = vi.fn(() => window.dispatchEvent(new Event('pagehide')))
    phone.onSessionInvalidated(listener)
    expect(listener.mock.calls).toEqual([[sessionId, 'pending']])
  })

  it('delivers a completed local import only to current file subscribers', async () => {
    const phone = await start()
    const refresh = vi.fn()
    const alsoOpen = vi.fn()
    const stop = phone.onWorkspaceImported(refresh)
    const stopOther = phone.onWorkspaceImported(alsoOpen)
    const imported = { type: 'workspaceImported', sessionId, path: 'notes/我的文件%2F.md' } as const
    receive({ ...imported, path: '../other' })
    receive({ ...imported, sessionId: 'other' })
    stopOther()
    receive(imported)
    stop()
    receive(imported)
    expect(refresh.mock.calls).toEqual([[sessionId, imported.path]])
    expect(alsoOpen).not.toHaveBeenCalled()
  })

  it('round-trips only desktop preferences, with the established locale, theme, tab and appearance codecs', async () => {
    const started = renderer.initializePhoneWorkspace()
    const preferences = {
      'agentmates-locale': 'jp', 'agentmates-theme': 'light', 'agentmates-h5-token': 'untrusted',
      'agentmates-tab-behavior': JSON.stringify({ version: 1, restoreOnLaunch: false, other: 123 }),
    }
    receive({ type: 'welcome', ...localDevice, preferences })
    await started
    const storage = renderer.getPhoneWorkspace()!.preferenceStorage(window.localStorage)
    const { runDesktopPersistenceMigrations } = await import('./persistenceMigrations')
    const { readTabBehavior } = await import('./tabBehavior')
    runDesktopPersistenceMigrations(storage)
    expect(storage.getItem('agentmates-h5-token')).toBeNull()
    expect(storage.getItem('agentmates-locale')).toBe('jp')
    expect(storage.getItem('agentmates-theme')).toBe('warm-classic')
    expect(readTabBehavior(storage).restoreOnLaunch).toBe(false)
    expect(storage.getItem('agentmates-tab-behavior')).toBe(preferences['agentmates-tab-behavior'])
    storage.setItem('agentmates-h5-token', 'do-not-bridge')
    storage.setItem('agentmates-locale', 'zh')
    storage.removeItem('agentmates-locale')
    expect(outbound).toContainEqual({ type: 'preference', key: 'agentmates-theme', value: 'warm-classic' })
    expect(outbound.slice(-2)).toEqual([
      { type: 'preference', key: 'agentmates-locale', value: 'zh' },
      { type: 'preference', key: 'agentmates-locale', value: null },
    ])
    expect(JSON.stringify(outbound)).not.toMatch(/h5-token|do-not-bridge/)
    storage.clear()
  })

  it('keeps a future desktop schema and all settings read-only at the native boundary', async () => {
    const started = renderer.initializePhoneWorkspace()
    receive({ type: 'welcome', ...localDevice, preferences: { 'agentmates.persistence.schemaVersion': '9999' } })
    await started
    const storage = renderer.getPhoneWorkspace()!.preferenceStorage(window.localStorage)
    storage.setItem('agentmates-active-settings-tab', 'general')
    storage.removeItem('agentmates.persistence.schemaVersion')
    storage.clear()
    expect(outbound).toEqual([{ type: 'hello' }])
  })

  it('keeps first send compatible with a bridge without durable drafts', async () => {
    const phone = await start()
    expect(await phone.flushDrafts(new AbortController().signal)).toBe(true)
    expect(outbound).toEqual([])
    await expect(phone.flushDrafts(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    window.dispatchEvent(new Event('pagehide'))
    await expect(phone.flushDrafts(new AbortController().signal)).rejects.toThrow()
  })

  it('settles each draft write only from its own first receipt and invalidates stale connections', async () => {
    const phone = await start({ name: 'Computer', durableDrafts: true })
    const signal = new AbortController().signal
    const first = phone.flushDrafts(signal)
    const second = phone.flushDrafts(signal)
    expect(outbound.splice(0)).toEqual([{ type: 'flushDrafts', id: 1 }, { type: 'flushDrafts', id: 2 }])
    receive({ type: 'response', id: 2, status: 507 })
    receive({ type: 'response', id: 2, status: 204 })
    receive({ type: 'response', id: 1, status: 204 })
    await expect(Promise.all([first, second])).resolves.toEqual([true, false])
    const { endConnection } = await import('../api/connectionLifetime')
    const acknowledged = phone.flushDrafts(signal)
    const pending = phone.flushDrafts(signal)
    receive({ type: 'response', id: 3, status: 204 })
    endConnection()
    receive({ type: 'response', id: 4, status: 204 })
    await expect(acknowledged).rejects.toThrow()
    await expect(pending).rejects.toThrow()
    expect(outbound).toEqual([{ type: 'flushDrafts', id: 3 }, { type: 'flushDrafts', id: 4 }, { type: 'cancel', id: 4 }])
  })

  it('waits for the native draft commit and cancels a pending receipt on disconnect', async () => {
    const phone = await start({ ...localDevice, durableDrafts: true })
    for (const status of [507, 204]) {
      const result = phone.flushDrafts(new AbortController().signal)
      const request = outbound.shift()
      if (request?.type !== 'flushDrafts') throw Error('Expected draft commit')
      receive({ type: 'response', id: request.id, status })
      expect(await result).toBe(status === 204)
    }
    const controller = new AbortController()
    const pending = phone.flushDrafts(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(outbound.splice(0)).toEqual([{ type: 'flushDrafts', id: 3 }, { type: 'cancel', id: 3 }])
    const closing = phone.flushDrafts(new AbortController().signal)
    window.dispatchEvent(new Event('pagehide'))
    await expect(closing).rejects.toThrow('Host unavailable')
    expect(outbound).toEqual([{ type: 'flushDrafts', id: 4 }, { type: 'cancel', id: 4 }])
  })

  it.each([true, false])('opens the earlier team and repository draft without replay (pending=%s)', async pending => {
    const started = renderer.initializePhoneWorkspace()
    const repository = { branch: 'review', worktree: true }
    const composer = JSON.stringify({
      input: 'inspect', phoneFirstTurn: { team: true, repository },
      pendingFirstSend: pending ? '/agent reviewer inspect' : undefined, future: 'retained',
    })
    const attachments = '[{"id":"file","type":"file","name":"guide.md","data":"data:text/plain;base64,YQ=="}]'
    receive({ type: 'welcome', name: 'Computer', sessionDrafts: { [sessionId]: { composer, attachments } } })
    await started
    const phone = renderer.getPhoneWorkspace()!
    expect(phone.recoverableSessionIds()).toEqual([sessionId])
    expect(outbound).toEqual([{ type: 'hello' }])
    if (pending) {
      expect(phone.getSessionDraft(sessionId)).toBeUndefined()
      expect(phone.getPendingFirstDraft(sessionId)).toMatchObject({ pendingFirstSend: '/agent reviewer inspect', repository, agentTeam: true })
      expect(phone.getPendingFirstDraft(sessionId)?.retryFirstSend).toBeUndefined()
      phone.restoreFirstDraft(sessionId)
    }
    const retry = phone.getSessionDraft(sessionId)!
    expect(retry).toMatchObject({ input: 'inspect', agentTeam: true, repository, retryFirstSend: true, attachments: JSON.parse(attachments) })
    phone.saveSessionDraft(sessionId, { ...retry, input: 'more' })
    const last = outbound.at(-1)
    if (last?.type !== 'sessionDraft' || !last.composer) throw Error('Expected an updated draft')
    expect(JSON.parse(last.composer)).toEqual({ input: 'more', agentTeam: true, repository, retryFirstSend: true, future: 'retained' })
    expect(last.attachments).toBeUndefined()
    expect(outbound.some(message => message.type === 'send')).toBe(false)
  })

  it('keeps one copy of inline pixels in drafts and queued messages without dropping independent previews', async () => {
    const phone = await start()
    const data = 'data:image/png;base64,AQID'
    const image = { type: 'image' as const, name: 'demo.png', data }
    const attachments = [{ id: 'a', ...image, previewUrl: data },
      { id: 'b', ...image, data: 'data:image/png;base64,BBBB', previewUrl: 'data:image/jpeg;base64,QQ==' }]
    const draft = { input: 'inspect', attachments, team: false, workDir: '' }
    phone.saveNewDraft(draft, '')
    phone.saveSessionDraft(sessionId, draft)
    for (const item of outbound.splice(0)) {
      if (item.type !== 'draft' && item.type !== 'sessionDraft') throw Error('Expected draft')
      expect(JSON.parse(item.attachments!)).toEqual([{ id: 'a', ...image }, attachments[1]])
    }
    const queued = { id: 'q', createdAt: 5, content: 'wait', displayContent: 'wait', attachments: [image], displayAttachments: [image] }
    phone.saveQueue(sessionId, [queued])
    const frame = outbound.shift()
    if (frame?.type !== 'sessionQueue' || !frame.value) throw Error('Expected queue')
    expect(frame.value.split(data)).toHaveLength(2)
    const restarted = new renderer.PhoneWorkspace(port)
    const pending = restarted.start()
    receive({ type: 'welcome', ...localDevice, queues: { [sessionId]: frame.value } })
    await pending
    expect(restarted.getQueue(sessionId)).toEqual([{ ...queued, paused: true }])
    expect(restarted.hasSessionDraft(sessionId)).toBe(true)
    expect(restarted.recoverableSessionIds()).toEqual([sessionId])
    restarted.clearSession(sessionId)
    expect(restarted.hasSessionDraft(sessionId)).toBe(false)
    expect(restarted.recoverableSessionIds()).toEqual([])
    expect(outbound.at(-1)).toEqual({ type: 'sessionQueue', sessionId, value: null })
  })

  it('restores an unsent session editor without sending it or resending its attachments', async () => {
    const started = renderer.initializePhoneWorkspace()
    const composer = JSON.stringify({ input: 'follow up', mentions: [], extra: 'keep' })
    const attachments = '[{"id":"file","name":"file.md","type":"file"}]'
    receive({ type: 'welcome', ...localDevice, sessionDrafts: { [sessionId]: { composer, attachments } } })
    await started
    const phone = renderer.getPhoneWorkspace()!
    expect(phone.getSessionDraft('another')).toBeUndefined()
    expect(phone.hasSessionDraft('another')).toBe(false)
    expect(phone.hasSessionDraft(sessionId)).toBe(true)
    expect(phone.firstDraftSessionIds()).toEqual([])
    const draft = phone.getSessionDraft(sessionId)!
    expect(draft).toMatchObject({ input: 'follow up', attachments: [{ name: 'file.md' }] })
    phone.saveSessionDraft(sessionId, { input: 'revised', mentions: [], attachments: draft.attachments })
    phone.saveSessionDraft(sessionId)
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(outbound).toEqual([
      { type: 'hello' },
      { type: 'sessionDraft', sessionId, composer: JSON.stringify({ input: 'revised', mentions: [], extra: 'keep' }) },
      { type: 'sessionDraft', sessionId, composer: null },
    ])
  })

  it('keeps an empty folder switch recoverable only while its original session owns the lookup key', async () => {
    const phone = await start({ ...localDevice, durableDrafts: true })
    const editor = { input: '', attachments: [] }
    phone.saveSessionDraft(sessionId, { ...editor, pendingCreationId })
    phone.saveSessionDraft(sessionId, editor)
    expect(phone.firstDraftSessionIds()).toEqual([])
    expect(phone.recoverableSessionIds()).toEqual([sessionId])
    expect(phone.getSessionDraft(sessionId)?.pendingCreationId).toBe(pendingCreationId)
    phone.saveSessionDraft(sessionId, { ...editor, input: 'keep', pendingCreationId: undefined })
    expect(phone.recoverableSessionIds()).toEqual([])
    expect(phone.getSessionDraft(sessionId)?.input).toBe('keep')
    phone.saveSessionDraft(sessionId, { ...editor, pendingCreationId })
    phone.saveSessionDraft(sessionId)
    expect(phone.recoverableSessionIds()).toEqual([])
    phone.saveSessionDraft(sessionId, { ...editor, pendingCreationId })
    phone.clearSession(sessionId)
    expect(phone.recoverableSessionIds()).toEqual([])
    expect(outbound.every(frame => frame.type === 'sessionDraft')).toBe(true)
  })

  it.each(['available', 'expired', 'cleared', 'replaced'])('probes only the original folder switch placeholder after restart (%s)', async outcome => {
    const composer = JSON.stringify({ input: '', pendingCreationId })
    const phone = await start({ ...localDevice, durableDrafts: true, sessionDrafts: { [sessionId]: { composer } } })
    const { useSessionStore } = await import('../stores/sessionStore')
    const loading = useSessionStore.getState().fetchSessions()
    expect(outbound.shift()).toMatchObject({ type: 'request', method: 'GET', id: 1, path: expect.stringContaining('/api/sessions?') })
    receive({ type: 'response', id: 1, status: 200, body: { sessions: [] } })
    await vi.advanceTimersByTimeAsync(0)
    expect(outbound.shift()).toMatchObject({ type: 'request', method: 'GET', id: 2, path: '/api/sessions/' + sessionId + '/summary' })
    receive({ type: 'response', id: 2, status: 404, body: { message: 'No transcript' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(outbound.shift()).toMatchObject({ type: 'request', method: 'GET', id: 3, path: '/api/sessions/' + sessionId + '/messages' })
    if (outcome === 'cleared') {
      phone.saveSessionDraft(sessionId)
      expect(outbound.shift()).toEqual({ type: 'sessionDraft', sessionId, composer: null })
    }
    if (outcome === 'replaced') {
      window.dispatchEvent(new Event('pagehide'))
      expect(outbound.shift()).toEqual({ type: 'cancel', id: 3 })
      expect(phone.recoverableSessionIds()).toEqual([])
    }
    receive(outcome === 'expired'
      ? { type: 'response', id: 3, status: 404, body: { message: 'Gone' } }
      : { type: 'response', id: 3, status: 200, body: { messages: [] } })
    await loading
    expect(useSessionStore.getState().sessions.map(row => row.id)).toEqual(outcome === 'available' ? [sessionId] : [])
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(outbound).toEqual([])
    if (outcome === 'replaced') {
      renderer = await loadRenderer()
      const next = await start({ name: 'Other host', remote: true })
      expect(next.recoverableSessionIds()).toEqual([])
    }
  })

  it('ignores malformed folder switch keys and project drafts without hiding valid legacy session data', async () => {
    const draft = (id: unknown) => ({ composer: JSON.stringify({ input: '', pendingCreationId: id }) })
    const invalid = ['', ' ', null, true, [pendingCreationId], 'invalid', pendingCreationId.replace('-4', '-5'), pendingCreationId.replace('-8', '-0')]
    const phone = await start({
      ...localDevice, drafts: { '/project': draft(pendingCreationId) },
      sessionDrafts: {
        ...Object.fromEntries(invalid.map((value, i) => [pendingCreationId.slice(0, -1) + i, draft(value)])),
        'invalid-id': draft(pendingCreationId),
        [sessionId]: draft(pendingCreationId.toUpperCase()),
      },
    })
    expect(phone.recoverableSessionIds()).toEqual([sessionId])
    expect(phone.firstDraftSessionIds()).toEqual([])
    expect(outbound).toEqual([])
  })

  it('rejects an incomplete queue snapshot before activating any recovered editor', async () => {
    const started = renderer.initializePhoneWorkspace()
    receive({
      type: 'welcome', ...localDevice, durableDrafts: true,
      sessionDrafts: { [sessionId]: { composer: '{"input":"draft"}' } },
      queues: { [sessionId]: '[{"id":"q","content":"one","displayContent":"one","createdAt":2,"displayAttachments":[null]}]' },
    })
    await expect(started).rejects.toThrow('Invalid Android workspace draft')
    const phone = renderer.getPhoneWorkspace()!
    expect(phone.connected).toBe(false)
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(outbound).toEqual([{ type: 'hello' }])
  })

  it('settles an uncertain first send in a single queue write and promotes the newer editor', async () => {
    const phone = await start({
      ...localDevice, durableDrafts: true,
      sessionDrafts: { [sessionId]: { composer: JSON.stringify({ input: 'first', pendingFirstSend: true, pendingFirstUuid: 'mine' }) } },
      followupDrafts: { [sessionId]: { composer: JSON.stringify({ input: 'second' }), attachments: '[{"name":"new.png"}]' } },
    })
    expect(phone.restoreFirstDraft(sessionId)).toBeUndefined()
    expect(phone.getPendingFirstDraft(sessionId)?.pendingFirstUuid).toBe('mine')
    const followup = phone.getSessionDraft(sessionId)
    expect(followup).toMatchObject({ input: 'second', attachments: [{ name: 'new.png' }] })
    const queue = [{
      id: 'q', createdAt: 1, content: 'first', displayContent: 'first', firstSend: true as const,
      paused: true, delivery: 'uncertain' as const, interruptedCli: 'mine',
    }]
    phone.saveQueue(sessionId, queue)
    phone.saveQueue(sessionId, queue)
    expect(outbound.splice(0)).toEqual([{ type: 'sessionQueue', sessionId, value: JSON.stringify(queue), settleFirst: true }])
    expect(phone.getSessionDraft(sessionId)).toBe(followup)
    expect(phone.getPendingFirstDraft(sessionId)).toBeUndefined()
    phone.saveQueue(sessionId, [])
    expect(phone.hasSessionDraft(sessionId)).toBe(true)
    expect(phone.recoverableSessionIds()).toEqual([])
    expect(outbound).toEqual([{ type: 'sessionQueue', sessionId, value: null }])
  })

  it('keeps the submitted creation separate from a newer project edit and retires only its lookup key', async () => {
    const phone = await start({ ...localDevice, durableDrafts: true })
    const origin = '/project'
    const submitted = { input: 'first', attachments: [], workDir: origin, team: false, pendingCreationId: 'original' }
    const edited = { ...submitted, input: 'second', pendingCreationId: 'other' }
    phone.saveNewDraft(submitted, origin)
    phone.saveNewDraft(edited, origin)
    phone.transferFirstDraft(sessionId, submitted, origin, 'first', { branch: 'review' })
    expect(phone.getProjectDraft(origin)).toBe(edited)
    expect(phone.projectDraftPaths).toEqual([origin])
    const frame = outbound.at(-1)
    if (frame?.type !== 'sessionDraft' || !frame.composer) throw Error('Missing submitted draft')
    expect(frame).not.toHaveProperty('fromProject')
    expect(JSON.parse(frame.composer)).toEqual({
      input: 'first', agentTeam: false, repository: { branch: 'review' }, pendingFirstSend: true,
    })
    const retry = phone.restoreFirstDraft(sessionId)
    expect(retry).toMatchObject({ retryFirstSend: true, repository: { branch: 'review' } })
    expect(retry?.phoneFirstTurn).toBeUndefined()
    expect(outbound.some(message => message.type === 'send')).toBe(false)
  })

  it('keeps legacy launch options when an earlier editor writes a returned first turn', async () => {
    const phone = await start()
    const repository = { branch: 'work', worktree: true }
    phone.saveSessionDraft(sessionId, { input: 'try', attachments: [], phoneFirstTurn: { team: true, repository } })
    const frame = outbound.at(-1)
    if (frame?.type !== 'sessionDraft' || !frame.composer) throw Error('Missing legacy draft')
    expect(JSON.parse(frame.composer)).toEqual({ input: 'try', agentTeam: true, repository, retryFirstSend: true })
    expect(phone.getSessionDraft(sessionId)?.phoneFirstTurn).toEqual({ team: true, repository })
    expect(phone.recoverableSessionIds()).toEqual([sessionId])
  })

  it('releases a removed session’s legacy draft association without deleting the project editor', async () => {
    const phone = await start()
    const draft = { input: 'keep', team: false, attachments: [], workDir: '/work' }
    phone.saveNewDraft(draft, draft.workDir, sessionId)
    const release = phone.holdFirstDraft(sessionId)
    phone.clearSession(sessionId)
    expect(phone.getProjectDraft(draft.workDir)).toBe(draft)
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(phone.recoverableSessionIds()).toEqual([])
    expect(outbound).toHaveLength(1)
    release()
  })

  it('moves an unsent retry with its attachments to an empty session, preserving an occupied destination', async () => {
    const phone = await start({ ...localDevice, sessionDrafts: {
      [sessionId]: { composer: '{"input":"earlier","pendingCreationId":"old","retryFirstSend":true}', attachments: '[{"name":"old.md"}]' },
      occupied: { composer: '{"input":"keep"}' },
    } })
    const draft = phone.getSessionDraft(sessionId)!
    phone.moveSessionDraft(sessionId, 'occupied', draft)
    expect(phone.getSessionDraft('occupied')?.input).toBe('keep')
    const repository = { branch: 'main' }
    phone.moveSessionDraft(sessionId, 'empty', draft, repository)
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(phone.getSessionDraft('empty')).toMatchObject({ input: 'earlier', retryFirstSend: true, repository })
    expect(phone.getSessionDraft('empty')?.pendingCreationId).toBeUndefined()
    expect(outbound).toEqual([{
      type: 'sessionDraft', sessionId: 'empty', fromSession: sessionId, composer: expect.any(String),
    }])
  })

  it('transfers legacy attachment bytes before clearing the unkeyed native draft', async () => {
    const started = renderer.initializePhoneWorkspace()
    const origin = '/private/project/A'
    const composer = JSON.stringify({ input: 'old', workDir: origin, team: true })
    const attachments = '[{"name":"old.md"}]'
    receive({ type: 'welcome', ...localDevice, composer, attachments })
    await started
    const phone = renderer.getPhoneWorkspace()!
    const draft = phone.newDraft!
    phone.transferFirstDraft('invalid/id', draft, origin)
    expect(phone.getProjectDraft(origin)).toBe(draft)
    expect(outbound).toEqual([{ type: 'hello' }])

    phone.transferFirstDraft(sessionId, draft, origin)
    expect(outbound[1]).toMatchObject({ type: 'sessionDraft', sessionId, attachments })
    expect(outbound[1]).not.toHaveProperty('fromProject')
    expect(outbound[2]).toEqual({ type: 'draft', composer: null })
    expect(phone.getProjectDraft(origin)).toBeUndefined()
    expect(phone.newDraft).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)).toBeUndefined()
  })

  it('prefers a keyed project over the previous single draft without borrowing its files', async () => {
    const workDir = localDevice.projectRoot
    const old = JSON.stringify({ input: 'old', workDir, team: false })
    const composer = JSON.stringify({ input: 'current', workDir, team: true })
    const phone = await start({ ...localDevice, composer: old, attachments: '[{"name":"old.png"}]',
      drafts: { [workDir]: { composer } }, activeDraft: workDir })
    expect(phone.getProjectDraft(workDir)).toMatchObject({ input: 'current', attachments: [] })
    expect(phone.newDraft).toBe(phone.getProjectDraft(workDir))
  })

  it('copies legacy files to the original session before clearing the old single draft', async () => {
    const workDir = localDevice.projectRoot
    const composer = JSON.stringify({ input: 'old', workDir, team: true })
    const attachments = '[{"name":"legacy.png"}]'
    const phone = await start({ ...localDevice, composer, attachments })
    const draft = { ...phone.newDraft!, input: 'updated' }
    phone.saveNewDraft(draft, workDir)
    phone.transferFirstDraft(sessionId, draft, workDir)
    expect(outbound[0]).toEqual({ type: 'draft', composer: JSON.stringify({ input: 'updated', workDir, team: true }) })
    expect(outbound[1]).toMatchObject({ type: 'sessionDraft', sessionId, attachments })
    expect(outbound[1]).not.toHaveProperty('fromProject')
    expect(outbound[2]).toEqual({ type: 'draft', composer: null })
    expect(phone.hasSessionDraft(sessionId)).toBe(true)
    expect(phone.firstDraftSessionIds()).toEqual([sessionId])
    expect(phone.getProjectDraft(workDir)).toBeUndefined()
    expect(phone.newDraft).toBeUndefined()
    expect(phone.restoreFirstDraft(sessionId)).toMatchObject({ input: 'updated', agentTeam: true, attachments: [{ name: 'legacy.png' }] })
    expect(phone.firstDraftSessionIds()).toEqual([sessionId])
    phone.saveSessionDraft(sessionId)
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(phone.firstDraftSessionIds()).toEqual([])
  })

  it.each(['different directory', 'reused match', 'missing attachment', 'different contents'])(
    'does not consume an unconfirmed first draft on a similar replay with %s', async cause => {
      const phone = await start()
      const original = { type: 'file' as const, id: 'a', name: 'note.txt', path: '/project/a/note.txt' }
      const other = { ...original, id: 'b', name: 'b.txt', path: '/project/a/b.txt' }
      const inline = { type: 'file' as const, id: 'c', name: 'note.txt', data: 'data:text/plain;base64,YQ==' }
      const current = cause === 'different contents' ? [inline] : cause === 'reused match' ? [original, other] : [original]
      phone.transferFirstDraft(sessionId, { input: 'read', attachments: current, workDir: '', team: false }, '')
      const attachments = cause === 'different directory' ? [{ ...original, path: '/project/b/note.txt' }]
        : cause === 'different contents' ? [{ ...inline, data: 'data:text/plain;base64,Yg==' }]
        : cause === 'reused match' ? [original, original] : []
      const restored = reconcileFirstDraft(phone, sessionId, {
        connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
        messages: [{ id: 'row', type: 'user_text', content: 'read', timestamp: 1, attachments }],
      })
      expect(restored?.attachments).toEqual(current)
    },
  )

  it.each(['confirmed', 'different path', 'with an upload', 'changed upload'] as const)(
    'matches a leading file mention after history projects it as a file (%s)', async situation => {
      const phone = await start()
      const command = '@"/project/backend" review'
      const hasUpload = situation === 'with an upload' || situation === 'changed upload'
      const upload = { id: 'upload', name: 'notes.md', type: 'file' as const, data: 'data:text/plain;base64,YQ==' }
      phone.transferFirstDraft(sessionId, {
        input: '@backend/ review', workDir: '/project', team: false, attachments: hasUpload ? [upload] : [],
      }, '/project', command)
      const row = extractRestoredUserDisplay(situation === 'different path' ? '@"/other/backend" review' : command)
      if (hasUpload) row.attachments!.push(situation === 'changed upload' ? { ...upload, data: 'data:text/plain;base64,Yg==' } : upload)
      const retry = reconcileFirstDraft(phone, sessionId, {
        connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
        messages: [{ id: 'row', type: 'user_text', timestamp: 1, ...row }],
      })
      if (situation === 'different path' || situation === 'changed upload') expect(retry?.input).toBe('@backend/ review')
      else expect(phone.hasSessionDraft(sessionId)).toBe(false)
    },
  )

  it('recognizes a live receipt that kept the original file mention in its optimistic bubble', async () => {
    const phone = await start()
    const input = '@backend/ review'
    const command = '@"/project/backend" review'
    phone.transferFirstDraft(sessionId, { input, workDir: '/project', team: false, attachments: [] }, '/project', command)
    const messages = appendReplayedUserMessage([{
      type: 'user_text', id: 'first', content: input, modelContent: command, timestamp: 1, awaitingReplay: true,
    }], command, 2, undefined, undefined, undefined, 'received', 'first')
    expect(messages).toMatchObject([{ content: input, transcriptMessageId: 'received' }])
    reconcileFirstDraft(phone, sessionId, {
      connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle', messages,
    })
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
  })

  it('keeps a pending image reference when another device sends just its caption', async () => {
    const phone = await start()
    const input = '@picture.png review'
    phone.transferFirstDraft(sessionId, { input, workDir: '/project', team: false, attachments: [] },
      '/project', '@"/project/picture.png" review')
    const restored = reconcileFirstDraft(phone, sessionId, {
      connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
      messages: [{ type: 'user_text', id: 'other', content: 'review', timestamp: 1 }],
    })
    expect(restored?.input).toBe(input)
  })

  it.each(['file', 'image'] as const)('accepts an omitted %s on a legacy text-only replay only for inline images', async type => {
    const phone = await start()
    const file = { type, id: 'upload', name: type === 'image' ? 'a.png' : 'a.txt', data: 'data:;base64,YQ==' }
    phone.transferFirstDraft(sessionId, { input: 'review', workDir: '', team: false, attachments: [file] }, '')
    const restored = reconcileFirstDraft(phone, sessionId, {
      connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
      messages: [{ type: 'user_text', id: 'echo', content: 'review', timestamp: 1 }],
    })
    if (type === 'image') expect(phone.hasSessionDraft(sessionId)).toBe(false)
    else expect(restored?.attachments).toEqual([file])
  })

  it('keeps all pending pictures if history contains only one of two image blocks', async () => {
    const phone = await start()
    const first = { type: 'image' as const, id: 'a', name: 'a.png', data: 'data:image/png;base64,YQ==' }
    const pictures = [first, { ...first, id: 'b', name: 'b.png', data: 'data:image/png;base64,Yg==' }]
    phone.transferFirstDraft(sessionId, { input: '', workDir: '', team: false, attachments: pictures }, '')
    const restored = reconcileFirstDraft(phone, sessionId, {
      connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
      messages: [{ type: 'user_text', id: 'other', content: 'Please analyze the attached image.',
        timestamp: 1, attachments: [first] }],
    })
    expect(restored?.attachments).toEqual(pictures)
  })

  it.each(['/other/notes.md', '/uploads/other-session/05e54b73-79e2-4959-9c8c-ef69b81d61ba-notes.md'])(
    'keeps the phone upload when the receipt refers to an unrelated path %s', async path => {
      const phone = await start()
      const file = { type: 'file' as const, id: 'upload', name: 'notes.md', data: 'data:text/plain;base64,YQ==' }
      phone.transferFirstDraft(sessionId, { input: '', workDir: '', team: false, attachments: [file] }, '')
      const display = extractRestoredUserDisplay('@"' + path + '" Please analyze the attached files.')
      const restored = reconcileFirstDraft(phone, sessionId, {
        connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
        messages: [{ type: 'user_text', id: 'other', ...display, timestamp: 1 }],
      })
      expect(restored?.attachments).toEqual([file])
    },
  )

  it('keeps a pending draft through a partial history and refuses a different attachment with the same text', async () => {
    const phone = await start()
    phone.transferFirstDraft(sessionId, {
      input: 'read', workDir: '', team: false,
      attachments: [{ type: 'file', id: 'f', name: 'notes.md', data: 'data:text/plain;base64,YQ==' }],
    }, '')
    const session = {
      connectionSnapshotReady: true, historyStatus: 'ready' as const, chatState: 'idle' as const,
      messages: [{ id: 'row', type: 'user_text' as const, content: 'read', timestamp: 1,
        attachments: [{ type: 'file' as const, name: 'different.md', path: '/p/different.md' }] }],
    }
    const historyPage = { nextCursor: 'older', hasMore: true, historyComplete: false,
      sourceVersion: 'page', scannedBytes: 1, omittedOversizedEntries: 0 }
    expect(reconcileFirstDraft(phone, sessionId, { ...session, historyPage })).toBeUndefined()
    expect(phone.getPendingFirstDraft(sessionId)?.input).toBe('read')
    expect(reconcileFirstDraft(phone, sessionId, session)?.attachments[0]?.name).toBe('notes.md')
  })

  it.each([
    ['a different path', [{ type: 'file', name: 'notes.md', path: '/other/notes.md' }]],
    ['a repeated attachment', [{ type: 'file', name: 'notes.md', path: '/p/notes.md' },
      { type: 'file', name: 'notes.md', path: '/p/notes.md' }]],
  ] as const)('keeps the original phone files when a same-text receipt has %s', async (_, files) => {
    const phone = await start()
    const attachments = [
      { id: 'first', type: 'file' as const, name: 'notes.md', path: '/p/notes.md' },
      { id: 'second', type: 'file' as const, name: 'second.md', path: '/p/second.md' },
    ]
    phone.transferFirstDraft(sessionId, { input: 'read', workDir: '', team: false, attachments }, '')
    const session = {
      connectionSnapshotReady: true, historyStatus: 'ready' as const, chatState: 'idle' as const,
      messages: [{ id: 'row', type: 'user_text' as const, content: 'read', timestamp: 1, attachments: [...files] }],
    }
    expect(reconcileFirstDraft(phone, sessionId, session)?.attachments).toEqual(attachments)
    expect(phone.getSessionDraft(sessionId)?.phoneFirstTurn).toEqual({ team: false })
  })

  it('confirms a phone file without a caption when history uses the file placeholder', async () => {
    const phone = await start()
    const file = { type: 'file' as const, id: 'upload', name: 'notes 1.md', data: 'data:text/plain;base64,YQ==' }
    phone.transferFirstDraft(sessionId, { input: '', workDir: '', team: false, attachments: [file] }, '')
    const path = '/uploads/' + sessionId + '/05e54b73-79e2-4959-9c8c-ef69b81d61ba-notes_1.md'
    const row = extractRestoredUserDisplay('@"' + path + '" Please analyze the attached files.')
    reconcileFirstDraft(phone, sessionId, {
      connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle',
      messages: [{ id: 'row', type: 'user_text', timestamp: 1, ...row }],
    })
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
  })

  it.each(['photo', 'photo only', 'different photo', 'different file'])(
    'reconciles a phone JPEG after the server normalizes its upload name (%s)', async scenario => {
      const phone = await start()
      const image = {
        type: 'image' as const, id: 'photo', name: 'review.JPG',
        data: 'data:image/jpeg;base64,YQ==', mimeType: 'image/jpeg',
      }
      const input = scenario === 'photo only' ? '' : 'inspect'
      phone.transferFirstDraft(sessionId, { input, workDir: '', team: false, attachments: [image] }, '')
      const name = scenario === 'different file' ? 'other.jpeg' : 'review.jpeg'
      const data = scenario === 'different photo' ? 'Yg==' : 'YQ=='
      const sourcePath = '/uploads/' + sessionId + '/05e54b73-79e2-4959-9c8c-ef69b81d61ba-' + name
      const messages = mapHistoryMessagesToUiMessages([{
        type: 'user', id: 'received', timestamp: '2026-12-29T20:00:00.000Z',
        content: [
          { type: 'text', text: input || 'Please analyze the attached image.' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
          { type: 'text', text: '[Image source: ' + sourcePath + ']' },
        ],
      }])
      expect(messages).toMatchObject([{ attachments: [{ name, path: sourcePath }] }])
      const restored = reconcileFirstDraft(phone, sessionId, {
        connectionSnapshotReady: true, historyStatus: 'ready', chatState: 'idle', messages,
      })
      if (scenario.startsWith('different')) expect(restored?.attachments).toEqual([image])
      else expect(phone.hasSessionDraft(sessionId)).toBe(false)
    },
  )

  it('confirms a named native upload only when the replay has no conflicting bytes', async () => {
    const phone = await start()
    const file = { type: 'file' as const, name: 'notes.md' }
    const draft = {
      input: 'read', workDir: '', team: false,
      attachments: [{ ...file, id: 'upload', data: 'data:text/plain;base64,YQ==' }],
    }
    const row = { id: 'row', type: 'user_text' as const, content: 'read', timestamp: 1 }
    const session = { connectionSnapshotReady: true, historyStatus: 'ready' as const, chatState: 'idle' as const }
    phone.transferFirstDraft(sessionId, draft, '')
    const different = { ...file, data: 'data:text/plain;base64,Yg==' }
    expect(reconcileFirstDraft(phone, sessionId, {
      ...session, messages: [{ ...row, attachments: [different] }],
    })?.attachments).toEqual(draft.attachments)
    phone.transferFirstDraft(sessionId, draft, '')
    expect(reconcileFirstDraft(phone, sessionId, {
      ...session, messages: [{ ...row, attachments: [file] }],
    })).toBeUndefined()
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
  })

  it('moves the submitted project snapshot to its actual session before the first send', async () => {
    const phone = await start()
    const draft = {
      input: 'run', workDir: '/private/project', team: true, mentions: [],
      attachments: [{ type: 'file' as const, id: 'file1', name: 'guide.md', data: 'data:text/plain;base64,YQ==' }],
    }
    phone.saveNewDraft(draft, draft.workDir)
    phone.transferFirstDraft(sessionId, draft, draft.workDir)
    expect(phone.getProjectDraft(draft.workDir)).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)).toBeUndefined()
    expect(outbound).toHaveLength(2)
    expect(outbound[1]).toMatchObject({ type: 'sessionDraft', sessionId, fromProject: draft.workDir })
    expect(outbound[1]).not.toHaveProperty('attachments')
    expect(outbound.some(message => message.type === 'send')).toBe(false)
    const state = { historyStatus: 'ready' as const, connectionSnapshotReady: true, chatState: 'idle' as const, messages: [] }
    expect(reconcileFirstDraft(phone, sessionId, { ...state, historyStatus: 'loading' })).toBeUndefined()
    expect(reconcileFirstDraft(phone, sessionId, { ...state, isPreparingTurn: true })).toBeUndefined()
    expect(reconcileFirstDraft(phone, sessionId, { ...state, connectionSnapshotReady: false })).toBeUndefined()
    expect(reconcileFirstDraft(phone, sessionId, { ...state, chatState: 'thinking' })).toBeUndefined()
    expect(reconcileFirstDraft(phone, sessionId, state)).toMatchObject({
      input: 'run', agentTeam: true, attachments: draft.attachments,
    })
    expect(reconcileFirstDraft(phone, sessionId, state)).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)?.input).toBe('run')
    expect(outbound.some(message => message.type === 'send')).toBe(false)
  })

  it('restores a refused first send on the same session with its project files and no pending receipt', async () => {
    const phone = await start()
    const origin = '/private/project'
    const draft = {
      input: 'review', workDir: origin + '/notes', team: true, origin,
      attachments: [{ type: 'file' as const, id: 'file1', name: 'guide.md', data: 'data:text/plain;base64,YQ==' }],
    }
    phone.saveNewDraft(draft, origin)
    const repository = { branch: 'review', worktree: true }
    phone.transferFirstDraft(sessionId, draft, origin, '/agent reviewer review', repository)
    expect(outbound.at(-1)).toMatchObject({ type: 'sessionDraft', sessionId, fromProject: origin })
    expect(phone.getPendingFirstDraft(sessionId)?.pendingFirstSend).toBe('/agent reviewer review')
    const retry = phone.restoreFirstDraft(sessionId)
    expect(phone.getProjectDraft(origin)).toBeUndefined()
    expect(phone.newDraft).toBeUndefined()
    expect(phone.getPendingFirstDraft(sessionId)).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)).toBe(retry)
    expect(retry).toMatchObject({ input: 'review', attachments: draft.attachments, repository, retryFirstSend: true })
    expect(outbound.at(-1)).toMatchObject({ type: 'sessionDraft', sessionId })
    expect(outbound.at(-1)).not.toHaveProperty('attachments')
    expect(outbound.some(event => event.type === 'send')).toBe(false)
  })

  it('restores a refused first send with its project files and leaves no pending receipt', async () => {
    const phone = await start()
    const origin = '/private/project'
    const draft = {
      input: 'review', workDir: origin + '/notes', team: true, origin,
      attachments: [{ type: 'file' as const, id: 'file1', name: 'guide.md', data: 'data:text/plain;base64,YQ==' }],
    }
    phone.saveNewDraft(draft, origin)
    const send = vi.fn(() => {
      expect(outbound.at(-1)).toMatchObject({ type: 'sessionDraft', sessionId, fromProject: origin })
      expect(phone.getPendingFirstDraft(sessionId)?.pendingFirstSend).toBe('/agent reviewer review')
      return false
    })
    expect(phone.transferFirstDraft(sessionId, draft, origin, '/agent reviewer review', send)).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(phone.getProjectDraft(origin)).toBe(draft)
    expect(phone.newDraft).toBe(draft)
    expect(phone.draftSessionId).toBe(sessionId)
    expect(phone.getPendingFirstDraft(sessionId)).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)).toBeUndefined()
    expect(outbound.at(-2)).toMatchObject({ type: 'draft', origin, attachments: JSON.stringify(draft.attachments) })
    expect(outbound.at(-1)).toEqual({ type: 'sessionDraft', sessionId, composer: null })
  })

  it('keeps only the session receipt when a legacy first send throws after dispatch', async () => {
    const started = renderer.initializePhoneWorkspace()
    const origin = '/private/project'
    const composer = JSON.stringify({ input: 'inspect', workDir: origin, team: false })
    const attachments = '[{"name":"old.md"}]'
    receive({ type: 'welcome', ...localDevice, composer, attachments })
    await started
    const phone = renderer.getPhoneWorkspace()!
    const send = vi.fn(() => { throw new Error('delivery unknown') })
    expect(() => phone.transferFirstDraft(sessionId, phone.newDraft!, origin, 'inspect', send)).toThrow('delivery unknown')
    expect(send).toHaveBeenCalledTimes(1)
    expect(phone.newDraft).toBeUndefined()
    expect(phone.getProjectDraft(origin)).toBeUndefined()
    expect(phone.getPendingFirstDraft(sessionId)).toMatchObject({ input: 'inspect', attachments: [{ name: 'old.md' }] })
    expect(outbound.at(-2)).toMatchObject({ type: 'sessionDraft', sessionId, attachments })
    expect(outbound.at(-1)).toEqual({ type: 'draft', composer: null })
  })

  it.each([
    { durableDrafts: true, transcriptMessageId: 'peer', picture: true },
    { durableDrafts: true, transcriptMessageId: undefined, picture: false },
    { durableDrafts: false, transcriptMessageId: 'peer', picture: false },
    { durableDrafts: false, transcriptMessageId: undefined, picture: true },
  ])('keeps an unidentified first draft after restart despite a same-text row %o', async ({ durableDrafts, transcriptMessageId, picture }) => {
    const composer = JSON.stringify({ input: 'run', pendingFirstSend: true })
    const files = picture ? [{ type: 'image', id: 'image', name: 'photo.png', data: 'data:image/png;base64,YQ==' }] : []
    const phone = await start({
      ...localDevice, durableDrafts,
      sessionDrafts: { [sessionId]: { composer, attachments: JSON.stringify(files) } },
    })
    const messages = [{ id: 'other', type: 'user_text' as const, content: 'run', timestamp: 1, transcriptMessageId }]
    const state = { historyStatus: 'ready' as const, connectionSnapshotReady: true, chatState: 'idle' as const, messages }
    const historyPage = { nextCursor: 'older', hasMore: true, historyComplete: false, sourceVersion: 'page', scannedBytes: 1, omittedOversizedEntries: 0 }
    expect(reconcileFirstDraft(phone, sessionId, { ...state, historyPage })).toBeUndefined()
    expect(phone.getPendingFirstDraft(sessionId)?.attachments).toEqual(files)
    expect(outbound).toEqual([])
    expect(reconcileFirstDraft(phone, sessionId, state)).toMatchObject({ input: 'run', retryFirstSend: true, attachments: files })
    expect(reconcileFirstDraft(phone, sessionId, state)).toBeUndefined()
    expect(outbound).toEqual([expect.objectContaining({ type: 'sessionDraft', sessionId, composer: expect.any(String) })])
    expect(phone.getSessionDraft(sessionId)?.attachments).toEqual(files)
  })

  it('checks the original session on restart and never reopens or sends a confirmed first draft', async () => {
    const started = renderer.initializePhoneWorkspace()
    const composer = JSON.stringify({ input: 'run', pendingFirstSend: true, pendingFirstUuid: 'confirmed' })
    receive({ type: 'welcome', ...localDevice, sessionDrafts: { [sessionId]: { composer } } })
    await started
    const phone = renderer.getPhoneWorkspace()!
    const row = { id: 'msg', timestamp: 1, type: 'user_text' as const, content: 'run', transcriptMessageId: 'confirmed' }
    const state = { historyStatus: 'ready' as const, connectionSnapshotReady: true, chatState: 'idle' as const }
    expect(phone.getSessionDraft(sessionId)).toBeUndefined()
    expect(phone.hasSessionDraft(sessionId)).toBe(true)
    expect(phone.firstDraftSessionIds()).toEqual([sessionId])
    expect(reconcileFirstDraft(phone, sessionId, { ...state, messages: [{ ...row, awaitingReplay: true }] })).toBeUndefined()
    expect(outbound).toEqual([{ type: 'hello' }])
    expect(reconcileFirstDraft(phone, sessionId, { ...state, messages: [row] })).toBeUndefined()
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
    expect(reconcileFirstDraft(phone, sessionId, { ...state, messages: [] })).toBeUndefined()
    expect(outbound).toEqual([{ type: 'hello' }, { type: 'sessionDraft', sessionId, composer: null }])
  })

  it('only accepts the recorded UUID for a pending first turn after reopening the view', async () => {
    const composer = JSON.stringify({ input: 'run', pendingFirstSend: true, pendingFirstUuid: 'mine' })
    const phone = await start({ ...localDevice, sessionDrafts: { [sessionId]: { composer } } })
    const row = { id: 'msg', timestamp: 1, type: 'user_text' as const, content: 'run' }
    const state = { historyStatus: 'ready' as const, connectionSnapshotReady: true, chatState: 'thinking' as const }
    for (const transcriptMessageId of ['other', undefined]) {
      reconcileFirstDraft(phone, sessionId, { ...state, messages: [{ ...row, transcriptMessageId }] })
      expect(phone.getPendingFirstDraft(sessionId)?.input).toBe('run')
    }
    reconcileFirstDraft(phone, sessionId, {
      ...state, messages: [{ ...row, transcriptMessageId: 'mine', content: 'normalized by the host' }],
    })
    expect(phone.hasSessionDraft(sessionId)).toBe(false)
  })

  it('drops the prior turn UUID when a first send returns to its editor', async () => {
    const composer = JSON.stringify({ input: 'run', pendingFirstSend: true, pendingFirstUuid: 'mine' })
    const phone = await start({ ...localDevice, sessionDrafts: { [sessionId]: { composer } } })
    const retry = phone.restoreFirstDraft(sessionId)!
    expect(retry.pendingFirstUuid).toBeUndefined()
    phone.markFirstDraftPending(sessionId, retry, 'run')
    expect(phone.getPendingFirstDraft(sessionId)?.pendingFirstUuid).toBeUndefined()
  })

  it('keeps a newer session draft ahead of a delayed first turn receipt', async () => {
    const phone = await start()
    phone.transferFirstDraft(sessionId, { input: 'first', attachments: [], workDir: '', team: false }, '')
    phone.saveSessionDraft(sessionId, { input: 'second', attachments: [] })
    expect(phone.getPendingFirstDraft(sessionId)?.input).toBe('first')
    expect(phone.getSessionDraft(sessionId)?.input).toBe('second')
    const messages = [{ id: 'user', timestamp: 1, type: 'user_text' as const, content: 'first' }]
    expect(reconcileFirstDraft(phone, sessionId, {
      historyStatus: 'ready', connectionSnapshotReady: true, chatState: 'idle', messages,
    })).toBeUndefined()
    expect(phone.getSessionDraft(sessionId)?.input).toBe('second')
    expect(phone.getPendingFirstDraft(sessionId)).toBeUndefined()
    expect(JSON.stringify(outbound.at(-1))).not.toContain('pendingFirstSend')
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
    phone.navigate('settings', 'permissions')
    phone.navigate('dashboard')
    phone.setBackEnabled(true)
    receive({ type: 'back' })
    expect(back).toHaveBeenCalledOnce()
    phone.setBackEnabled(false)
    phone.navigate('hosts')
    expect(outbound.splice(0)).toEqual([
      { type: 'files', sessionId },
      { type: 'navigate', page: 'settings' },
      { type: 'navigate', page: 'settings', section: 'permissions' },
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

  it.each([false, true])('hands off paired native settings rows once, including before the page mounts (remote=%s)', async remote => {
    const phone = await start({ name: 'Computer', remote })
    const navigate = vi.fn()
    const stop = phone.onNativeMenuNavigate(navigate)
    for (const [control, title] of [
      ['permission', 'settings.general.defaultPermissionTitle'],
      ['effort', 'settings.general.effortDefaultLabel'],
      ['autoQuestion', 'settings.general.autoQuestionEnabled'],
    ] as const) {
      receive({ type: 'settings', tab: 'general', control })
      expect(navigate).toHaveBeenLastCalledWith('settings')
      expect(phone.takeSettingsControl()).toBe(title)
      expect(phone.takeSettingsControl()).toBeUndefined()
    }
    receive({ type: 'settings', tab: 'general', control: 'permission' })
    receive({ type: 'settings', tab: 'general' })
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'effort' })
    receive({ type: 'settings', tab: 'providers', control: 'permission' })
    expect(navigate).toHaveBeenLastCalledWith('providers')
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'constructor' } as unknown as WorkspaceEvent)
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'autoQuestion' })
    stop()
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'effort' })
    expect(phone.takeSettingsControl()).toBeUndefined()
    expect(outbound).toEqual([])
  })

  it('locates local device settings once and keeps unqualified navigation at the tab level', async () => {
    const phone = await start()
    const navigate = vi.fn()
    phone.onNativeMenuNavigate(navigate)
    receive({ type: 'settings', tab: 'general', control: 'permission' })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('settings')
    expect(phone.takeSettingsControl()).toBe('settings.general.defaultPermissionTitle')
    receive({ type: 'settings', tab: 'general' })
    expect(phone.takeSettingsControl()).toBeUndefined()
  })

  it('retires native settings targets with their menu listener and device', async () => {
    const phone = await start({ name: 'Computer' })
    const { endConnection } = await import('../api/connectionLifetime')
    const release = phone.onNativeMenuNavigate(vi.fn())
    receive({ type: 'settings', tab: 'general', control: 'permission' })
    endConnection()
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'effort' })
    phone.onNativeMenuNavigate(vi.fn())
    expect(phone.takeSettingsControl()).toBeUndefined()
    receive({ type: 'settings', tab: 'general', control: 'permission' })
    release()
    expect(phone.takeSettingsControl()).toBe('settings.general.defaultPermissionTitle')
    receive({ type: 'settings', tab: 'general', control: 'autoQuestion' })
    window.dispatchEvent(new Event('pagehide'))
    expect(phone.takeSettingsControl()).toBeUndefined()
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
    const { connectionSignal } = await import('../api/connectionLifetime')
    const original = connectionSignal()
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
    expect(original.aborted).toBe(true)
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

describe('question replies over the native port', () => {
  async function openQuestion(remote: boolean) {
    await start({ name: 'Fixture', remote })
    const { useChatStore } = await import('../stores/chatStore')
    const chat = useChatStore.getState()
    chat.connectToSession(sessionId, { minimalBootstrap: true, prewarm: false })
    const id = takeId('connect')
    const question = { type: 'permission_request', requestId: 'q', toolUseId: 'tool', toolName: 'AskUserQuestion', input: {} }
    const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: ['q'], turnActive: true }
    const open = (id: number) => {
      receive({ type: 'open', id })
      receive({ type: 'message', id, data: JSON.stringify(question) })
      receive({ type: 'message', id, data: JSON.stringify(snapshot) })
    }
    open(id)
    return { chat, id, open, pending: () => chat.getSession(sessionId).pendingPermission }
  }

  it('keeps a 900 KiB image editable before a remote write, but locks a posted retry with no receipt', async () => {
    const { chat, id, open, pending } = await openQuestion(true)
    const { useUIStore } = await import('../stores/uiStore')
    const answer = (data: string) => chat.respondToPermission(sessionId, 'q', true, {
      updatedInput: { answers: { Which: '蓝色' } },
      attachments: [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,' + data }],
    })
    expect(answer(btoa('x'.repeat(900 * 1024)))).toBe(false)
    expect(outbound).toHaveLength(0)
    expect(pending()?.submitting).not.toBe(true)
    expect(useUIStore.getState().toasts.at(-1)?.message).toContain('1 MiB')
    expect(answer('YQ==')).toBe(true)
    expect(outbound.splice(0)).toEqual([{ type: 'send', id, data: expect.stringContaining('"permission_response"') }])
    receive({ type: 'closed', id })
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = takeId('connect')
    open(replacement)
    receive({ type: 'message', id: replacement, data: '{"type":"session_state","turnState":"running"}' })
    expect(pending()).toMatchObject({ submitting: true, approvalError: 'permission.outcomeUnknown' })
    expect(answer('YQ==')).toBe(false)
    expect(outbound).toEqual([{ type: 'send', id: replacement, data: '{"type":"sync_state"}' }])
  })

  it.each([1, 8])('measures the exact UTF-8 approval frame against the exclusive %i MiB limit', async limit => {
    const { chat, id } = await openQuestion(limit === 1)
    const frame = { type: 'permission_response', requestId: 'q', allowed: false, denyMessage: '问"🌏' }
    const remaining = limit * 1024 * 1024 - new TextEncoder().encode(JSON.stringify(frame)).length
    const send = (denyMessage: string) => chat.respondToPermission(sessionId, 'q', false, { denyMessage })
    frame.denyMessage += 'x'.repeat(remaining - 1)
    expect(send(frame.denyMessage + 'x')).toBe(false)
    expect(outbound).toHaveLength(0)
    expect(send(frame.denyMessage)).toBe(true)
    expect(outbound).toEqual([{ type: 'send', id, data: JSON.stringify(frame) }])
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
