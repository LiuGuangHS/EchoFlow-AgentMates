import { Blob } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { ScriptTarget, transpile } from 'typescript'
import { runInNewContext } from 'node:vm'
import registration from '../../src/server/__tests__/fixtures/echoflowsihub-oauth-app.json'
import { ELECTRON_EVENT_CHANNELS, ELECTRON_IPC_CHANNELS } from './ipc/channels'
import { isElectronIpcChannel, validateElectronIpcPayload } from './ipc/capabilities'
import { EchoFlowLoginViewHost } from './services/echoFlowLoginView'
import {
  ECHOFLOW_LOGIN_PROFILES, EchoFlowLoginSession, loginBootstrapVerdict, readPageIdentity, siteCookieHeader,
  type EchoFlowLoginSessionDeps,
} from './services/echoFlowLogin'
import { resolveSiteIdentity } from './services/echoFlowSiteIdentity'
import { openEchoFlowSiHubLogin } from './services/echoFlowSiHubLogin'
import { normalizeExternalUrl } from './services/shell'
import { createElectronHost } from '../src/lib/desktopHost/electronHost'
import { createSiHubLoginDiagnostics } from '../src/lib/siHubAuthorization'
import { DeepLinkHandler } from './services/deepLinkHandler'
import { describe, expect, it, vi } from 'vitest'
import {
  configureLocalServerRequestAuth,
  configurePreviewSessionPermissions,
  createPreviewSessionPartition,
  isAllowlistedMainRendererMediaRequest,
} from './services/previewSession'
import { applyWorkspaceBrowserAttachPolicy } from './services/workspaceBrowserGuest'
import {
  WORKSPACE_BROWSER_INITIAL_SRC,
  WORKSPACE_BROWSER_PARTITION,
} from '../src/lib/workspace/browserGuestContract'

const desktopRoot = existsSync(path.resolve(process.cwd(), 'electron', 'main.ts'))
  ? process.cwd()
  : path.resolve(process.cwd(), 'desktop')
const mainSource = readFileSync(path.join(desktopRoot, 'electron', 'main.ts'), 'utf8')
const previewServiceSource = mainSource.slice(
  mainSource.indexOf('function getPreviewService()'),
  mainSource.indexOf('function getPetWindowController()'),
)
const mainWindowSource = mainSource.slice(
  mainSource.indexOf('async function createMainWindow()'),
  mainSource.indexOf('if (!acquireSingleInstanceLock'),
)
// The workspace browser is the app's *second* host for arbitrary remote pages,
// and it sits after the pet controller, so neither slice above covers it. It
// needs its own, or the boundary it relies on could be undone silently.
const workspaceBrowserServiceSource = mainSource.slice(
  mainSource.indexOf('function getWorkspaceBrowserService()'),
  mainSource.indexOf('function registerIpcHandlers('),
)

// Run the real IPC validators, login owners, external browser bridge and deep-link receiver.
function loginIpc() {
  const start = mainSource.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.echoFlowLoginOpen')
  const source = mainSource.slice(mainSource.indexOf('const echoFlowLoginView ='), mainSource.indexOf('function getEchoFlowLoginSession(')) +
    mainSource.slice(mainSource.indexOf('async function readStoredEchoFlow'), mainSource.indexOf('async function readEchoFlowLoginCredential(')) +
    mainSource.slice(mainSource.indexOf('async function signOutEchoFlowSiteSession('), mainSource.indexOf('function getDeepSeekHarnessRuntime(')) +
    mainSource.slice(mainSource.indexOf('function currentWindow('), mainSource.indexOf('function emitNotificationAction(')) +
    mainSource.slice(start, mainSource.indexOf('const canReceiveConfigImport', start))
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
  const notifications = new EventEmitter()
  const send = vi.fn((channel: string, payload: unknown) => { notifications.emit(channel, payload) })
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false, send })
  const event = { sender, senderFrame: sender.mainFrame }
  const owner = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const external = vi.fn()
  const diagnostic = vi.fn()
  const getServerUrl = vi.fn(async () => 'http://127.0.0.1:3456')
  const remote = { activeId: 'local' }
  const station = vi.fn<typeof fetch>()
  const clearCookies = vi.fn(async (_endpoint: string) => {})
  const readCookies = vi.fn(async (): Promise<{ name: string; value: string }[]> => [])
  const clearStorage = vi.fn(async (_endpoint: string) => {})
  const session = new EchoFlowLoginSession({
    profiles: ECHOFLOW_LOGIN_PROFILES, clearCookies, clearStorage,
    createWindow: vi.fn(), readCredential: vi.fn(), verifySession: vi.fn(),
  })
  const clear = vi.fn(session.clear.bind(session))
  let acceptMain!: (userId?: string) => void
  const native = vi.fn((_endpoint: string, signal: AbortSignal, verified?: (userId: string) => void) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
    acceptMain = userId => {
      if (userId) verified?.(userId)
      resolve('authenticated')
    }
  }))
  const context = {
    ELECTRON_IPC_CHANNELS, ELECTRON_EVENT_CHANNELS, ECHOFLOW_SIHUB_NAME: 'SiHub',
    isElectronIpcChannel, validateElectronIpcPayload, EchoFlowLoginViewHost, openEchoFlowSiHubLogin, createSiHubLoginDiagnostics,
    ipcMain: { handle: handlers.set.bind(handlers) }, BrowserWindow: { fromWebContents: () => owner },
    mainWindow: owner, isQuitting: false, browserWindows: new Set(), petWindowController: null,
    readEchoFlowSiteCookies: readCookies,
    dataMigration: null, areStorageWritesFrozen: () => false, hostOperations: new Set(),
    getRemoteHosts: () => remote, echoFlowRestores: new Map(), getEchoFlowLoginSession: () => ({ open: native, clear }),
    fetch: station, AbortSignal,
    getServerRuntime: () => ({ getServerUrl, getLocalAccessToken: () => 'fixture-local' }),
    appendHostDiagnostic: diagnostic, electronHostDiagnosticsFile: () => 'mock-log', process: { env: {} },
    echoFlowSiteBridgeToken: 'fixture-bridge', openBrowserUrl: async (url: string) => { await external(normalizeExternalUrl(url)) },
  }
  runInNewContext(transpile(source, { target: ScriptTarget.ES2022 }), context)
  let state = 'i'.repeat(43)
  const redirectUri = registration.redirect_uri
  const authorize = new URL('https://expapi.echoflowai.cc/app-oauth/authorize')
  authorize.search = new URLSearchParams({
    client_id: registration.client_id, scope: registration.required.join(' '), state,
    response_type: 'code', redirect_uri: redirectUri, code_challenge_method: 'S256', code_challenge: 'c'.repeat(43),
  }).toString()
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url).endsWith('/browser-start')) {
      if (external.mock.calls.length) state = 'j'.repeat(43)
      authorize.searchParams.set('state', state)
      return Response.json({ authorizeUrl: authorize.href, redirectUri, state })
    }
    return Response.json({ ok: true })
  })
  const links = new DeepLinkHandler(vi.fn())
  const { echoFlow } = createElectronHost({
    invoke: <T>(channel: string, payload?: unknown) => handlers.get(channel)!(event, payload) as Promise<T>,
    async subscribe(channel, handler) {
      notifications.on(channel, handler)
      return () => { notifications.off(channel, handler) }
    },
  })
  return {
    event, context, owner, remote, native, external, send, request, diagnostic, getServerUrl, acceptMain: (id?: string) => acceptMain(id),
    openMain: echoFlow.openMainLogin!, readCookies,
    open: (endpoint: Parameters<typeof echoFlow.openLogin>[0], id: string) => echoFlow.openLogin(endpoint, id, null),
    reopen: echoFlow.reopenLoginBrowser!, onBrowserOpened: echoFlow.onEchoFlowSiHubBrowserOpened!,
    check: echoFlow.checkLogin!, cancel: echoFlow.cancelLogin, restored: echoFlow.whenAccountRestored,
    onSyncFailed: echoFlow.onEchoFlowSiHubSyncFailed!,
    station, clear, clearCookies, clearStorage, signOut: echoFlow.signOut,
    legacySignOut: (payload?: unknown) => handlers.get(ELECTRON_IPC_CHANNELS.echoFlowSignOut)!(event, payload),
    callback: (value = state) => links.handle('echoflowcode://oauth/callback?code=fixture-code&state=' + value),
    async dispose() {
      owner.emit('closed')
      await Promise.allSettled(context.hostOperations)
      notifications.removeAllListeners()
      request.mockRestore()
    },
  }
}

describe('Electron preview security boundary', () => {
  it('publishes Antigravity identity changes and reads a fresh runtime snapshot for each server', () => {
    const cli = mainSource.slice(mainSource.indexOf('const antigravityCli = new AntigravityCli('), mainSource.indexOf('let deepSeekHarnessWindow'))
    const install = mainSource.match(/^app\.once\('will-quit', installAntigravityRuntime\(.*$/m)?.[0]
    expect(install).toBeDefined()
    const refreshRuntime = vi.fn().mockReturnValueOnce({ epoch: 1 }).mockReturnValueOnce({ epoch: 2 })
    const dispose = vi.fn()
    const context = {
      app: { getVersion: () => 'fixture', once: vi.fn() }, openExternalUrl: vi.fn(),
      publishAntigravityRuntime: vi.fn(),
      AntigravityCli: vi.fn(function (_options: unknown) { return { refreshRuntime } }),
      installAntigravityRuntime: vi.fn((_source: () => unknown) => dispose),
    }
    runInNewContext(cli + '\n' + install, context)
    expect(context.AntigravityCli).toHaveBeenCalledWith(expect.objectContaining({ onIdentityChange: context.publishAntigravityRuntime }))
    const source = context.installAntigravityRuntime.mock.calls[0]![0]
    expect(source()).toEqual({ epoch: 1 })
    expect(source()).toEqual({ epoch: 2 })
    expect(context.app.once).toHaveBeenCalledWith('will-quit', dispose)
  })
  it('decodes bounded pet WebP bytes in an isolated app renderer, including when only the pet remains', async () => {
    const start = mainSource.indexOf('function getPetWindowController()')
    const source = mainSource.slice(start, mainSource.indexOf('function activeWorkspaceBrowserUrl()', start))
    const data = readFileSync(path.join(desktopRoot, 'src/assets/pets/bubu-fix/spritesheet.webp'))
    const close = vi.fn()
    const decode = vi.fn(async (blob: Blob) => {
      expect(blob.type).toBe('image/webp')
      if (!Buffer.from(await blob.arrayBuffer()).equals(data)) throw new Error('Invalid WebP')
      return { width: 1536, height: 2288, close }
    })
    const executeJavaScriptInIsolatedWorld = vi.fn((world: number, scripts: { code: string }[]) => {
      expect(world).toBeGreaterThan(999)
      return runInNewContext(scripts[0]!.code, {
        Blob,
        Uint8Array: { fromBase64: (value: string) => Buffer.from(value, 'base64') },
        createImageBitmap: decode,
      })
    })
    const mainWindow = { isDestroyed: vi.fn(() => false), webContents: { executeJavaScriptInIsolatedWorld } }
    const pet = { isDestroyed: () => false, webContents: { executeJavaScriptInIsolatedWorld } }
    const guest = { isDestroyed: () => false, webContents: { executeJavaScriptInIsolatedWorld: vi.fn() } }
    const context = {
      mainWindow,
      BrowserWindow: { getAllWindows: vi.fn(() => [guest, pet]) },
      petWindowController: { owns: (window: unknown) => window === pet },
      nativeImage: { createFromBuffer: vi.fn(() => ({ getSize: () => ({ width: 0, height: 0 }) })) },
      createCustomPetCatalogLoader: (load: unknown) => load,
      loadCustomPets: (options: { inspectImageSize: unknown }) => options.inspectImageSize,
    }
    const inspect = runInNewContext(transpile(source + '\nloadCustomPetCatalog()', {
      target: ScriptTarget.ES2022,
    }), context)
    await expect(inspect({ data, mimeType: 'image/webp' })).resolves.toEqual({ width: 1536, height: 2288 })
    expect(context.BrowserWindow.getAllWindows).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    mainWindow.isDestroyed.mockReturnValue(true)
    await expect(inspect({ data, mimeType: 'image/webp' })).resolves.toEqual({ width: 1536, height: 2288 })
    expect(close).toHaveBeenCalledTimes(2)
    await expect(inspect({ data: data.subarray(0, 120), mimeType: 'image/webp' })).rejects.toThrow('Invalid WebP')
    expect(guest.webContents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
    expect(context.nativeImage.createFromBuffer).not.toHaveBeenCalled()
    context.BrowserWindow.getAllWindows.mockReturnValue([guest])
    expect(() => inspect({ data, mimeType: 'image/webp' })).toThrow('No application renderer')
    const png = Buffer.from('fixture')
    inspect({ data: png, mimeType: 'image/png' })
    expect(context.nativeImage.createFromBuffer).toHaveBeenCalledWith(png)
  })

  it('keeps packaged login and application badge actions on the live main frame', () => {
    const start = mainSource.indexOf('function desktopSettingsWindow(')
    const handlers = mainSource.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.runtimeGetLaunchAtLogin,')
    const source = mainSource.slice(start, mainSource.indexOf('function registerHandler', start)) +
      mainSource.slice(handlers, mainSource.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.powerGetIdleActionState', handlers))
    const registered = new Map<string, (event: unknown, payload?: unknown) => unknown>()
    const mainFrame = {}
    const sender = { mainFrame }
    const context = {
      app: {}, nativeImage: {}, mainWindow: { webContents: sender, isDestroyed: () => false }, isQuitting: false,
      launchAtLogin: { get: vi.fn(), set: vi.fn() }, setNotificationBadge: vi.fn(), ELECTRON_IPC_CHANNELS,
      registerHandler: registered.set.bind(registered),
    }
    runInNewContext(transpile(source, { target: ScriptTarget.ES2022 }), context)
    expect(registered.size).toBe(3)
    for (const call of registered.values()) {
      expect(() => call({ sender: { mainFrame }, senderFrame: mainFrame })).toThrow('Main desktop frame')
      expect(() => call({ sender, senderFrame: {} })).toThrow('Main desktop frame')
      context.isQuitting = true
      expect(() => call({ sender, senderFrame: mainFrame })).toThrow('Main desktop frame')
      context.isQuitting = false
    }
    const event = { sender, senderFrame: mainFrame }
    const settings = { enabled: true, hidden: true }
    registered.get(ELECTRON_IPC_CHANNELS.runtimeGetLaunchAtLogin)!(event)
    registered.get(ELECTRON_IPC_CHANNELS.runtimeSetLaunchAtLogin)!(event, settings)
    registered.get(ELECTRON_IPC_CHANNELS.notificationSetBadgeCount)!(event, 4)
    expect(context.launchAtLogin.get).toHaveBeenCalledOnce()
    expect(context.launchAtLogin.set).toHaveBeenCalledTimes(1)
    expect(context.launchAtLogin.set).toHaveBeenCalledWith(settings)
    expect(context.setNotificationBadge).toHaveBeenCalledTimes(1)
    expect(context.setNotificationBadge).toHaveBeenCalledWith(context.app, context.mainWindow, context.nativeImage, 4)
  })

  it('rejects a still-running local sidecar as an automation target after switching to a remote workspace', () => {
    const context = {
      isQuitting: false, dataMigration: null, areStorageWritesFrozen: () => false, remoteHosts: { activeId: 'local' },
      mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false } },
      serverRuntime: { getActiveServerUrl: () => 'http://127.0.0.1:1' },
    }
    const source = mainSource.slice(mainSource.indexOf('function activeWorkspaceBrowserUrl()'), mainSource.indexOf('function workspaceBrowserDownloadsDir()'))
    const active = runInNewContext(source + '\nactiveWorkspaceBrowserUrl', context)
    expect(active()).toBe('http://127.0.0.1:1')
    context.remoteHosts.activeId = 'remote'
    expect(active()).toBeNull()
  })
  it('blocks unsafe startup without offering alternate profile selection', () => {
    expect(mainSource.startsWith("import './storageBootstrap'")).toBe(true)
    const bootstrap = readFileSync(path.join(desktopRoot, 'electron/storageBootstrap.ts'), 'utf8')
    const failure = bootstrap.slice(bootstrap.indexOf('} catch (error) {'))
    expect(failure).toContain('dialog.showErrorBox(')
    expect(failure).toContain('app.exit(1)')
    expect(failure).toContain('process.exit(1)')
    expect(failure).not.toContain('showMessageBox')
    expect(failure).not.toContain('relaunch')
    expect(bootstrap).not.toContain('BrowserWindow')
    expect(bootstrap).not.toContain('prepareProfileRecovery')
    expect(bootstrap).not.toContain('tmpdir')
    const ready = mainSource.slice(mainSource.indexOf('app.whenReady().then(async () => {'))
    expect(ready).not.toContain('getDataMigration().recover()')
    expect(ready).not.toContain('failValidation()')
  })
  it('wires native navigation through the main-frame-only queue and current tray state', () => {
    const navigationHandler = mainSource.slice(
      mainSource.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.windowTakeNativeMenuNavigation'),
      mainSource.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.echoFlowLoginOpen'),
    )
    expect(navigationHandler).toContain('requireMainWindow(event)')
    expect(navigationHandler).toContain('event.senderFrame !== event.sender.mainFrame')
    expect(navigationHandler).toContain('return nativeMenuNavigation.take()')
    expect(mainSource).toContain("openSettings: () => nativeMenuNavigation.navigate('settings')")
    expect(mainSource).toContain("openMobileConnection: () => nativeMenuNavigation.navigate('mobile-connection')")
    expect(mainSource).toContain('process.platform, nativeMenuNavigation.navigate)')
    expect(mainSource).toContain("onServerReady: () => {\n      updateTrayServiceStatus('ready')")
    expect(mainSource).toContain("onServerUnavailable: () => {\n      updateTrayServiceStatus('unavailable')")
    expect(mainSource).toContain('function broadcastLocaleChanged(locale: Locale) {\n  trayController?.update({ locale })')
    expect(mainSource).toContain('trayController?.update({ serviceStatus: trayServiceStatus })')
  })
  it('reopens only the current browser authorization without requesting or consuming another grant', async () => {
    const ipc = loginIpc()
    try {
      const opened = vi.fn()
      await ipc.onBrowserOpened(opened)
      const outcome = ipc.open('echoflowsihub', 'active')
      await nextTurn()
      expect(opened.mock.calls).toEqual([['active']])
      await ipc.reopen('other')
      await ipc.check('active')
      expect(ipc.external).toHaveBeenCalledOnce()
      await ipc.reopen('active')
      expect(ipc.external).toHaveBeenCalledTimes(2)
      expect(ipc.external.mock.calls[1]).toEqual(ipc.external.mock.calls[0])
      expect(ipc.request).toHaveBeenCalledOnce()
      ipc.request.mockResolvedValueOnce(Response.json({ pending: true, syncFailed: true }))
      ipc.callback()
      await nextTurn()
      await ipc.reopen('active')
      expect(ipc.request).toHaveBeenCalledTimes(2)
      await ipc.check('active')
      await expect(outcome).resolves.toBe('authenticated')
      await ipc.reopen('active')
      expect(ipc.external).toHaveBeenCalledTimes(2)
      expect(ipc.request).toHaveBeenCalledTimes(3)
    } finally {
      await ipc.dispose()
    }
  })

  it('keeps the first authorization valid if another browser launch fails', async () => {
    const ipc = loginIpc()
    try {
      const outcome = ipc.open('echoflowsihub', 'active')
      await nextTurn()
      ipc.external.mockRejectedValueOnce(new Error('fixture-sensitive'))
      await expect(ipc.reopen('active')).resolves.toBe(false)
      expect(ipc.request).toHaveBeenCalledOnce()
      expect(ipc.diagnostic.mock.calls).toEqual([['mock-log', '[SiHub OAuth] {"stage":"browser","result":"browser_unavailable"}']])
      ipc.callback()
      await expect(outcome).resolves.toBe('authenticated')
      expect(ipc.request).toHaveBeenCalledTimes(2)
    } finally {
      await ipc.dispose()
    }
  })

  it('retries SiHub sync only for an explicit request from the current attempt', async () => {
    const ipc = loginIpc()
    try {
      const retry = vi.fn()
      await ipc.onSyncFailed(retry)
      const outcome = ipc.open('echoflowsihub', 'current')
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledOnce()
      ipc.request.mockResolvedValueOnce(Response.json({ pending: true, syncFailed: true }))
      ipc.callback()
      await nextTurn()
      expect(ipc.send).toHaveBeenCalledWith(ELECTRON_EVENT_CHANNELS.echoflowsihubSyncFailed, 'current')
      expect(retry.mock.calls).toEqual([['current']])
      expect(ipc.diagnostic).toHaveBeenCalledWith('mock-log', expect.stringContaining('"stage":"sync"'))
      ipc.owner.emit('focus')
      ipc.callback()
      await ipc.check('previous')
      expect(ipc.request).toHaveBeenCalledTimes(2)
      await ipc.check('current')
      await expect(outcome).resolves.toBe('authenticated')
      await ipc.check('current')
      expect(ipc.request).toHaveBeenCalledTimes(3)
      expect(ipc.request.mock.calls[2]![1]?.body).toBe(ipc.request.mock.calls[1]![1]?.body)
      expect(ipc.external).toHaveBeenCalledOnce()
      expect(ipc.owner.listenerCount('hide')).toBe(0)
    } finally {
      await ipc.dispose()
    }
  })

  it.each(['main', 'echoflowsihub'] as const)('isolates concurrent station logins when %s starts first', async first => {
    const ipc = loginIpc()
    try {
      const other = first === 'main' ? 'echoflowsihub' : 'main'
      const outcomes = new Map([[first, ipc.open(first, first)], [other, ipc.open(other, other)]])
      await nextTurn()
      expect(ipc.native).toHaveBeenCalledOnce()
      expect(ipc.external).toHaveBeenCalledOnce()
      const mainSettled = ipc.restored('main')
      const dedicatedSettled = ipc.restored('dedicated')
      await ipc.cancel('stale')
      await ipc.cancel('main')
      await expect(outcomes.get('main')).resolves.toBe('cancelled')
      await expect(mainSettled).resolves.toBe(false)
      expect(ipc.request).toHaveBeenCalledOnce()
      ipc.callback()
      await expect(outcomes.get('echoflowsihub')).resolves.toBe('authenticated')
      await expect(dedicatedSettled).resolves.toBe(true)
      expect(ipc.request).toHaveBeenCalledTimes(2)
    } finally {
      await ipc.dispose()
    }
  })

  it('returns the verified main user id only to the requesting embedded login', async () => {
    const ipc = loginIpc()
    try {
      const first = ipc.openMain('first', null)
      await nextTurn()
      ipc.acceptMain('42')
      await expect(first).resolves.toEqual({ status: 'authenticated', userId: '42' })
      const second = ipc.openMain('second', null)
      await nextTurn()
      ipc.acceptMain()
      await expect(second).resolves.toBe('unknown')
      expect(ipc.external).not.toHaveBeenCalled()
      expect(ipc.station).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it('requires confirmation for a site session left behind before the embedded sign-in began', async () => {
    const ipc = loginIpc()
    try {
      ipc.readCookies.mockResolvedValueOnce([{ name: 'session', value: 'previous' }])
      const login = ipc.openMain('recovered', null)
      await nextTurn()
      ipc.acceptMain('42')
      await expect(login).resolves.toEqual({ status: 'authenticated', userId: '42', requiresConfirmation: true })
    } finally {
      await ipc.dispose()
    }
  })

  it.each([true, false])('verifies the real /console login read and local account receipt (self reports identity: %s)', async useSelf => {
    const source = mainSource.slice(mainSource.indexOf('async function readEchoFlowLoginCredential('),
      mainSource.indexOf('const echoFlowLoginView ='))
    const user = { id: 42, username: 'fixture' }
    const self = vi.fn(async () => useSelf
      ? Response.json({ success: true, data: user })
      : Response.json({ success: false }, { status: 401 }))
    const save = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ account: { endpoint: 'main', userId: '42', live: true } }))
    const scope = {
      ECHOFLOW_LOGIN_PROFILES, siteCookieHeader, resolveSiteIdentity, readPageIdentity, loginBootstrapVerdict,
      app: { getLocale: () => 'zh-CN' }, fetch: save, AbortSignal, SITE_NETWORK_FORWARD_TIMEOUT_MS: 20_000,
      session: { fromPartition: () => ({ getUserAgent: () => 'test-client', fetch: self }) },
      readEchoFlowSiteCookies: async () => [{ name: 'session', value: 'fixture' }],
      getServerRuntime: () => ({ getServerUrl: async () => 'http://127.0.0.1:3456' }),
      echoFlowSiteBridgeToken: 'fixture-bridge',
    }
    const deps = runInNewContext(transpile(source + '\n({ readCredential: readEchoFlowLoginCredential, verifySession: bootstrapEchoFlowAccount })',
      { target: ScriptTarget.ES2022 }), scope) as Pick<EchoFlowLoginSessionDeps, 'readCredential' | 'verifySession'>
    const stored = vi.fn(async () => JSON.stringify(user))
    const window = { webContents: {
      getURL: () => ECHOFLOW_LOGIN_PROFILES.main.origin + '/console', executeJavaScript: stored,
    } } as unknown as Parameters<typeof deps.readCredential>[1]
    const credential = await deps.readCredential('main', window)
    expect(self).toHaveBeenCalledOnce()
    expect(stored).toHaveBeenCalledTimes(useSelf ? 0 : 1)
    expect(credential).toMatchObject({ userId: '42', kind: 'session' })
    expect(await deps.verifySession('main', credential!, () => true, false)).toBe('ok')
    expect(save).toHaveBeenCalledOnce()
    expect(JSON.parse(String(save.mock.calls[0]![1].body))).toMatchObject({
      endpoint: 'main', userId: '42', kind: 'session', cookie: 'session=fixture',
    })
  })

  it('keeps a pending native login and its receipt when SiHub is cancelled', async () => {
    const ipc = loginIpc()
    try {
      const oauth = ipc.open('echoflowsihub', 'oauth')
      const main = ipc.open('main', 'main')
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledOnce()
      await ipc.cancel('oauth')
      await expect(oauth).resolves.toBe('cancelled')
      ipc.callback()
      expect(ipc.native).toHaveBeenCalledOnce()
      expect(ipc.native.mock.calls[0]![1].aborted).toBe(false)
      ipc.acceptMain()
      await expect(main).resolves.toBe('authenticated')
      expect(ipc.request).toHaveBeenCalledTimes(2)
      expect(String(ipc.request.mock.calls[1]![0])).toMatch(/\/cancel$/)
    } finally {
      await ipc.dispose()
    }
  })

  it('restricts station IPC to a live, local main frame', async () => {
    const ipc = loginIpc()
    try {
      ipc.context.isQuitting = true
      await expect(ipc.check('quit')).rejects.toThrow()
      ipc.context.isQuitting = false
      ipc.remote.activeId = 'other'
      await expect(ipc.check('remote')).rejects.toThrow()
      ipc.remote.activeId = 'local'
      ipc.event.senderFrame = {}
      await expect(ipc.check('stale')).rejects.toThrow()
      await expect(ipc.cancel('stale')).rejects.toThrow()
      expect(ipc.native).not.toHaveBeenCalled()
      expect(ipc.request).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it('rejects a duplicate station login id while keeping its original owner', async () => {
    const ipc = loginIpc()
    try {
      const main = ipc.open('main', 'shared')
      await nextTurn()
      expect(ipc.native).toHaveBeenCalledOnce()
      await expect(ipc.open('echoflowsihub', 'shared')).resolves.toBe('cancelled')
      await ipc.cancel('shared')
      await expect(main).resolves.toBe('cancelled')
      expect(ipc.request).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it.each(['start', 'cancel', 'failure cleanup'])('releases the SiHub login while %s is pending so a new attempt can open', async stage => {
    const ipc = loginIpc()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    try {
      if (stage === 'start') ipc.getServerUrl.mockImplementationOnce(async () => {
        await blocked
        return 'http://127.0.0.1:3456'
      })
      const first = ipc.open('echoflowsihub', 'previous')
      await nextTurn()
      expect(ipc.getServerUrl).toHaveBeenCalledOnce()
      if (stage !== 'start') {
        await nextTurn()
        expect(ipc.external).toHaveBeenCalledOnce()
        if (stage === 'failure cleanup') {
          ipc.request.mockResolvedValueOnce(Response.json({ error: 'invalid_callback' }, { status: 400 }))
        }
        ipc.request.mockImplementationOnce(async () => {
          await blocked
          return Response.json({ ok: true })
        })
      }
      const finished = vi.fn()
      void first.then(finished)
      if (stage === 'failure cleanup') {
        ipc.callback()
        await nextTurn()
        expect(finished.mock.calls).toEqual([['failed']])
      } else {
        await ipc.cancel('previous')
      }
      // A renderer can retry as soon as cancel IPC returns, before it sees
      // the separate open IPC receipt from the old attempt.
      const next = ipc.open('echoflowsihub', 'next')
      if (stage !== 'failure cleanup') {
        await nextTurn()
        expect(finished.mock.calls).toEqual([['cancelled']])
      }
      if (stage !== 'start') {
        expect(ipc.request).toHaveBeenCalledWith(expect.stringMatching(/\/cancel$/), expect.objectContaining({
          body: JSON.stringify({ state: 'i'.repeat(43) }),
        }))
      }
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledTimes(stage === 'start' ? 1 : 2)
      release()
      await ipc.cancel('previous')
      if (stage !== 'start') ipc.callback('i'.repeat(43))
      ipc.callback()
      await expect(next).resolves.toBe('authenticated')
      expect(ipc.request.mock.calls.at(-1)?.[1]?.body).toContain('state=' + (stage === 'start' ? 'i' : 'j').repeat(43))
    } finally {
      release()
      await ipc.dispose()
    }
  })

  it('keeps an unrelated SiHub return from cancelling this login or consuming its retry', async () => {
    const ipc = loginIpc()
    try {
      const outcome = ipc.open('echoflowsihub', 'current')
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledOnce()
      ipc.callback('v'.repeat(43))
      await ipc.check('current')
      expect(ipc.request).toHaveBeenCalledOnce()
      ipc.callback()
      await expect(outcome).resolves.toBe('authenticated')
      expect(ipc.request).toHaveBeenCalledTimes(2)
    } finally {
      await ipc.dispose()
    }
  })

  it('keeps SiHub sidecar startup errors and credentials out of the IPC response and host diagnostic', async () => {
    const ipc = loginIpc()
    try {
      ipc.getServerUrl.mockRejectedValueOnce(new Error('fixture-sensitive-startup'))
      await expect(ipc.open('echoflowsihub', 'current')).resolves.toBe('failed')
      expect(ipc.external).not.toHaveBeenCalled()
      expect(ipc.request).not.toHaveBeenCalled()
      expect(ipc.diagnostic).toHaveBeenCalledWith('mock-log', expect.stringContaining('"stage":"start"'))
      expect(JSON.stringify(ipc.diagnostic.mock.calls)).not.toContain('fixture-')
    } finally {
      await ipc.dispose()
    }
  })

  it('returns no_models over SiHub IPC without exposing the rejected callback or offering a sync retry', async () => {
    const ipc = loginIpc()
    try {
      const result = ipc.open('echoflowsihub', 'current')
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledOnce()
      expect(ipc.send.mock.calls).toEqual([[ELECTRON_EVENT_CHANNELS.echoflowsihubBrowserOpened, 'current']])
      ipc.send.mockClear()
      ipc.request.mockResolvedValueOnce(Response.json({ error: 'no_models', detail: 'fixture-sensitive' }, { status: 409 }))
      ipc.callback()
      await expect(result).resolves.toBe('no_models')
      await ipc.check('current')
      expect(ipc.send).not.toHaveBeenCalled()
      expect(ipc.request).toHaveBeenCalledTimes(3)
      expect(ipc.diagnostic.mock.calls).toEqual([['mock-log', '[SiHub OAuth] {"stage":"callback","result":"no_models","status":409}']])
    } finally {
      await ipc.dispose()
    }
  })

  it('records only the failed SiHub phase and local status for a rejected callback', async () => {
    const ipc = loginIpc()
    try {
      const result = ipc.open('echoflowsihub', 'current')
      await nextTurn()
      expect(ipc.external).toHaveBeenCalledOnce()
      ipc.request.mockResolvedValueOnce(Response.json({ error: 'invalid_callback', detail: 'fixture-sensitive' }, { status: 400 }))
      ipc.callback()
      await expect(result).resolves.toBe('failed')
      expect(ipc.diagnostic).toHaveBeenCalledWith('mock-log', '[SiHub OAuth] {"stage":"callback","result":"failed","status":400}')
      expect(JSON.stringify(ipc.diagnostic.mock.calls)).not.toMatch(/fixture-|https?:|i{43}|state=|code=/)
    } finally {
      await ipc.dispose()
    }
  })

  it.each(['main', 'dedicated'] as const)('confirms the displayed %s account before disconnecting and clearing its own partition', async endpoint => {
    const ipc = loginIpc()
    try {
      const account = { userId: '42', live: true }
      const target = { endpoint, userId: account.userId }
      ipc.station.mockResolvedValueOnce(Response.json({ accounts: { [endpoint]: account } }))
        .mockImplementationOnce(async (_, init) => {
          expect(init?.method).toBe('DELETE')
          expect(JSON.parse(String(init?.body))).toEqual(target)
          expect(ipc.clearCookies).not.toHaveBeenCalled()
          expect(ipc.clearStorage).not.toHaveBeenCalled()
          return Response.json({ ok: true })
        })
      await ipc.signOut(endpoint, account.userId)
      expect(ipc.station).toHaveBeenCalledTimes(2)
      expect(ipc.clearCookies.mock.calls).toEqual([[endpoint]])
      expect(ipc.clearStorage.mock.calls).toEqual([[endpoint]])
    } finally {
      await ipc.dispose()
    }
  })

  it('rejects a stale station sign-out before interrupting a newer login', async () => {
    const ipc = loginIpc()
    try {
      ipc.station.mockResolvedValueOnce(Response.json({ accounts: { main: { userId: 'other', live: true } } }))
      await expect(ipc.signOut('main', '42')).rejects.toThrow()
      expect(ipc.station).toHaveBeenCalledOnce()
      expect(ipc.clear).not.toHaveBeenCalled()
      expect(ipc.clearCookies).not.toHaveBeenCalled()
      expect(ipc.clearStorage).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it('rejects a station sign-out when only the other station matches the requested account', async () => {
    const ipc = loginIpc()
    try {
      ipc.station.mockResolvedValueOnce(Response.json({ accounts: { dedicated: { userId: '42' } } }))
      await expect(ipc.signOut('main', '42')).rejects.toThrow()
      expect(ipc.station).toHaveBeenCalledOnce()
      expect(ipc.clear).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it.each([409, 200])('preserves Chromium state on an unconfirmed station sign-out (HTTP %i)', async status => {
    const ipc = loginIpc()
    try {
      ipc.station.mockResolvedValueOnce(Response.json({ accounts: { main: { userId: '42', live: false } } }))
        .mockResolvedValueOnce(Response.json({ error: 'grant_changed', detail: 'fixture-sensitive' }, { status }))
      await expect(ipc.signOut('main', '42')).rejects.toThrow(/sign out/i)
      expect(ipc.station).toHaveBeenCalledTimes(2)
      expect(ipc.clearCookies).not.toHaveBeenCalled()
      expect(ipc.clearStorage).not.toHaveBeenCalled()
    } finally {
      await ipc.dispose()
    }
  })

  it('accepts legacy station sign-out payloads and defaults only a missing endpoint to main', async () => {
    const ipc = loginIpc()
    try {
      ipc.station.mockImplementation(async () => Response.json({ ok: true }))
      await ipc.legacySignOut()
      await ipc.legacySignOut({ endpoint: 'dedicated' })
      expect(ipc.station.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        { endpoint: 'main' }, { endpoint: 'dedicated' },
      ])
      expect(ipc.clearCookies.mock.calls).toEqual([['main'], ['dedicated']])
      expect(ipc.clearStorage.mock.calls).toEqual([['main'], ['dedicated']])
    } finally {
      await ipc.dispose()
    }
  })

  it('restricts public access management to the main desktop frame', () => {
    expect(mainSource).toContain("channel.startsWith('desktop:public-access:')")
    expect(mainSource).toContain('senderWindow !== mainWindow || event.senderFrame !== event.sender.mainFrame')
  })

  it('does not give the pet preload the desktop master access token', () => {
    const petPreloadSource = readFileSync(path.join(desktopRoot, 'electron', 'pet-preload.ts'), 'utf8')

    expect(petPreloadSource).toContain('runtimeGetPetAccessToken')
    expect(petPreloadSource).not.toContain('runtimeGetLocalAccessToken')
    expect(mainSource).toContain('resolvePetServerAccess')
  })

  it('uses a fresh in-memory session partition for every remote preview', () => {
    const firstPartition = createPreviewSessionPartition()
    const secondPartition = createPreviewSessionPartition()

    expect(firstPartition.startsWith('agentmates-preview-')).toBe(true)
    expect(firstPartition.startsWith('persist:')).toBe(false)
    expect(secondPartition).not.toBe(firstPartition)
    expect(mainSource).toContain('partition: createPreviewSessionPartition()')
  })

  it('does not authenticate preview resources and only enables the main media allowlist', () => {
    expect(previewServiceSource).not.toContain('configureLocalServerRequestAuth')
    expect(previewServiceSource).not.toContain('resolveLocalServerAccess')
    expect(mainWindowSource).toContain('configureLocalServerRequestAuth')
    expect(mainWindowSource).toContain('isAllowlistedMainRendererMediaRequest')
  })

  it('keeps the local access token away from the workspace browser', () => {
    // These pages load whatever the user types into an address bar. Attaching
    // the desktop's local token to their loopback requests would hand the local
    // API to any site they visit.
    // Matched as a *call*, not as a word: the source deliberately names the
    // helper in a comment explaining why it is absent, and a bare substring
    // check would read that explanation as the thing it forbids.
    expect(workspaceBrowserServiceSource).not.toMatch(/configureLocalServerRequestAuth\s*\(/)
    expect(workspaceBrowserServiceSource).not.toMatch(/resolveLocalServerAccess\s*\(/)
  })

  it('isolates the workspace browser from the renderer session', () => {
    // A shared *persistent* partition is deliberate — one browsing profile for
    // the user — but it must never be the renderer's own session, which is
    // where the local token is injected.
    expect(workspaceBrowserServiceSource).toContain("resolveWorkspaceBrowserPartition(app.getPath('sessionData'))")
    expect(workspaceBrowserServiceSource).not.toContain('defaultSession')
    expect(workspaceBrowserServiceSource).toContain('configurePreviewSessionPermissions')
  })

  it('locks workspace browser sandboxing on', () => {
    // Pages are `<webview>` guests now; their preferences are pinned by the
    // attach policy, which the main window must install.
    const preferences: Record<string, unknown> = { sandbox: false, contextIsolation: false, nodeIntegration: true }
    expect(applyWorkspaceBrowserAttachPolicy(preferences, {
      partition: WORKSPACE_BROWSER_PARTITION,
      src: WORKSPACE_BROWSER_INITIAL_SRC,
    }, { preload: '/preview-preload.cjs', session: {} })).toBe(true)
    expect(preferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false })
    expect(mainWindowSource).toContain('installWorkspaceBrowserGuestPolicy(mainWindow.webContents')
  })

  it('lets only the main window host workspace browser pages', () => {
    // The service keeps one parent window. Trace and pet windows load the same
    // preload, so without this a secondary window could adopt every page and
    // strand it as an unremovable child of the main window.
    const createHandler = mainSource.slice(
      mainSource.indexOf('ELECTRON_IPC_CHANNELS.workspaceBrowserCreate'),
      mainSource.indexOf('ELECTRON_IPC_CHANNELS.workspaceBrowserNavigate'),
    )
    expect(createHandler).toContain('currentWindow(event) !== mainWindow')
  })

  it.each([
    ['open-target icon', 'GET', 'image', 'http://127.0.0.1:49321/api/open-targets/icons/cursor'],
    ['profile avatar', 'GET', 'image', 'http://127.0.0.1:49321/api/desktop-ui/preferences/profile/avatar?v=1'],
    ['path attachment', 'GET', 'image', 'http://127.0.0.1:49321/api/filesystem/file?path=%2Ftmp%2Fimage.png'],
    ['workspace image', 'GET', 'image', 'http://127.0.0.1:49321/preview-fs/session/image.png'],
    ['workspace video range', 'GET', 'media', 'http://127.0.0.1:49321/preview-fs/session/video.mp4'],
  ])('allows the main renderer %s request', (_name, method, resourceType, url) => {
    expect(isAllowlistedMainRendererMediaRequest({
      method,
      resourceType,
      url,
      webContentsId: 42,
    }, 42)).toBe(true)
  })

  it('keeps the local access token away from the workspace browser', () => {
    // These pages load whatever the user types into an address bar. Attaching
    // the desktop's local token to their loopback requests would hand the local
    // API to any site they visit.
    // Matched as a *call*, not as a word: the source deliberately names the
    // helper in a comment explaining why it is absent, and a bare substring
    // check would read that explanation as the thing it forbids.
    expect(workspaceBrowserServiceSource).not.toMatch(/configureLocalServerRequestAuth\s*\(/)
    expect(workspaceBrowserServiceSource).not.toMatch(/resolveLocalServerAccess\s*\(/)
  })

  it('isolates the workspace browser from the renderer session', () => {
    // A shared *persistent* partition is deliberate — one browsing profile for
    // the user — but it must never be the renderer's own session, which is
    // where the local token is injected.
    expect(workspaceBrowserServiceSource).toContain("resolveWorkspaceBrowserPartition(app.getPath('sessionData'))")
    expect(workspaceBrowserServiceSource).not.toContain('defaultSession')
    expect(workspaceBrowserServiceSource).toContain('configurePreviewSessionPermissions')
  })

  it('locks workspace browser sandboxing on', () => {
    // Pages are `<webview>` guests now; their preferences are pinned by the
    // attach policy, which the main window must install.
    const preferences: Record<string, unknown> = { sandbox: false, contextIsolation: false, nodeIntegration: true }
    expect(applyWorkspaceBrowserAttachPolicy(preferences, {
      partition: WORKSPACE_BROWSER_PARTITION,
      src: WORKSPACE_BROWSER_INITIAL_SRC,
    }, { preload: '/preview-preload.cjs', session: {} })).toBe(true)
    expect(preferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false })
    expect(mainWindowSource).toContain('installWorkspaceBrowserGuestPolicy(mainWindow.webContents')
  })

  it('lets only the main window host workspace browser pages', () => {
    // The service keeps one parent window. Trace and pet windows load the same
    // preload, so without this a secondary window could adopt every page and
    // strand it as an unremovable child of the main window.
    const createHandler = mainSource.slice(
      mainSource.indexOf('ELECTRON_IPC_CHANNELS.workspaceBrowserCreate'),
      mainSource.indexOf('ELECTRON_IPC_CHANNELS.workspaceBrowserNavigate'),
    )
    expect(createHandler).toContain('currentWindow(event) !== mainWindow')
  })

  it.each([
    ['privileged API image probe', 'GET', 'image', 'http://127.0.0.1:49321/api/sessions'],
    ['allowlisted path through fetch', 'GET', 'xhr', 'http://127.0.0.1:49321/api/open-targets/icons/cursor'],
    ['allowlisted path with mutation', 'POST', 'image', 'http://127.0.0.1:49321/api/filesystem/file?path=%2Ftmp%2Fimage.png'],
  ])('rejects the main renderer %s request', (_name, method, resourceType, url) => {
    expect(isAllowlistedMainRendererMediaRequest({
      method,
      resourceType,
      url,
      webContentsId: 42,
    }, 42)).toBe(false)
  })

  it('rejects allowlisted media from another web contents in the default session', () => {
    expect(isAllowlistedMainRendererMediaRequest({
      method: 'GET',
      resourceType: 'image',
      url: 'http://127.0.0.1:49321/api/open-targets/icons/cursor',
      webContentsId: 99,
    }, 42)).toBe(false)
  })

  it('injects the desktop token only for allowlisted media and preserves range headers', () => {
    let beforeSendHeaders: ((details: {
      method: string
      resourceType: string
      url: string
      webContentsId: number
      requestHeaders: Record<string, string>
    }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void) | undefined
    const webRequest = {
      onBeforeSendHeaders(handler: typeof beforeSendHeaders) {
        beforeSendHeaders = handler
      },
    }

    configureLocalServerRequestAuth(
      webRequest as never,
      () => ({
        serverUrl: 'http://127.0.0.1:49321',
        token: 'desktop-local-token',
      }),
      details => isAllowlistedMainRendererMediaRequest(details, 42),
    )

    const videoCallback = vi.fn()
    beforeSendHeaders?.({
      method: 'GET',
      resourceType: 'media',
      url: 'http://127.0.0.1:49321/preview-fs/session/video.mp4',
      webContentsId: 42,
      requestHeaders: { Accept: 'video/*', Range: 'bytes=0-1023' },
    }, videoCallback)
    expect(videoCallback).toHaveBeenCalledWith({
      requestHeaders: {
        Accept: 'video/*',
        Range: 'bytes=0-1023',
        Authorization: 'Bearer desktop-local-token',
      },
    })

    for (const details of [
      {
        method: 'GET',
        resourceType: 'image',
        url: 'http://127.0.0.1:49321/api/sessions',
        webContentsId: 42,
      },
      {
        method: 'GET',
        resourceType: 'xhr',
        url: 'http://127.0.0.1:49321/api/open-targets/icons/cursor',
        webContentsId: 42,
      },
      {
        method: 'GET',
        resourceType: 'image',
        url: 'https://example.com/api/open-targets/icons/cursor',
        webContentsId: 42,
      },
      {
        method: 'GET',
        resourceType: 'image',
        url: 'http://127.0.0.1:49321/api/open-targets/icons/cursor',
        webContentsId: 99,
      },
    ]) {
      const callback = vi.fn()
      beforeSendHeaders?.({
        ...details,
        requestHeaders: { Accept: '*/*' },
      }, callback)
      expect(callback).toHaveBeenCalledWith({
        requestHeaders: { Accept: '*/*' },
      })
    }
  })

  it('denies preview permission checks and requests by default', () => {
    const handlers: {
      check?: (...args: unknown[]) => boolean
      request?: (...args: unknown[]) => void
      beforeSendHeaders?: (...args: unknown[]) => void
    } = {}
    const session = {
      setPermissionCheckHandler(handler: (...args: unknown[]) => boolean) {
        handlers.check = handler
      },
      setPermissionRequestHandler(handler: (...args: unknown[]) => void) {
        handlers.request = handler
      },
      webRequest: {
        onBeforeSendHeaders(handler: (...args: unknown[]) => void) {
          handlers.beforeSendHeaders = handler
        },
      },
    }

    configurePreviewSessionPermissions(session as never)
    configureLocalServerRequestAuth(session.webRequest as never, () => ({
      serverUrl: 'http://127.0.0.1:49321',
      token: 'preview-local-token',
    }))

    expect(handlers.check?.()).toBe(false)
    const callback = (allowed: boolean) => expect(allowed).toBe(false)
    handlers.request?.(null, 'media', callback)
    expect(mainSource).toContain('configurePreviewSessionPermissions(view.webContents.session)')

    const localCallback = vi.fn()
    handlers.beforeSendHeaders?.({
      url: 'http://127.0.0.1:49321/preview-fs/session/index.css',
      requestHeaders: { Accept: 'text/css' },
    }, localCallback)
    expect(localCallback).toHaveBeenCalledWith({
      requestHeaders: {
        Accept: 'text/css',
        Authorization: 'Bearer preview-local-token',
      },
    })

    const remoteCallback = vi.fn()
    handlers.beforeSendHeaders?.({
      url: 'https://example.com/app.js',
      requestHeaders: { Accept: '*/*' },
    }, remoteCallback)
    expect(remoteCallback).toHaveBeenCalledWith({ requestHeaders: { Accept: '*/*' } })
  })
})
