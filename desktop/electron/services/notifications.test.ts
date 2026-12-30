import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import {
  notificationPermissionState,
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
  it('defers restoring the main window for approvals and scheduled runs until the renderer accepts the click', () => {
    const main = readFileSync(resolve(__dirname, '../main.ts'), 'utf8')
    const action = main.slice(main.indexOf('function emitNotificationAction('), main.indexOf('function broadcastLocaleChanged('))
    const focus = main.slice(main.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.windowFocus,'),
      main.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.windowIsMaximized,'))
    const mainWindow = { webContents: { send: vi.fn() }, focus: vi.fn() }
    const requestMainWindow = vi.fn()
    const registerHandler = vi.fn()
    const emit = runInNewContext(transpile(action + '\n' + focus + '\nemitNotificationAction', { target: ScriptTarget.ES2022 }), {
      mainWindow, requestMainWindow, registerHandler,
      currentWindow: (window: unknown) => window,
      ELECTRON_EVENT_CHANNELS: { notificationAction: 'click' },
      ELECTRON_IPC_CHANNELS: { windowFocus: 'focus' },
    }) as (payload: unknown) => void
    for (const extra of [{ agentMatesApprovalKey: 'approval' }, { agentMatesScheduled: true }]) {
      emit({ extra })
      expect(mainWindow.webContents.send).toHaveBeenLastCalledWith('click', { extra })
      expect(requestMainWindow).not.toHaveBeenCalled()
    }
    const focusWindow = registerHandler.mock.calls[0]![1]
    focusWindow(mainWindow)
    expect(requestMainWindow).toHaveBeenCalledTimes(1)
    const auxiliary = { focus: vi.fn() }
    focusWindow(auxiliary)
    expect(auxiliary.focus).toHaveBeenCalledOnce()
    expect(requestMainWindow).toHaveBeenCalledTimes(1)
    emit({ target: { type: 'session', sessionId: 'ordinary' } })
    expect(requestMainWindow).toHaveBeenCalledTimes(2)
  })

  it('reports Electron notification support as host permission state', () => {
    expect(notificationPermissionState(fakeNotificationClass(true).NotificationClass)).toBe('granted')
    expect(requestNotificationPermission(fakeNotificationClass(false).NotificationClass)).toBe('denied')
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

  it('keeps the original approval clickable when the renderer replays it with a new local ID', () => {
    const { NotificationClass, handlers, show } = fakeNotificationClass()
    const target = { type: 'session', sessionId: 'session-1' }
    const extra = { agentMatesApprovalKey: 'original', agentMatesTarget: JSON.stringify(target) }
    const onAction = vi.fn()
    const send = (id: number) => sendDesktopNotification({
      NotificationClass, options: { id, title: 'Write', target, extra }, onAction,
    })

    send(1)
    send(2)
    expect(show).toHaveBeenCalledTimes(1)
    handlers.get('click')?.()
    handlers.get('click')?.()
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onAction).toHaveBeenCalledWith({ id: 1, target, extra, action: 'click' })
    send(3)
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('allows another delivery after a failed approval notification or a throwing show', () => {
    const { NotificationClass, handlers, show } = fakeNotificationClass()
    const send = () => sendDesktopNotification({
      NotificationClass, options: { title: 'Write', extra: { agentMatesApprovalKey: 'retry' } }, onAction: vi.fn(),
    })
    show.mockImplementationOnce(() => { throw new Error('show failed') })
    expect(send).toThrow('show failed')
    send()
    const fail = handlers.get('failed')
    fail?.()
    send()
    fail?.()
    send()
    expect(show).toHaveBeenCalledTimes(3)
  })

  it('keeps dismissed approvals in a bounded history, without suppressing other notifications', () => {
    const { NotificationClass, handlers, show } = fakeNotificationClass()
    const send = (key?: string) => sendDesktopNotification({
      NotificationClass, options: { title: 'Review', extra: { agentMatesApprovalKey: key } }, onAction: vi.fn(),
    })
    for (let index = 0; index <= 1024; index++) {
      expect(send('dismissed-' + index)).toBe(true)
      handlers.get('close')?.()
    }
    expect(send('dismissed-1024')).toBe(false)
    expect(send('dismissed-0')).toBe(true)
    expect(send()).toBe(true)
    expect(send()).toBe(true)
    expect(show).toHaveBeenCalledTimes(1028)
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
