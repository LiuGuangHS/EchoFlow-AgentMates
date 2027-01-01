import { describe, expect, it } from 'vitest'
import { PUBLIC_ACCESS_CONSENT_VERSION } from '../../src/lib/desktopHost/types'
import { ELECTRON_IPC_CHANNELS } from './channels'
import {
  ELECTRON_IPC_VALIDATORS,
  isElectronIpcChannel,
  isElectronIpcChannelAllowedForPetWindow,
  validateElectronIpcPayload,
} from './capabilities'

describe('Electron IPC capabilities', () => {
  it('keeps notification permission and settings destinations out of renderer payloads', () => {
    for (const channel of [
      ELECTRON_IPC_CHANNELS.notificationPermissionState,
      ELECTRON_IPC_CHANNELS.notificationRequestPermission,
      ELECTRON_IPC_CHANNELS.notificationOpenSettings,
    ]) {
      expect(isElectronIpcChannel(channel)).toBe(true)
      expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
      for (const payload of [null, {}, 'win32', { platform: 'darwin' }, { url: 'https://example.test' }, { command: 'open' }]) {
        expect(validateElectronIpcPayload(channel, payload)).toBe(false)
      }
      expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    }
  })

  it('requires a valid notification before forwarding a send', () => {
    const channel = ELECTRON_IPC_CHANNELS.notificationSend
    expect(validateElectronIpcPayload(channel, {
      title: 'Done', id: 1, body: 'Result', target: { type: 'scheduled' },
    })).toBe(true)
    for (const payload of [undefined, null, {}, { title: ' ' }, { title: 'Done', extra: [] }, { title: 'Done', body: 0 }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })

  it('limits config import to the receipt opt-in, positive receipt ids and legacy calls', () => {
    const { configImportTake: take, configImportAck: ack } = ELECTRON_IPC_CHANNELS
    for (const channel of [take, ack]) {
      expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
      expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
      for (const value of [null, false, {}, [], { receipt: 1 }, -1, 0, 1.5, NaN, Infinity, 2 ** 53, '1']) {
        expect(validateElectronIpcPayload(channel, value)).toBe(false)
      }
    }
    expect(validateElectronIpcPayload(take, 'withReceipt')).toBe(true)
    expect(validateElectronIpcPayload(take, 1)).toBe(false)
    expect(validateElectronIpcPayload(ack, 'withReceipt')).toBe(false)
    expect(validateElectronIpcPayload(ack, 1)).toBe(true)
  })

  it('accepts exactly one known IM platform on the dedicated reconnect channel', () => {
    const channel = ELECTRON_IPC_CHANNELS.adaptersReconnectSidecar
    for (const platform of ['telegram', 'feishu', 'wechat', 'dingtalk', 'whatsapp', 'wecom', 'qq', 'slack']) {
      expect(validateElectronIpcPayload(channel, platform)).toBe(true)
    }
    for (const payload of [undefined, null, '', 'all', '--wechat', 'wechat ', ['wechat'], { platform: 'wechat' }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.adaptersRestartSidecar, 'wechat')).toBe(false)
  })

  it('validates the login attempt and only accepts settings geometry, not site data', () => {
    const { echoFlowLoginOpen: open, echoFlowLoginSetBounds: resize, echoFlowLoginCancel: cancel } = ELECTRON_IPC_CHANNELS
    const attemptId = 'inline-1'
    const reopen = ELECTRON_IPC_CHANNELS.echoFlowLoginReopen
    expect(validateElectronIpcPayload(reopen, { attemptId })).toBe(true)
    expect(validateElectronIpcPayload(reopen, { attemptId, url: 'https://invalid.test' })).toBe(false)
    expect(validateElectronIpcPayload(reopen, { attemptId: '../other' })).toBe(false)
    const bounds = { x: 21.5, y: 40, width: 650, height: 420 }
    const payload = { endpoint: 'dedicated', attemptId, bounds }
    expect(validateElectronIpcPayload(open, payload)).toBe(true)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'echoflowsihub' })).toBe(true)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'echoflowsihub', callback: 'https://invalid.test' })).toBe(false)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'main', bounds: null })).toBe(true)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'main', returnIdentity: true })).toBe(true)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'main', returnIdentity: '42' })).toBe(false)
    expect(validateElectronIpcPayload(open, { ...payload, returnIdentity: true })).toBe(false)
    expect(validateElectronIpcPayload(open, { ...payload, endpoint: 'echoflowsihub', returnIdentity: true })).toBe(false)
    expect(validateElectronIpcPayload(resize, { attemptId, bounds: null })).toBe(true)
    expect(validateElectronIpcPayload(cancel, { attemptId })).toBe(true)
    for (const invalid of [{ endpoint: 'other' }, { attemptId: '../other' }, { url: 'https://example.test' }, { bounds: { ...bounds, x: Infinity } }, { bounds: { ...bounds, width: -1 } }]) {
      expect(validateElectronIpcPayload(open, { ...payload, ...invalid })).toBe(false)
    }
    expect(validateElectronIpcPayload(cancel, { attemptId, bounds })).toBe(false)
    for (const channel of [open, resize, cancel, reopen]) expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })

  it('limits restore settlement IPC to the desktop and an optional login endpoint', () => {
    const channel = ELECTRON_IPC_CHANNELS.echoFlowWhenRestored
    for (const payload of [undefined, { endpoint: 'main' }, { endpoint: 'dedicated' }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(true)
    }
    for (const payload of [null, 'main', {}, { endpoint: 'other' }, { endpoint: 'main', userId: 'fixture' }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })

  it('binds EchoFlow sign-out to the displayed user without changing legacy or restore payloads', () => {
    const channel = ELECTRON_IPC_CHANNELS.echoFlowSignOut
    expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
    for (const endpoint of ['main', 'dedicated']) {
      expect(validateElectronIpcPayload(channel, { endpoint })).toBe(true)
      for (const userId of ['42', 'user-fixture', 'a'.repeat(128)]) {
        expect(validateElectronIpcPayload(channel, { endpoint, userId })).toBe(true)
        expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.echoFlowWhenRestored, { endpoint, userId })).toBe(false)
      }
      for (const userId of [null, 42, '', ' ', ' 42 ', '42\r\n', 'a'.repeat(129), {}]) {
        expect(validateElectronIpcPayload(channel, { endpoint, userId })).toBe(false)
      }
    }
    for (const payload of [{ userId: '42' }, { endpoint: 'echoflowsihub' }, { endpoint: 'main', userId: '42', cookie: 'fixture' }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })

  it('only lets native navigation be drained without renderer-supplied destinations', () => {
    const channel = ELECTRON_IPC_CHANNELS.windowTakeNativeMenuNavigation
    expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
    for (const payload of [null, 'settings', {}, { destination: 'mobile-connection' }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })
  it('accepts only boolean power preferences and denies the pet renderer access', () => {
    const channel = ELECTRON_IPC_CHANNELS.powerSetPreventSleepWhileRunning
    expect(validateElectronIpcPayload(channel, true)).toBe(true)
    expect(validateElectronIpcPayload(channel, false)).toBe(true)
    for (const payload of [undefined, null, 'true', 1, {}, { enabled: true }]) {
      expect(validateElectronIpcPayload(channel, payload)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })
  it('validates migration paths and identities and keeps migration IPC unavailable to pet windows', () => {
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.migrationPrepare, { targetDir: 'D:\\cc-haha-data' })).toBe(true)
    for (const payload of [undefined, {}, { targetDir: '' }, { targetDir: '   ' }, { targetDir: 2 }, { targetDir: 'bad\u0000path' }, { targetDir: 'D:\\data', sourceDir: 'C:\\data' }]) {
      expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.migrationPrepare, payload)).toBe(false)
    }
    for (const channel of [ELECTRON_IPC_CHANNELS.migrationStart, ELECTRON_IPC_CHANNELS.migrationCancel]) {
      expect(validateElectronIpcPayload(channel, { id: 'migration-1' })).toBe(true)
      for (const payload of [undefined, {}, { id: '' }, { id: '../other' }, { id: 'x'.repeat(201) }, { id: 'migration-1', targetDir: 'D:\\data' }]) {
        expect(validateElectronIpcPayload(channel, payload)).toBe(false)
      }
    }
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.migrationStatus, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.migrationStatus, {})).toBe(false)
    const adoptionChannels = [ELECTRON_IPC_CHANNELS.migrationOpenAiOauth, ELECTRON_IPC_CHANNELS.migrationImAdoption, ELECTRON_IPC_CHANNELS.migrationWhatsAppAdoption]
    for (const channel of adoptionChannels) {
      expect(validateElectronIpcPayload(channel, undefined)).toBe(true)
      for (const payload of [{}, { file: '/tmp/untrusted.json' }, { approved: true }]) {
        expect(validateElectronIpcPayload(channel, payload)).toBe(false)
      }
    }
    for (const channel of [ELECTRON_IPC_CHANNELS.migrationPrepare, ...adoptionChannels, ELECTRON_IPC_CHANNELS.migrationStart, ELECTRON_IPC_CHANNELS.migrationStatus, ELECTRON_IPC_CHANNELS.migrationCancel]) {
      expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    }
  })

  it('restricts public tunnel consent to validated desktop IPC and retires credential channels', () => {
    for (const channel of ['desktop:public-access:save-credential', 'desktop:public-access:delete-credential']) {
      expect(isElectronIpcChannel(channel)).toBe(false)
    }
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.publicAccessStart, PUBLIC_ACCESS_CONSENT_VERSION)).toBe(true)
    for (const value of [0, PUBLIC_ACCESS_CONSENT_VERSION - 1, PUBLIC_ACCESS_CONSENT_VERSION + 1, '3', null]) {
      expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.publicAccessStart, value)).toBe(false)
    }
    for (const channel of Object.values(ELECTRON_IPC_CHANNELS).filter(value => value.startsWith('desktop:public-access:'))) {
      expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    }
  })

  it('accepts only typed Cloudflare configuration and a fixed local port', () => {
    const channel = ELECTRON_IPC_CHANNELS.publicAccessConfigure
    const configuration = { mode: 'named', customUrl: 'https://phone.example.test', localPort: 17463 }
    expect(validateElectronIpcPayload(channel, configuration)).toBe(true)
    expect(validateElectronIpcPayload(channel, { mode: 'quick', customUrl: '', localPort: 17463 })).toBe(true)
    for (const value of [undefined, {}, { ...configuration, customUrl: 'http://phone.example.test' }, { ...configuration, customUrl: 'https://phone.example.test/remote' }, { ...configuration, customUrl: 'https://user:password@phone.example.test' }, { ...configuration, localPort: 80 }, { ...configuration, localPort: '17463' }, { ...configuration, mode: 'ngrok' }, { ...configuration, mode: 'tailscale' }, { ...configuration, localHost: '0.0.0.0' }, { ...configuration, command: 'cloudflared tunnel run' }]) {
      expect(validateElectronIpcPayload(channel, value)).toBe(false)
    }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
  })

  it('accepts only the typed browser-menu fields and keeps the channel unavailable to pets', () => {
    const channel = ELECTRON_IPC_CHANNELS.workspaceBrowserShowMenu
    const labels = Object.fromEntries(['find', 'print', 'zoom', 'zoomIn', 'zoomOut', 'zoomReset', 'capture', 'pickElement', 'downloads', 'history', 'openExternal'].map(key => [key, key]))
    const payload = { tabId: 'wb-1', x: 20, y: 44, labels, zoomFactor: 1, hasPage: true, canOpenExternal: true }
    expect(validateElectronIpcPayload(channel, payload)).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    for (const patch of [
      { tabId: '' }, { tabId: '../bad' }, { x: NaN }, { y: Infinity }, { x: '20' },
      { zoomFactor: 0 }, { zoomFactor: NaN }, { canOpenExternal: 'true' }, { hasPage: undefined }, { hasPage: 'true' },
      { action: 'quit' }, { labels: { ...labels, role: 'quit' } },
      { labels: { ...labels, find: undefined } }, { labels: { ...labels, find: '' } },
      { labels: { ...labels, find: 'x'.repeat(201) } }, { labels: { ...labels, find: 'bad\nlabel' } },
    ]) expect(validateElectronIpcPayload(channel, { ...payload, ...patch })).toBe(false)
  })

  it('limits automation replies to an allocation id and a new guest identity from the main renderer', () => {
    const channel = ELECTRON_IPC_CHANNELS.workspaceBrowserAutomationReply
    const requestId = '821daca0-cf9e-4fe2-a16f-ef553d4b03a7'
    const guest = { tabId: 'wb-1', storageId: 'wsb-1', webContentsId: 32 }
    const register = { type: 'register', requestId, guest }
    expect(isElectronIpcChannelAllowedForPetWindow(channel)).toBe(false)
    expect(validateElectronIpcPayload(channel, { type: 'ready' })).toBe(true)
    expect(validateElectronIpcPayload(channel, register)).toBe(true)
    expect(validateElectronIpcPayload(channel, { type: 'complete', requestId, ok: false })).toBe(true)
    for (const patch of [
      { requestId: '' }, { requestId: 'arbitrary' }, { type: 'open' }, { owner: { sessionId: 'other' } },
      { guest: { ...guest, url: 'http://127.0.0.1/' } }, { guest: { ...guest, webContentsId: -1 } },
      { guest: { ...guest, tabId: '../invalid' } }, { guest: { ...guest, storageId: '' } },
    ]) expect(validateElectronIpcPayload(channel, { ...register, ...patch })).toBe(false)
    expect(validateElectronIpcPayload(channel, { type: 'complete', requestId, ok: 1 })).toBe(false)
    expect(validateElectronIpcPayload(channel, { type: 'ready', requestId })).toBe(false)
  })

  it('requires the renderer guest id on create and accepts no geometry', () => {
    const channel = ELECTRON_IPC_CHANNELS.workspaceBrowserCreate
    const identity = { tabId: 'wb-1', storageId: 'store-1', webContentsId: 7 }
    expect(validateElectronIpcPayload(channel, identity)).toBe(true)
    expect(validateElectronIpcPayload(channel, { ...identity, url: 'https://example.com/' })).toBe(true)
    for (const webContentsId of [undefined, 0, -1, 1.5, '7', Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validateElectronIpcPayload(channel, { ...identity, webContentsId })).toBe(false)
    }
    // Pages are drawn by the renderer now; the old native-view options are gone.
    expect(validateElectronIpcPayload(channel, { ...identity, visible: false })).toBe(false)
    expect(validateElectronIpcPayload(channel, { ...identity, bounds: { x: 0, y: 0, width: 1, height: 1 } })).toBe(false)
  })

  it('has a validator for every exposed invoke channel', () => {
    expect(Object.keys(ELECTRON_IPC_VALIDATORS).sort()).toEqual(
      Object.values(ELECTRON_IPC_CHANNELS).sort(),
    )
  })

  it('rejects channels outside the desktop host contract', () => {
    expect(isElectronIpcChannel(ELECTRON_IPC_CHANNELS.appGetVersion)).toBe(true)
    expect(isElectronIpcChannel(ELECTRON_IPC_CHANNELS.appGetLocalePreference)).toBe(true)
    expect(isElectronIpcChannel(ELECTRON_IPC_CHANNELS.appSetLocalePreference)).toBe(true)
    expect(isElectronIpcChannel(ELECTRON_IPC_CHANNELS.appGetPreferredSystemLanguages)).toBe(true)
    expect(isElectronIpcChannel('ipcRenderer:send-anything')).toBe(false)
  })

  it('validates structured payloads before they reach ipcRenderer.invoke', () => {
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.shellOpen, 'https://example.com')).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.shellOpen, { url: 'https://example.com' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.clipboardReadText, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.clipboardWriteText, 'paste me')).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.clipboardWriteText, { text: 'paste me' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusSession, '4673a448-9e2c-475e-898d-9aa0ee2d1ab7')).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusSession, '../escape')).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.windowClose, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.windowClose, {})).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.windowStartDragging, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.windowStartDragging, { deltaX: 4, deltaY: -2 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, { sessionId: 1, data: 'pwd\n' })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, { sessionId: '1', data: 'pwd\n' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80, rows: 24, cwd: '/tmp' })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80, rows: 24, requestId: 'start' })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { requestId: '' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { requestId: 'x'.repeat(129) })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: '80', rows: 24 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80, rows: 24, shell: '/bin/sh' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: Number.NaN, rows: 24 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80.5, rows: 24 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 1_001, rows: 24 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80, rows: Number.POSITIVE_INFINITY })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalSpawn, { cols: 80, rows: 24, cwd: 'x'.repeat(4_097) })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, { sessionId: 0, data: 'pwd\n' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, { sessionId: 1.5, data: 'pwd\n' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, {
      sessionId: Number.MAX_SAFE_INTEGER + 1,
      data: 'pwd\n',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, {
      sessionId: 1,
      data: 'x'.repeat(1_048_577),
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalWrite, {
      sessionId: 1,
      data: 'pwd\n',
      extra: true,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalResize, {
      sessionId: 1,
      cols: 80,
      rows: 24,
    })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalResize, {
      sessionId: 1,
      cols: Number.NaN,
      rows: 24,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalKill, { sessionId: -1 })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.terminalKill, {
      sessionId: 1,
      extra: true,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.updateCheck, { proxy: 'http://127.0.0.1:7890' })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.updateCheck, { proxy: '' })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.updateCheck, { proxy: 'http://127.0.0.1:7890', extra: true })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.appSetLocalePreference, 'zh-TW')).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.appSetLocalePreference, 'fr')).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsList, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsList, {})).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsCreateFromImage, {
      slug: 'moon-cat',
      displayName: 'Moon Cat',
      description: 'A quiet companion.',
      dialogTitle: '选择透明背景的宠物图片',
      dialogFilterName: '宠物图片',
    })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsCreateFromImage, {
      slug: 'moon-cat',
      displayName: 'Moon Cat',
      description: 'A quiet companion.',
      dialogTitle: 'Bad\nTitle',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsCreateFromAtlas, {
      slug: 'moon-cat',
      displayName: 'Moon Cat',
      description: 'A quiet companion.',
    })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsCreateFromAtlas, {
      slug: '../escape',
      displayName: 'Moon Cat',
      description: 'A quiet companion.',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsCreateFromAtlas, {
      slug: 'moon-cat',
      displayName: 'Moon Cat',
      description: 'A quiet companion.',
      atlasPath: '/tmp/private.png',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsOpenFolder, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShow, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsHide, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShowContextMenu, {
      closeLabel: '关闭宠物',
    })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShowContextMenu, {
      closeLabel: '   ',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShowContextMenu, {
      closeLabel: 'x'.repeat(81),
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShowContextMenu, {
      closeLabel: 'Close\nPet',
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsShowContextMenu, {
      closeLabel: 'Close pet',
      extra: true,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsDragWindow, {
      phase: 'move',
      x: -1_240.5,
      y: 480,
    })).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsDragWindow, {
      phase: 'move',
      x: Number.NaN,
      y: 480,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsDragWindow, {
      phase: 'teleport',
      x: 120,
      y: 480,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsDragWindow, {
      phase: 'end',
      x: 120,
      y: 480,
      windowId: 2,
    })).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsSetInteractiveRegions, [
      { x: 100, y: 220, width: 144, height: 160 },
    ])).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsSetInteractiveRegions, [
      { x: -1, y: 0, width: 20, height: 20 },
    ])).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusMainWindow, undefined)).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusMainWindow, {})).toBe(false)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusSession, 'session-123')).toBe(true)
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.petsFocusSession, '../escape')).toBe(false)
  })

  it('pins the reported appearance colors to literal 6-digit hex', () => {
    // Both values reach BrowserWindow.setBackgroundColor, which also accepts
    // #AARRGGBB — an 8-digit value would let a compromised renderer make the
    // window translucent (click-through, overlay spoofing). So the boundary
    // takes exactly #RRGGBB and nothing else.
    const valid = {
      isDark: true,
      background: '#0E0E0E',
      lightBackground: '#FFFFFF',
      followSystem: false,
    }
    expect(validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.appearanceSetApplied, valid)).toBe(true)

    for (const invalid of [
      undefined,
      'dark',
      { isDark: true, background: '#0E0E0E', lightBackground: '#FFFFFF' },
      { isDark: true, background: '#0E0E0E', followSystem: false },
      { isDark: 'true', background: '#0E0E0E', lightBackground: '#FFFFFF', followSystem: false },
      { ...valid, background: '#0E0' },
      { ...valid, background: 'black' },
      { ...valid, background: 'rgb(0 0 0)' },
      { ...valid, background: '#800E0E0E' },
      { ...valid, lightBackground: '#80FFFFFF' },
      { ...valid, lightBackground: 'white' },
      { ...valid, extra: 1 },
    ]) {
      expect(
        validateElectronIpcPayload(ELECTRON_IPC_CHANNELS.appearanceSetApplied, invalid),
        JSON.stringify(invalid),
      ).toBe(false)
    }
  })

  it('keeps the appearance channel away from the pet window', () => {
    // The pet window is transparent and must not repaint the main window.
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.appearanceSetApplied,
    )).toBe(false)
  })

  it('gives the pet renderer only runtime bootstrap and companion controls', () => {
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.appGetLocalePreference,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.appSetLocalePreference,
    )).toBe(false)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.appGetPreferredSystemLanguages,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.runtimeGetServerUrl,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.runtimeGetPetAccessToken,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.runtimeGetLocalAccessToken,
    )).toBe(false)
    expect(isElectronIpcChannelAllowedForPetWindow(ELECTRON_IPC_CHANNELS.petsList)).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(ELECTRON_IPC_CHANNELS.petsHide)).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.petsShowContextMenu,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.petsDragWindow,
    )).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(ELECTRON_IPC_CHANNELS.petsFocusSession)).toBe(true)
    expect(isElectronIpcChannelAllowedForPetWindow(
      ELECTRON_IPC_CHANNELS.petsFocusMainWindow,
    )).toBe(true)

    for (const forbidden of [
      ELECTRON_IPC_CHANNELS.notificationOpenSettings,
      ELECTRON_IPC_CHANNELS.runtimeGetLocalAccessToken,
      ELECTRON_IPC_CHANNELS.shellOpen,
      ELECTRON_IPC_CHANNELS.shellOpenPath,
      ELECTRON_IPC_CHANNELS.dialogOpen,
      ELECTRON_IPC_CHANNELS.petsCreateFromImage,
      ELECTRON_IPC_CHANNELS.petsCreateFromAtlas,
      ELECTRON_IPC_CHANNELS.updateRelaunch,
      ELECTRON_IPC_CHANNELS.terminalSpawn,
      ELECTRON_IPC_CHANNELS.previewOpen,
      ELECTRON_IPC_CHANNELS.appModeSet,
      ELECTRON_IPC_CHANNELS.adaptersRestartSidecar,
    ]) {
      expect(isElectronIpcChannelAllowedForPetWindow(forbidden)).toBe(false)
    }
  })
})
