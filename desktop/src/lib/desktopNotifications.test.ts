import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendDesktopNotification } from '../../electron/services/notifications'

const notificationPluginMock = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
  onAction: vi.fn(),
}))

const coreApiMock = vi.hoisted(() => ({
  invoke: vi.fn(),
}))

const eventApiMock = vi.hoisted(() => ({
  listen: vi.fn(),
}))

const shellApiMock = vi.hoisted(() => ({
  open: vi.fn(),
}))

const requestUserAttentionMock = vi.hoisted(() => vi.fn())

const windowApiMock = vi.hoisted(() => ({
  requestUserAttention: requestUserAttentionMock,
  getCurrentWindow: vi.fn(() => ({
    requestUserAttention: requestUserAttentionMock,
  })),
  UserAttentionType: {
    Critical: 1,
    Informational: 2,
  },
}))

vi.mock('@tauri-apps/plugin-notification', () => notificationPluginMock)

vi.mock('@tauri-apps/api/core', () => coreApiMock)

vi.mock('@tauri-apps/api/event', () => eventApiMock)

vi.mock('@tauri-apps/api/window', () => windowApiMock)

vi.mock('@tauri-apps/plugin-shell', () => shellApiMock)

import {
  getDesktopNotificationPermission,
  installDesktopNotificationClickListener,
  notifyDesktop,
  openDesktopNotificationSettings,
  requestDesktopNotificationPermission,
  resetDesktopNotificationsForTests,
  setNativeNotificationSenderForTests,
} from './desktopNotifications'

import { browserHost } from './desktopHost/browserHost'

import { getBaseUrl, setAuthToken, setBaseUrl } from '../api/client'
import { connectionSignal } from '../api/connectionLifetime'
import { tasksApi } from '../api/tasks'
import { useScheduledTaskDesktopNotifications } from '../hooks/useScheduledTaskDesktopNotifications'
import * as desktopRuntime from './desktopRuntime'
import { useSettingsStore } from '../stores/settingsStore'

function deferredResult() {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>(finish => { resolve = finish })
  return { promise, resolve }
}

function toggleOffAndOn() {
  useSettingsStore.setState({ desktopNotificationsEnabled: false })
  useSettingsStore.setState({ desktopNotificationsEnabled: true })
}

function reconnectSameHost() {
  setAuthToken('fixture-replacement')
  setAuthToken(null)
}

describe('desktopNotifications', () => {
  const installElectronNotificationHost = () => {
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        notifications: true,
        shell: true,
      },
      commands: {
        ...browserHost.commands,
        invoke: (command, args) => args === undefined
          ? coreApiMock.invoke(command)
          : coreApiMock.invoke(command, args),
      },
      events: {
        ...browserHost.events,
        listen: (eventName, handler) => eventApiMock.listen(eventName, handler),
      },
      shell: {
        ...browserHost.shell,
        open: shellApiMock.open,
      },
      notifications: {
        ...browserHost.notifications,
        permissionState: async () => {
          const granted = await notificationPluginMock.isPermissionGranted()
          return granted ? 'granted' : 'denied'
        },
        requestPermission: notificationPluginMock.requestPermission,
        send: notificationPluginMock.sendNotification,
        onAction: async (handler) => {
          const unlisten = await notificationPluginMock.onAction(handler)
          if (typeof unlisten === 'function') return unlisten
          if (unlisten && typeof unlisten === 'object' && 'unregister' in unlisten) {
            return () => {
              void (unlisten as { unregister: () => unknown }).unregister()
            }
          }
          return () => {}
        },
      },
      window: {
        ...browserHost.window,
        requestAttention: requestUserAttentionMock,
        focus: vi.fn().mockResolvedValue(undefined),
      },
    }
  }

  beforeEach(() => {
    vi.useRealTimers()
    resetDesktopNotificationsForTests()
    coreApiMock.invoke.mockReset()
    eventApiMock.listen.mockReset()
    shellApiMock.open.mockReset()
    notificationPluginMock.isPermissionGranted.mockReset()
    notificationPluginMock.requestPermission.mockReset()
    notificationPluginMock.sendNotification.mockReset()
    notificationPluginMock.onAction.mockReset()
    windowApiMock.getCurrentWindow.mockClear()
    windowApiMock.requestUserAttention.mockReset()
    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Linux x86_64',
    })
    installElectronNotificationHost()
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
  })

  it('sends through the desktop notification host when permission is already granted', async () => {
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)

    notifyDesktop({
      dedupeKey: 'permission:1',
      title: 'Permission required',
      body: 'Approve command execution',
    })

    await vi.waitFor(() => expect(notificationPluginMock.sendNotification).toHaveBeenCalledTimes(1))
    expect(notificationPluginMock.isPermissionGranted).toHaveBeenCalledTimes(1)
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
    expect(notificationPluginMock.sendNotification).toHaveBeenCalledWith({
      title: 'Permission required',
      body: 'Approve command execution',
    })
  })

  it('passes notification targets through the desktop notification payload', async () => {
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    const target = { type: 'session' as const, sessionId: 'session-1', title: 'Build fix' }

    await expect(notifyDesktop({
      dedupeKey: 'permission:targeted',
      title: 'Permission required',
      body: 'Approve command execution',
      target,
    })).resolves.toBe(true)

    expect(notificationPluginMock.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Permission required',
      body: 'Approve command execution',
      id: expect.any(Number),
      extra: {
        agentMatesTarget: JSON.stringify(target),
      },
    }))
  })

  it('does not request notification permission from a blocking permission prompt', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    notificationPluginMock.isPermissionGranted.mockResolvedValue(false)

    notifyDesktop({ title: 'Permission required' })

    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(notificationPluginMock.sendNotification).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(
      '[desktopNotifications] native notification permission was not granted',
    )
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('uses the macOS native bridge for foreground-visible notifications', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockResolvedValueOnce(true)

    await expect(notifyDesktop({
      title: 'Permission required',
      body: 'Approve command execution',
    })).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('macos_send_notification', {
      title: 'Permission required',
      body: 'Approve command execution',
    })
    expect(notificationPluginMock.sendNotification).not.toHaveBeenCalled()
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
  })

  it('passes notification targets through the macOS native bridge', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockResolvedValueOnce(true)
    const target = { type: 'session' as const, sessionId: 'session-1', title: 'Build fix' }

    await expect(notifyDesktop({
      title: 'Permission required',
      body: 'Approve command execution',
      target,
    })).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('macos_send_notification', {
      title: 'Permission required',
      body: 'Approve command execution',
      target: JSON.stringify(target),
    })
  })

  it('does not request macOS permission from a blocking permission prompt', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockResolvedValueOnce(false)

    await expect(notifyDesktop({ title: 'Permission required' })).resolves.toBe(false)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('macos_send_notification', {
      title: 'Permission required',
      body: undefined,
    })
    expect(coreApiMock.invoke).not.toHaveBeenCalledWith('macos_request_notification_permission')
    expect(warnSpy).toHaveBeenCalledWith(
      '[desktopNotifications] native notification permission was not granted',
    )
    warnSpy.mockRestore()
  })

  it('does not fall back to the generic notification bridge when the macOS bridge fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockRejectedValueOnce(new Error('bridge unavailable'))
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)

    await expect(notifyDesktop({ title: 'Permission required' })).resolves.toBe(false)

    expect(notificationPluginMock.sendNotification).not.toHaveBeenCalled()
    expect(notificationPluginMock.isPermissionGranted).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('does not send or consume dedupe keys when desktop notifications are disabled', async () => {
    const sender = vi.fn(async () => true)
    setNativeNotificationSenderForTests(sender)
    useSettingsStore.setState({ desktopNotificationsEnabled: false })

    notifyDesktop({ dedupeKey: 'permission:1', title: 'Permission required' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sender).not.toHaveBeenCalled()

    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    notifyDesktop({ dedupeKey: 'permission:1', title: 'Permission required' })
    await vi.waitFor(() => expect(sender).toHaveBeenCalledTimes(1))
  })

  it.each([
    { platform: 'Linux x86_64', change: 'disable', revoke: () => useSettingsStore.setState({ desktopNotificationsEnabled: false }) },
    { platform: 'Win32', change: 'disable and re-enable', revoke: toggleOffAndOn },
    { platform: 'Linux x86_64', change: 'same-host reconnect', revoke: reconnectSameHost },
  ])('discards a late $platform permission grant after $change', async ({ platform, revoke }) => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
    const permission = deferredResult()
    const check = platform === 'Win32' ? coreApiMock.invoke : notificationPluginMock.isPermissionGranted
    check.mockReturnValueOnce(permission.promise).mockResolvedValue(true)
    const options = {
      title: 'Scheduled result', dedupeKey: 'scheduled-task:run-1', target: { type: 'scheduled' as const },
    }
    const pending = notifyDesktop(options)
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
    revoke()
    permission.resolve(true)
    await expect(pending).resolves.toBe(false)
    expect(notificationPluginMock.sendNotification).not.toHaveBeenCalled()

    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    await expect(notifyDesktop(options)).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(notificationPluginMock.sendNotification).toHaveBeenCalledOnce()
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
  })

  it.each([
    { change: 'off/on', revoke: toggleOffAndOn },
    { change: 'same-host reconnect', revoke: reconnectSameHost },
  ])('immediately frees the key and cooldown after $change while the old permission query stalls', async ({ change, revoke }) => {
    const permission = deferredResult()
    const freshPermission = deferredResult()
    const check = notificationPluginMock.isPermissionGranted
    check.mockReturnValueOnce(permission.promise).mockReturnValueOnce(freshPermission.promise).mockResolvedValue(true)
    const options = { title: 'Approval', dedupeKey: 'permission:1', cooldownScope: 'permission-prompt' }
    const settled = vi.fn()
    const pending = notifyDesktop(options).then(settled)
    try {
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
      await expect(notifyDesktop(options)).resolves.toBe(false)
      revoke()
      if (change === 'same-host reconnect') {
        // A replacement connection needs its own notification preference.
        expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(false)
        await expect(notifyDesktop(options)).resolves.toBe(false)
        expect(check).toHaveBeenCalledOnce()
        useSettingsStore.setState({ desktopNotificationsEnabled: true })
      }
      const fresh = notifyDesktop({ ...options, title: 'Fresh approval' })
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(false))
      const duplicate = notifyDesktop(options)
      freshPermission.resolve(true)
      await expect(fresh).resolves.toBe(true)
      await expect(duplicate).resolves.toBe(false)
    } finally {
      permission.resolve(true)
      freshPermission.resolve(true)
      await pending
    }
    expect(notificationPluginMock.sendNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'Fresh approval' }),
    )
  })

  it.each(['MacIntel', 'Win32', 'Linux x86_64'])('keeps an already submitted %s send and its dedupe result', async platform => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    coreApiMock.invoke.mockResolvedValue(true)
    const sender = platform === 'MacIntel' ? coreApiMock.invoke : notificationPluginMock.sendNotification
    const delivery = deferredResult()
    sender.mockReturnValueOnce(delivery.promise)
    const options = { title: 'Completed', dedupeKey: 'scheduled-task:run-2' }
    const pending = notifyDesktop(options)
    await vi.waitFor(() => expect(sender).toHaveBeenCalledOnce())
    toggleOffAndOn()
    reconnectSameHost()
    await expect(notifyDesktop(options)).resolves.toBe(false)
    delivery.resolve(true)
    await expect(pending).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(sender).toHaveBeenCalledOnce()
  })

  it('allows a local browser notification without a session or server credentials', async () => {
    const show = Object.assign(vi.fn(), { permission: 'granted' })
    vi.stubGlobal('Notification', show)
    Reflect.deleteProperty(window, 'desktopHost')
    try {
      await expect(notifyDesktop({ title: 'Local test' })).resolves.toBe(true)
      expect(show).toHaveBeenCalledExactlyOnceWith('Local test', expect.any(Object))
    } finally {
      vi.unstubAllGlobals()
      installElectronNotificationHost()
    }
  })

  it('does not consume dedupe keys when native notification delivery fails', async () => {
    const sender = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setNativeNotificationSenderForTests(sender)

    await expect(notifyDesktop({ dedupeKey: 'permission:retry', title: 'Permission required' })).resolves.toBe(false)
    await expect(notifyDesktop({ dedupeKey: 'permission:retry', title: 'Permission required' })).resolves.toBe(true)

    expect(sender).toHaveBeenCalledTimes(2)
    warnSpy.mockRestore()
  })

  it('reports and requests native notification permission', async () => {
    notificationPluginMock.isPermissionGranted.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    notificationPluginMock.requestPermission.mockResolvedValue('granted')
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: { permission: 'default' },
    })

    await expect(getDesktopNotificationPermission()).resolves.toBe('default')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted')
    expect(notificationPluginMock.requestPermission).toHaveBeenCalledTimes(1)
  })

  it('reads and requests Windows notification permission through the native plugin command', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    })
    coreApiMock.invoke
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce('granted')

    await expect(getDesktopNotificationPermission()).resolves.toBe('granted')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted')

    expect(coreApiMock.invoke).toHaveBeenNthCalledWith(1, 'plugin:notification|is_permission_granted')
    expect(coreApiMock.invoke).toHaveBeenNthCalledWith(2, 'plugin:notification|request_permission')
    expect(notificationPluginMock.isPermissionGranted).not.toHaveBeenCalled()
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
  })

  it('sends Windows notifications when the native plugin reports permission granted', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    })
    coreApiMock.invoke.mockResolvedValueOnce(true)

    await expect(notifyDesktop({
      title: 'Permission required',
      body: 'Approve command execution',
    })).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('plugin:notification|is_permission_granted')
    expect(notificationPluginMock.isPermissionGranted).not.toHaveBeenCalled()
    expect(notificationPluginMock.sendNotification).toHaveBeenCalledWith({
      title: 'Permission required',
      body: 'Approve command execution',
    })
  })

  it('opens Windows notification settings through the native command', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    })
    coreApiMock.invoke.mockResolvedValueOnce(true)

    await expect(openDesktopNotificationSettings()).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('open_windows_notification_settings')
    expect(shellApiMock.open).not.toHaveBeenCalled()
  })

  it('opens macOS notification settings through the native command before shell fallback', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockResolvedValueOnce(true)

    await expect(openDesktopNotificationSettings()).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('macos_open_notification_settings')
    expect(shellApiMock.open).not.toHaveBeenCalled()
  })

  it('falls back to shell.open for macOS notification settings when native command is unavailable', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockRejectedValueOnce(new Error('unavailable'))

    await expect(openDesktopNotificationSettings()).resolves.toBe(true)

    expect(coreApiMock.invoke).toHaveBeenCalledWith('macos_open_notification_settings')
    expect(shellApiMock.open).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.notifications')
  })

  it('reports and requests macOS notification permission through the native bridge', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke
      .mockResolvedValueOnce('default')
      .mockResolvedValueOnce('granted')

    await expect(getDesktopNotificationPermission()).resolves.toBe('default')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted')

    expect(coreApiMock.invoke).toHaveBeenNthCalledWith(1, 'macos_notification_permission_state')
    expect(coreApiMock.invoke).toHaveBeenNthCalledWith(2, 'macos_request_notification_permission')
    expect(notificationPluginMock.requestPermission).not.toHaveBeenCalled()
  })

  it('does not use the generic notification permission fallback on macOS bridge errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    coreApiMock.invoke.mockRejectedValueOnce(new Error('bridge unavailable'))
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)

    await expect(getDesktopNotificationPermission()).resolves.toBe('unsupported')

    expect(notificationPluginMock.isPermissionGranted).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('sends a native notification once for a dedupe key', async () => {
    const sender = vi.fn(async () => true)
    setNativeNotificationSenderForTests(sender)

    void notifyDesktop({
      dedupeKey: 'permission:1',
      title: 'Permission required',
      body: 'Approve command execution',
    })
    void notifyDesktop({
      dedupeKey: 'permission:1',
      title: 'Permission required',
      body: 'Approve command execution',
    })
    await vi.waitFor(() => expect(sender).toHaveBeenCalledTimes(1))

    expect(sender).toHaveBeenCalledWith({
      title: 'Permission required',
      body: 'Approve command execution',
    })
  })

  function installNotificationService() {
    const show = vi.fn()
    const failures: Array<() => void> = []
    class TestNotification {
      static isSupported() { return true }
      show = show
      on(event: string, handler: () => void) {
        if (event === 'failed') failures.push(handler)
        return this
      }
    }
    const deliver = (options: unknown) => sendDesktopNotification({
      NotificationClass: TestNotification, options, onAction: vi.fn(),
    })
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    notificationPluginMock.sendNotification.mockImplementation(deliver)
    coreApiMock.invoke.mockImplementation((command, options) =>
      command === 'plugin:notification|is_permission_granted' ? true : deliver(options))
    return { show, failures }
  }

  it.each(['Linux x86_64', 'MacIntel', 'Win32'])('keeps two approvals at two notifications after a renderer reload on %s', async (platform) => {
    vi.useFakeTimers()
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
    const { show } = installNotificationService()
    const prompt = (sessionId: string, requestId: string) => notifyDesktop({
      title: 'Permission required',
      body: 'Write',
      target: { type: 'session', sessionId },
      requestAttention: true,
      cooldownScope: 'permission-prompt',
      dedupeKey: `permission:${platform}-${requestId}`,
    })

    await prompt('A', 'first')
    vi.advanceTimersByTime(751)
    await prompt('B', 'second')
    expect(show).toHaveBeenCalledTimes(2)
    resetDesktopNotificationsForTests()
    await prompt('B', 'second')
    vi.advanceTimersByTime(751)
    await prompt('A', 'first')
    expect(show).toHaveBeenCalledTimes(2)
    expect(requestUserAttentionMock).toHaveBeenCalledTimes(2)
    // A replay must not start the cooldown for a fresh request.
    await expect(prompt('A', 'new')).resolves.toBe(true)
    await expect(prompt('B', 'next')).resolves.toBe(false)
    expect(show).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(751)
    await expect(prompt('B', 'next')).resolves.toBe(true)
    expect(show).toHaveBeenCalledTimes(4)
  })

  it.each(['Linux x86_64', 'Win32', 'MacIntel'])('allows a rejected scheduled delivery to retry on %s', async platform => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    coreApiMock.invoke.mockResolvedValue(true)
    const send = platform === 'MacIntel' ? coreApiMock.invoke : notificationPluginMock.sendNotification
    send.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const options = { title: 'Done', dedupeKey: 'scheduled-task:retry', target: { type: 'scheduled' as const } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(notifyDesktop(options)).resolves.toBe(false)
      await expect(notifyDesktop(options)).resolves.toBe(true)
      await expect(notifyDesktop(options)).resolves.toBe(false)
      expect(send).toHaveBeenCalledTimes(2)
      const payload = send.mock.calls[1]![platform === 'MacIntel' ? 1 : 0]
      expect(payload).toMatchObject({ extra: { agentMatesScheduled: true } })
    } finally {
      warn.mockRestore()
    }
  })

  it('retries after async failure and distinguishes sessions, request kinds and owner instances', async () => {
    const { show, failures } = installNotificationService()
    const prompt = (sessionId: string, requestInstanceId?: string, computer = false) => notifyDesktop({
      title: 'Review',
      target: { type: 'session', sessionId },
      approval: { permissionType: computer ? 'computer_use' : 'tool', requestId: 'reused', requestInstanceId },
      cooldownScope: 'permission-prompt',
      cooldownMs: 0,
      dedupeKey: computer ? 'computer-use-permission:reused' : 'permission:reused',
    })
    await expect(prompt('A', 'first')).resolves.toBe(true)
    failures[0]!()
    await expect(prompt('A', 'first')).resolves.toBe(true)
    await expect(prompt('A', 'first')).resolves.toBe(false)
    await expect(prompt('B', 'first')).resolves.toBe(true)
    await expect(prompt('B', 'second')).resolves.toBe(true)
    await expect(prompt('B')).resolves.toBe(true)
    await expect(prompt('B', undefined, true)).resolves.toBe(true)
    expect(show).toHaveBeenCalledTimes(6)
  })

  it('forgets the host cooldown on failure without releasing a newer delivery', async () => {
    vi.useFakeTimers()
    vi.advanceTimersByTime(750)
    const { failures } = installNotificationService()
    const prompt = (id: string) => notifyDesktop({
      title: 'Review', target: { type: 'session', sessionId: 'failure' },
      approval: { permissionType: 'tool', requestId: id },
      cooldownScope: 'permission-prompt', dedupeKey: `permission:${id}`,
    })
    await expect(prompt('one')).resolves.toBe(true)
    failures[0]!()
    await expect(prompt('one')).resolves.toBe(true)
    failures[0]!()
    await expect(prompt('two')).resolves.toBe(false)
    vi.advanceTimersByTime(750)
    await expect(prompt('two')).resolves.toBe(true)
    vi.useRealTimers()
  })

  it('bounds dedupe history while keeping recent notifications deduplicated', async () => {
    const sender = vi.fn(async () => true)
    setNativeNotificationSenderForTests(sender)
    for (let index = 0; index <= 1024; index += 1) {
      await notifyDesktop({ title: 'Complete', dedupeKey: `turn:${index}` })
    }
    await expect(notifyDesktop({ title: 'Complete', dedupeKey: 'turn:1024' })).resolves.toBe(false)
    await expect(notifyDesktop({ title: 'Complete', dedupeKey: 'turn:0' })).resolves.toBe(true)
  })

  it('bounds ID fallbacks, consumes clicked IDs, and keeps embedded targets routable', async () => {
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    eventApiMock.listen.mockResolvedValue(() => {})
    const onTarget = vi.fn()
    let click: (payload: unknown) => void = () => {}
    notificationPluginMock.onAction.mockImplementation(async (handler) => {
      click = handler
      return () => {}
    })
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    const target = { type: 'session' as const, sessionId: 'session-1' }
    for (let index = 0; index <= 1024; index += 1) {
      await notifyDesktop({ title: 'Complete', target })
    }
    const first = notificationPluginMock.sendNotification.mock.calls[0]![0]
    const latest = notificationPluginMock.sendNotification.mock.calls[1024]![0]
    click({ id: first.id })
    expect(onTarget).not.toHaveBeenCalled()
    click({ id: latest.id })
    expect(onTarget).toHaveBeenCalledExactlyOnceWith(target)
    click({ id: latest.id })
    expect(onTarget).toHaveBeenCalledTimes(1)
    click(first)
    expect(onTarget).toHaveBeenCalledTimes(2)
    cleanup()
  })

  it('rejects a retired reminder before sending or consuming the new connection’s dedupe key', async () => {
    const options = {
      title: 'Reminder', dedupeKey: 'same-reminder', target: { type: 'session' as const, sessionId: 'work' },
    }
    const send = vi.fn(() => true)
    setNativeNotificationSenderForTests(send)
    const retired = connectionSignal()
    reconnectSameHost()
    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    await expect(notifyDesktop({ ...options, scheduledOwner: retired })).resolves.toBe(false)
    await expect(notifyDesktop({ ...options, scheduledOwner: connectionSignal() })).resolves.toBe(true)
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps scheduled notification clicks with the sending host when both hosts reuse the same run and session IDs', async () => {
    const previous = getBaseUrl()
    const previousEnabled = useSettingsStore.getState().desktopNotificationsEnabled
    const first = 'https://first.invalid/workspace'
    const second = 'https://second.invalid/workspace'
    function connect(base: string) {
      setBaseUrl(base)
      // A connection change clears the previous host's notification preference.
      // Both fixtures independently opted in when their settings loaded.
      useSettingsStore.setState({ desktopNotificationsEnabled: true })
    }
    const ready = vi.spyOn(desktopRuntime, 'whenDesktopServerReady').mockResolvedValue(undefined)
    const list = vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [{
      id: 'plan', name: 'Plan', cron: '* * * * *', prompt: 'Fixture', createdAt: 1,
      notification: { enabled: true, channels: ['desktop'] },
    }] })
    const run = {
      id: 'run', taskId: 'plan', sessionId: 'shared', taskName: 'Plan', prompt: 'Fixture',
      startedAt: new Date().toISOString(), completedAt: '', status: 'completed' as const,
    }
    const page = vi.spyOn(tasksApi, 'getRecentRuns').mockImplementation(async (_, options) => {
      if (options?.nonterminalOnly) return { runs: [] }
      run.completedAt = new Date().toISOString()
      return { runs: [{ ...run }] }
    })
    const detail = vi.spyOn(tasksApi, 'getRunDetail').mockResolvedValue({ run })
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    eventApiMock.listen.mockResolvedValue(() => {})
    let click!: (event: unknown) => void
    notificationPluginMock.onAction.mockImplementation(async handler => {
      click = handler
      return () => {}
    })
    const navigate = vi.fn()
    let unlisten: (() => void) | undefined
    let unmount: (() => void) | undefined
    try {
      unlisten = await installDesktopNotificationClickListener(navigate)
      connect(first)
      unmount = renderHook(useScheduledTaskDesktopNotifications).unmount
      const sends = notificationPluginMock.sendNotification
      await vi.waitFor(() => expect(sends).toHaveBeenCalledTimes(1))
      connect(second)
      await vi.waitFor(() => expect(sends).toHaveBeenCalledTimes(2))
      const old = sends.mock.calls[0]![0]
      const current = sends.mock.calls[1]![0]
      for (const payload of [old, current]) {
        expect(payload).toMatchObject({
          id: expect.any(Number), extra: expect.any(Object),
          target: { type: 'session', sessionId: 'shared' },
        })
      }
      click({ id: old.id })
      click({ extra: old.extra })
      click({ payload: { target: JSON.stringify(old.target) } })
      expect(navigate).not.toHaveBeenCalled()
      click(current)
      expect(navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'session', sessionId: 'shared' }))
    } finally {
      unmount?.()
      unlisten?.()
      setBaseUrl(previous)
      useSettingsStore.setState({ desktopNotificationsEnabled: previousEnabled })
      ready.mockRestore()
      list.mockRestore()
      page.mockRestore()
      detail.mockRestore()
      for (const base of [first, second]) {
        const scope = ':' + encodeURIComponent(base)
        localStorage.removeItem('agentmates.notifiedDesktopTaskRuns.v1' + scope)
        localStorage.removeItem('agentmates.scheduledTaskNotificationScan.v1' + scope)
      }
    }
  })

  it('does not retain the ID of a failed native send', async () => {
    notificationPluginMock.isPermissionGranted.mockResolvedValue(true)
    eventApiMock.listen.mockResolvedValue(() => {})
    notificationPluginMock.sendNotification.mockRejectedValueOnce(new Error('send failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onTarget = vi.fn()
    let click: (payload: unknown) => void = () => {}
    notificationPluginMock.onAction.mockImplementation(async (handler) => {
      click = handler
      return () => {}
    })
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    await expect(notifyDesktop({ title: 'Complete', target: { type: 'scheduled' } })).resolves.toBe(false)
    const payload = notificationPluginMock.sendNotification.mock.calls[0]![0]
    click({ id: payload.id })
    expect(onTarget).not.toHaveBeenCalled()
    cleanup()
    warn.mockRestore()
  })

  it('forwards notification click targets from native and plugin listeners', async () => {
    const unlistenNative = vi.fn()
    const pluginListener = {
      unregister: vi.fn(function (this: unknown) {
        expect(this).toBe(pluginListener)
      }),
    }
    type NativeClickCallback = (event: { payload: unknown }) => void
    type PluginClickCallback = (notification: unknown) => void
    let nativeCallback: NativeClickCallback = () => {
      throw new Error('native listener was not registered')
    }
    let pluginCallback: PluginClickCallback = () => {
      throw new Error('plugin listener was not registered')
    }
    let nativeRegistered = false
    let pluginRegistered = false
    const sessionTarget = { type: 'session' as const, sessionId: 'session-1', title: 'Build fix' }
    const scheduledTarget = { type: 'scheduled' as const }

    eventApiMock.listen.mockImplementation(async (_eventName: string, callback: (event: { payload: unknown }) => void) => {
      nativeCallback = callback
      nativeRegistered = true
      return unlistenNative
    })
    notificationPluginMock.onAction.mockImplementation(async (callback: (notification: unknown) => void) => {
      pluginCallback = callback
      pluginRegistered = true
      return pluginListener
    })

    const onTarget = vi.fn()
    const cleanup = await installDesktopNotificationClickListener(onTarget)

    expect(nativeRegistered).toBe(true)
    expect(pluginRegistered).toBe(true)
    nativeCallback({ payload: { target: JSON.stringify(sessionTarget) } })
    pluginCallback({ extra: { agentMatesTarget: JSON.stringify(scheduledTarget) } })

    expect(onTarget).toHaveBeenCalledWith(sessionTarget)
    expect(onTarget).toHaveBeenCalledWith(scheduledTarget)

    cleanup()
    expect(unlistenNative).toHaveBeenCalledTimes(1)
    expect(pluginListener.unregister).toHaveBeenCalledTimes(1)
  })

  it('ignores malformed approval targets instead of treating them as completion links', async () => {
    eventApiMock.listen.mockResolvedValue(() => {})
    const onTarget = vi.fn()
    let click!: (payload: unknown) => void
    notificationPluginMock.onAction.mockImplementation(async handler => {
      click = handler
      return () => {}
    })
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    try {
      const target = { type: 'session', sessionId: 'work' }
      for (const approval of [null, {}, { permissionType: 'other', requestId: 'x' }]) {
        click({ target: { ...target, approval } })
      }
      expect(onTarget).not.toHaveBeenCalled()
      expect(window.desktopHost!.window.focus).not.toHaveBeenCalled()
    } finally {
      cleanup()
    }
  })

  it('requests OS-level window attention for blocking prompts', async () => {
    const sender = vi.fn(async () => true)
    setNativeNotificationSenderForTests(sender)

    notifyDesktop({
      requestAttention: true,
      title: 'Permission required',
      body: 'Approve command execution',
    })

    await vi.waitFor(() => expect(sender).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(windowApiMock.requestUserAttention).toHaveBeenCalledTimes(1))
    expect(windowApiMock.requestUserAttention).toHaveBeenCalledWith()
  })

  it('throttles bursts within the same cooldown scope', async () => {
    vi.useFakeTimers()
    const sender = vi.fn(async () => true)
    setNativeNotificationSenderForTests(sender)

    notifyDesktop({ dedupeKey: 'permission:1', cooldownScope: 'permission', title: 'One' })
    notifyDesktop({ dedupeKey: 'permission:2', cooldownScope: 'permission', title: 'Two' })
    await vi.runAllTimersAsync()
    expect(sender).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(751)
    notifyDesktop({ dedupeKey: 'permission:3', cooldownScope: 'permission', title: 'Three' })
    await vi.runAllTimersAsync()
    expect(sender).toHaveBeenCalledTimes(2)
  })
})
