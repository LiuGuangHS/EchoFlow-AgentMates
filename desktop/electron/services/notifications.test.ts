import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { ELECTRON_IPC_CHANNELS } from '../ipc/channels'
import {
  notificationPermissionState,
  notificationSettingsUrl,
  requestNotificationPermission,
  sendDesktopNotification,
  validateNotificationOptions,
  type ElectronNotificationConstructor,
} from './notifications'

function fakeNotificationClass(supported = true) {
  const handlers = new Map<string, () => void>()
  const show = vi.fn()
  const NotificationClass = vi.fn(function (_options: unknown) {
    return {
      show,
      on(event: 'click' | 'close' | 'failed', handler: () => void) {
        handlers.set(event, handler)
        return this
      },
    }
  }) as unknown as ElectronNotificationConstructor & ReturnType<typeof vi.fn>
  NotificationClass.isSupported = () => supported
  return { NotificationClass, handlers, show }
}

describe('Electron notification service', () => {
  it('reports Electron notification support as host permission state', () => {
    expect(notificationPermissionState(fakeNotificationClass(true).NotificationClass)).toBe('granted')
    expect(requestNotificationPermission(fakeNotificationClass(false).NotificationClass)).toBe('denied')
  })

  it('opens only the main process platform settings from the live main frame, including development runs', async () => {
    const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8')
    const guard = main.slice(main.indexOf('function desktopSettingsWindow('), main.indexOf('function registerHandler'))
    const registration = main.slice(
      main.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.notificationOpenSettings,'),
      main.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.notificationSend,'),
    )
    const handlers = new Map<string, (event: unknown) => boolean | Promise<boolean>>()
    const mainFrame = {}
    const sender = { mainFrame }
    const event = { sender, senderFrame: mainFrame }
    const openSystemSettingsUrl = vi.fn().mockResolvedValue(true)
    const context = {
      ELECTRON_IPC_CHANNELS, notificationSettingsUrl, openSystemSettingsUrl,
      registerHandler: handlers.set.bind(handlers),
      mainWindow: { webContents: sender, isDestroyed: () => false },
      app: { isPackaged: false }, process: { platform: 'win32' }, isQuitting: false,
    }
    runInNewContext(transpile(guard + registration, { target: ScriptTarget.ES2022 }), context)
    const open = handlers.get(ELECTRON_IPC_CHANNELS.notificationOpenSettings)!
    expect(() => open({ ...event, sender: { mainFrame } })).toThrow('Main desktop frame')
    expect(() => open({ ...event, senderFrame: {} })).toThrow('Main desktop frame')
    context.isQuitting = true
    expect(() => open(event)).toThrow('Main desktop frame')
    context.isQuitting = false
    expect(openSystemSettingsUrl).not.toHaveBeenCalled()

    expect(await open(event)).toBe(true)
    context.process.platform = 'darwin'
    context.app.isPackaged = true
    expect(await open(event)).toBe(true)
    context.process.platform = 'linux'
    expect(await open(event)).toBe(false)
    expect(openSystemSettingsUrl.mock.calls).toEqual([
      ['ms-settings:notifications'],
      ['x-apple.systempreferences:com.apple.preference.notifications'],
    ])
  })

  it('validates notification payloads before constructing OS notifications', () => {
    expect(validateNotificationOptions({ title: 'Done', body: 'Task complete' })).toBe(true)
    expect(validateNotificationOptions({ title: '' })).toBe(false)
    expect(validateNotificationOptions({ title: 'Done', extra: [] })).toBe(false)
  })

  it('shows a notification and forwards click targets through the host action channel', () => {
    const { NotificationClass, handlers, show } = fakeNotificationClass(true)
    const onAction = vi.fn()
    const onLifecycle = vi.fn()
    const target = { type: 'session', sessionId: 'session-1' }

    expect(sendDesktopNotification({
      NotificationClass,
      options: {
        id: 1,
        title: 'Done',
        body: 'Task complete',
        extra: { agentMatesTarget: JSON.stringify(target) },
        target,
      },
      onAction,
      onLifecycle,
    })).toBe(true)

    expect(NotificationClass).toHaveBeenCalledWith({
      title: 'Done',
      body: 'Task complete',
      icon: undefined,
    })
    expect(show).toHaveBeenCalledTimes(1)
    expect(handlers.has('close')).toBe(true)
    expect(handlers.has('failed')).toBe(true)

    handlers.get('click')?.()
    expect(onAction).toHaveBeenCalledWith({
      id: 1,
      extra: { agentMatesTarget: JSON.stringify(target) },
      target,
      action: 'click',
    })
    expect(onLifecycle).not.toHaveBeenCalled()
  })

  it('propagates a failed show without submitting another notification', () => {
    const { NotificationClass, show } = fakeNotificationClass()
    show.mockImplementationOnce(() => { throw new Error('show failed') })
    expect(() => sendDesktopNotification({
      NotificationClass,
      options: { title: 'Done' },
      onAction: vi.fn(),
    })).toThrow('show failed')
    expect(show).toHaveBeenCalledTimes(1)
    expect(NotificationClass).toHaveBeenCalledTimes(1)
  })

  it('reports close and failed lifecycle events for smoke diagnostics', () => {
    const { NotificationClass, handlers } = fakeNotificationClass(true)
    const onLifecycle = vi.fn()

    expect(sendDesktopNotification({
      NotificationClass,
      options: { title: 'Done' },
      onAction: vi.fn(),
      onLifecycle,
    })).toBe(true)

    handlers.get('close')?.()
    expect(onLifecycle).toHaveBeenCalledWith('close')

    expect(sendDesktopNotification({
      NotificationClass,
      options: { title: 'Done again' },
      onAction: vi.fn(),
      onLifecycle,
    })).toBe(true)

    handlers.get('failed')?.()
    expect(onLifecycle).toHaveBeenCalledWith('failed')
  })

  it('does not construct notifications when the platform does not support them', () => {
    const { NotificationClass } = fakeNotificationClass(false)

    expect(sendDesktopNotification({
      NotificationClass,
      options: { title: 'Done' },
      onAction: vi.fn(),
    })).toBe(false)
    expect(NotificationClass).not.toHaveBeenCalled()
  })

  it('rejects malformed notification payloads before constructing Electron notifications', () => {
    const { NotificationClass } = fakeNotificationClass(true)

    expect(() => sendDesktopNotification({
      NotificationClass,
      options: { body: 'Missing title' },
      onAction: vi.fn(),
    })).toThrow('Invalid Electron notification payload')
    expect(NotificationClass).not.toHaveBeenCalled()
  })
})
