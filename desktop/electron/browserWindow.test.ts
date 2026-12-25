import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'
import { expect, it, vi } from 'vitest'
import { ELECTRON_IPC_CHANNELS } from './ipc/channels'
import { isElectronIpcChannelAllowedForPetWindow, validateElectronIpcPayload } from './ipc/capabilities'

const target = {
  hostId: 'local', sessionId: 'a/b', turnId: 'turn', messageId: 'message', runId: 'run',
  tabId: 'one+two', driver: 'builtin',
}
const main = readFileSync(resolve(__dirname, 'main.ts'), 'utf8')
const source = main.slice(main.indexOf('const browserWindows ='), main.indexOf('let themeWindow:')) +
  main.slice(main.indexOf('function desktopSettingsWindow('), main.indexOf('function registerHandler')) +
  main.match(/^  registerHandler\(ELECTRON_IPC_CHANNELS.browser(OpenWindow|WindowTarget), .*$/gm)!.join('\n')

function setup() {
  const windows: Viewer[] = []
  class Viewer extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {} })
    destroyed = false
    constructor(readonly options: unknown) {
      super()
      windows.push(this)
    }
    static fromWebContents(sender: unknown) { return windows.find(viewer => viewer.webContents === sender) }
    isDestroyed() { return this.destroyed }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
  }
  const host = { activeId: 'local' }
  const sender = { mainFrame: {} }
  const owner = { webContents: sender, isDestroyed: () => false }
  const load = vi.fn(async () => {})
  const show = vi.fn()
  const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>()
  const context = {
    BrowserWindow: Viewer, mainWindow: owner, app: {}, isQuitting: false, getRemoteHosts: () => host,
    loadRendererEntry: load, showMainWindow: show, installMainWindowNavigationGuards: vi.fn(),
    openExternalUrl: vi.fn(), rendererEntry: vi.fn(), preloadPath: () => 'fixture-preload',
    resolveStartupWindowBackground: vi.fn(), ELECTRON_IPC_CHANNELS, registerHandler: handlers.set.bind(handlers),
  }
  runInNewContext(transpile(source, { target: ScriptTarget.ES2022 }), context)
  const open = handlers.get(ELECTRON_IPC_CHANNELS.browserOpenWindow)!
  const read = handlers.get(ELECTRON_IPC_CHANNELS.browserWindowTarget)!
  return { windows, host, load, show, open, read, event: { sender, senderFrame: sender.mainFrame } }
}

it('rejects extra content, foreign hosts, non-main launches and target reads from other windows', () => {
  const channel = ELECTRON_IPC_CHANNELS.browserOpenWindow
  expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  expect(validateElectronIpcPayload(channel, target)).toBe(true)
  for (const invalid of [{ hostId: 'remote' }, { image: 'YQ==' }, { sessionId: '' }, { viewerId: 'private' }, { driver: 'fake' }]) {
    expect(validateElectronIpcPayload(channel, { ...target, ...invalid })).toBe(false)
  }
  const fixture = setup()
  expect(() => fixture.read(fixture.event)).toThrow()
  expect(() => fixture.open({ ...fixture.event, senderFrame: {} }, target)).toThrow()
  fixture.host.activeId = 'remote'
  expect(() => fixture.open(fixture.event, target)).toThrow()
  expect(fixture.windows).toHaveLength(0)
})

it('coalesces only identical targets, keeps identity out of URLs and drops failed or crashed windows', async () => {
  const fixture = setup()
  const launch = () => fixture.open(fixture.event, target)
  await Promise.all([launch(), launch()])
  const viewer = fixture.windows[0]!
  expect(viewer.options).toMatchObject({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  expect(fixture.load).toHaveBeenCalledOnce()
  expect(fixture.load).toHaveBeenCalledWith(viewer, { browserWindow: '1' })
  const sender = viewer.webContents
  expect(() => fixture.read({ sender, senderFrame: {} })).toThrow()
  expect(fixture.read({ sender, senderFrame: sender.mainFrame })).toEqual(target)
  await launch()
  expect(fixture.show).toHaveBeenCalledTimes(2)
  await fixture.open(fixture.event, { ...target, runId: 'another' })
  expect(fixture.windows).toHaveLength(2)
  sender.emit('render-process-gone')
  expect(viewer.isDestroyed()).toBe(true)
  expect(() => fixture.read({ sender, senderFrame: sender.mainFrame })).toThrow()
  fixture.load.mockRejectedValueOnce(new Error('load failed'))
  await expect(launch()).rejects.toThrow('load failed')
  expect(fixture.windows[2]!.isDestroyed()).toBe(true)
  await launch()
  expect(fixture.windows).toHaveLength(4)
})
