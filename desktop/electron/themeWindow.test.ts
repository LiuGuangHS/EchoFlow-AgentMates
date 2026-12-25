import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'
import { expect, it, vi } from 'vitest'
import { ELECTRON_IPC_CHANNELS } from './ipc/channels'
import { isElectronIpcChannelAllowedForPetWindow, validateElectronIpcPayload } from './ipc/capabilities'

const main = readFileSync(resolve(__dirname, 'main.ts'), 'utf8')
const source = main.slice(main.indexOf('let themeWindow:'), main.indexOf('async function openTraceWindow')) +
  main.slice(main.indexOf('function desktopSettingsWindow('), main.indexOf('function registerHandler')) +
  main.match(/^  registerHandler\(ELECTRON_IPC_CHANNELS.themeOpenWindow, .*$/m)![0]

function setup() {
  const windows: Editor[] = []
  class Editor extends EventEmitter {
    webContents = {}
    destroyed = false
    constructor(readonly options: unknown) {
      super()
      windows.push(this)
    }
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
  const guards = vi.fn()
  const handlers = new Map<string, (event: unknown) => Promise<void>>()
  runInNewContext(transpile(source, { target: ScriptTarget.ES2022 }), {
    BrowserWindow: Editor, mainWindow: owner, app: {}, isQuitting: false, getRemoteHosts: () => host,
    loadRendererEntry: load, showMainWindow: show, installMainWindowNavigationGuards: guards,
    openExternalUrl: vi.fn(), rendererEntry: vi.fn(), preloadPath: () => 'fixture-preload',
    resolveStartupWindowBackground: vi.fn(), installRendererContextMenu: vi.fn(),
    ELECTRON_IPC_CHANNELS, registerHandler: handlers.set.bind(handlers),
  })
  const open = handlers.get(ELECTRON_IPC_CHANNELS.themeOpenWindow)!
  return { windows, owner, host, load, show, guards, open, event: { sender, senderFrame: sender.mainFrame } }
}

it('limits theme launches to the local main frame and an empty payload', () => {
  const channel = ELECTRON_IPC_CHANNELS.themeOpenWindow
  expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
  expect(validateElectronIpcPayload(channel, { url: 'https://fixture.test' })).toBe(false)
  expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  const fixture = setup()
  expect(() => fixture.open({ ...fixture.event, senderFrame: {} })).toThrow()
  fixture.host.activeId = 'remote'
  expect(() => fixture.open(fixture.event)).toThrow()
  expect(fixture.windows).toHaveLength(0)
})

it('coalesces launches, focuses the existing window and recovers from a failed load', async () => {
  const fixture = setup()
  const launch = () => fixture.open(fixture.event)
  await Promise.all([launch(), launch()])
  expect(fixture.windows).toHaveLength(1)
  const editor = fixture.windows[0]!
  expect(editor.options).toMatchObject({
    parent: fixture.owner, show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  })
  expect(fixture.guards).toHaveBeenCalledOnce()
  expect(fixture.load).toHaveBeenCalledOnce()
  expect(fixture.load).toHaveBeenCalledWith(editor, { themeWindow: '1' })
  await launch()
  expect(fixture.show).toHaveBeenCalledTimes(2)
  editor.destroy()
  fixture.load.mockRejectedValueOnce(new Error('fixture'))
  await expect(launch()).rejects.toThrow('fixture')
  expect(fixture.windows[1]!.isDestroyed()).toBe(true)
  await launch()
  expect(fixture.windows).toHaveLength(3)
})
