import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ELECTRON_EVENT_CHANNELS, ELECTRON_IPC_CHANNELS } from '../../electron/ipc/channels'
import { setAuthToken } from '../api/client'
import { useSettingsStore } from '../stores/settingsStore'
import { browserHost } from './desktopHost/browserHost'
import { createElectronHost } from './desktopHost/electronHost'
import type { DesktopHost, NotificationPermissionState } from './desktopHost'
import {
  getDesktopNotificationPermission,
  getDesktopNotificationPlatform,
  installDesktopNotificationClickListener,
  notifyDesktop,
  openDesktopNotificationSettings,
  requestDesktopNotificationPermission,
  resetDesktopNotificationsForTests,
  setNativeNotificationSenderForTests,
} from './desktopNotifications'

type Notifications = DesktopHost['notifications']

const notifications = {
  permissionState: vi.fn<Notifications['permissionState']>(),
  requestPermission: vi.fn<Notifications['requestPermission']>(),
  openSettings: vi.fn<Notifications['openSettings']>(),
  send: vi.fn<Notifications['send']>(),
  onAction: vi.fn<Notifications['onAction']>(),
  ackAction: vi.fn<Notifications['ackAction']>(),
}
const requestUserAttentionMock = vi.fn()
const shellOpen = vi.fn()

function deferredResult<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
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
  beforeEach(() => {
    vi.resetAllMocks()
    resetDesktopNotificationsForTests()
    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    notifications.permissionState.mockResolvedValue('granted')
    notifications.send.mockResolvedValue(true)
    notifications.onAction.mockResolvedValue(vi.fn())
    notifications.ackAction.mockResolvedValue(true)
    vi.stubGlobal('desktopHost', {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: { ...browserHost.capabilities, notifications: true, shell: true },
      shell: { ...browserHost.shell, open: shellOpen },
      notifications,
      window: {
        ...browserHost.window,
        requestAttention: requestUserAttentionMock,
        focus: vi.fn().mockResolvedValue(undefined),
      },
    } satisfies DesktopHost)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetDesktopNotificationsForTests()
  })

  it.each([
    ['MacIntel', 'darwin'],
    ['Win32', 'win32'],
    ['Linux x86_64', 'linux'],
  ])('uses one host for permission and foreground notifications on %s', async (platform, expected) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    expect(getDesktopNotificationPlatform()).toBe(expected)
    notifications.permissionState.mockResolvedValueOnce('default')
    notifications.requestPermission.mockResolvedValueOnce('granted')
    await expect(getDesktopNotificationPermission()).resolves.toBe('default')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted')

    const target = { type: 'session' as const, sessionId: 'session-1', title: 'Build fix' }
    await expect(notifyDesktop({
      dedupeKey: 'permission:targeted',
      title: 'Permission required',
      body: 'Approve command execution',
      target,
    })).resolves.toBe(true)
    expect(notifications.permissionState).toHaveBeenCalledTimes(2)
    expect(notifications.requestPermission).toHaveBeenCalledOnce()
    expect(notifications.send).toHaveBeenCalledExactlyOnceWith({
      title: 'Permission required',
      body: 'Approve command execution',
      id: expect.any(Number),
      extra: { agentMatesTarget: JSON.stringify(target) },
      target,
    })
  })

  it.each(['default', 'denied', 'unsupported'] as const)('does not prompt or send a blocking alert with %s permission', async state => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    notifications.permissionState.mockResolvedValue(state)
    await expect(notifyDesktop({ title: 'Permission required' })).resolves.toBe(false)
    expect(notifications.permissionState).toHaveBeenCalledOnce()
    expect(notifications.send).not.toHaveBeenCalled()
    expect(notifications.requestPermission).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[desktopNotifications] native notification permission was not granted')
  })

  it('does not switch to browser notifications after a desktop permission error', async () => {
    const web = Object.assign(vi.fn(), { permission: 'granted', requestPermission: vi.fn() })
    vi.stubGlobal('Notification', web)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    notifications.permissionState.mockRejectedValue(new Error('bridge unavailable'))
    notifications.requestPermission.mockRejectedValue(new Error('prompt result unknown'))

    await expect(getDesktopNotificationPermission()).resolves.toBe('unsupported')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('unsupported')
    await expect(notifyDesktop({ title: 'Permission required' })).resolves.toBe(false)
    expect(notifications.requestPermission).toHaveBeenCalledOnce()
    expect(notifications.send).not.toHaveBeenCalled()
    expect(web.requestPermission).not.toHaveBeenCalled()
    expect(web).not.toHaveBeenCalled()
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
    { platform: 'MacIntel', change: 'same-host reconnect', revoke: reconnectSameHost },
    { platform: 'Linux x86_64', change: 'same-host reconnect', revoke: reconnectSameHost },
  ])('discards a late $platform permission grant after $change', async ({ platform, revoke }) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const permission = deferredResult<NotificationPermissionState>()
    const check = notifications.permissionState
    check.mockReturnValueOnce(permission.promise).mockResolvedValue('granted')
    const options = {
      title: 'Scheduled result', dedupeKey: 'scheduled-task:run-1', target: { type: 'scheduled' as const },
    }
    const pending = notifyDesktop(options)
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
    revoke()
    permission.resolve('granted')
    await expect(pending).resolves.toBe(false)
    expect(notifications.send).not.toHaveBeenCalled()

    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    await expect(notifyDesktop(options)).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(notifications.send).toHaveBeenCalledOnce()
    expect(notifications.requestPermission).not.toHaveBeenCalled()
  })

  it.each([
    { change: 'off/on', revoke: toggleOffAndOn },
    {
      change: 'same-host reconnect',
      revoke: () => {
        reconnectSameHost()
        expect(useSettingsStore.getState().desktopNotificationsEnabled).toBe(false)
        // Load the new connection's saved preference before requesting permission again.
        useSettingsStore.setState({ desktopNotificationsEnabled: true })
      },
    },
  ])('immediately frees the key and cooldown after $change while the old permission query stalls', async ({ revoke }) => {
    const permission = deferredResult<NotificationPermissionState>()
    const freshPermission = deferredResult<NotificationPermissionState>()
    const check = notifications.permissionState
    check.mockReturnValueOnce(permission.promise).mockReturnValueOnce(freshPermission.promise).mockResolvedValue('granted')
    const options = { title: 'Approval', dedupeKey: 'permission:1', cooldownScope: 'permission-prompt' }
    const settled = vi.fn()
    const pending = notifyDesktop(options).then(settled)
    try {
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
      await expect(notifyDesktop(options)).resolves.toBe(false)
      revoke()
      const fresh = notifyDesktop({ ...options, title: 'Fresh approval' })
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(false))
      const duplicate = notifyDesktop(options)
      freshPermission.resolve('granted')
      await expect(fresh).resolves.toBe(true)
      await expect(duplicate).resolves.toBe(false)
    } finally {
      permission.resolve('granted')
      freshPermission.resolve('granted')
      await pending
    }
    expect(notifications.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'Fresh approval' }),
    )
  })

  it.each(['MacIntel', 'Win32', 'Linux x86_64'])('keeps an already submitted %s send and its dedupe result', async platform => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const sender = notifications.send
    const delivery = deferredResult<boolean>()
    sender.mockReturnValueOnce(delivery.promise)
    const options = { title: 'Completed', dedupeKey: 'scheduled-task:run-2' }
    const pending = notifyDesktop(options)
    await vi.waitFor(() => expect(sender).toHaveBeenCalledOnce())
    toggleOffAndOn()
    reconnectSameHost()
    useSettingsStore.setState({ desktopNotificationsEnabled: true })
    await expect(notifyDesktop(options)).resolves.toBe(false)
    delivery.resolve(true)
    await expect(pending).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(sender).toHaveBeenCalledOnce()
  })

  it.each(['Win32', 'MacIntel', 'Linux x86_64'])('uses Web Notifications in a browser on %s without credentials', async platform => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const show = Object.assign(vi.fn(), {
      permission: 'default',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    })
    vi.stubGlobal('Notification', show)
    vi.stubGlobal('desktopHost', undefined)
    await expect(getDesktopNotificationPermission()).resolves.toBe('default')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted')
    expect(show.requestPermission).toHaveBeenCalledOnce()
    show.permission = 'granted'
    await expect(notifyDesktop({ title: 'Local test' })).resolves.toBe(true)
    expect(show).toHaveBeenCalledExactlyOnceWith('Local test', expect.any(Object))
    expect(notifications.send).not.toHaveBeenCalled()
    await expect(openDesktopNotificationSettings()).resolves.toBe(false)
  })

  it('degrades safely in H5 without Web Notifications', async () => {
    vi.stubGlobal('desktopHost', undefined)
    vi.stubGlobal('Notification', undefined)
    const open = vi.spyOn(window, 'open')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(getDesktopNotificationPermission()).resolves.toBe('unsupported')
    await expect(requestDesktopNotificationPermission()).resolves.toBe('unsupported')
    await expect(notifyDesktop({ title: 'Local test' })).resolves.toBe(false)
    await expect(openDesktopNotificationSettings()).resolves.toBe(false)
    expect(open).not.toHaveBeenCalled()
    const cleanup = await installDesktopNotificationClickListener(vi.fn())
    cleanup()
  })

  it('keeps the browser permission if a Web Notification prompt fails without replaying it', async () => {
    const requestPermission = vi.fn().mockRejectedValue(new Error('prompt unavailable'))
    vi.stubGlobal('desktopHost', undefined)
    vi.stubGlobal('Notification', { permission: 'denied', requestPermission })
    await expect(requestDesktopNotificationPermission()).resolves.toBe('denied')
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(notifications.requestPermission).not.toHaveBeenCalled()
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

  it('releases the key and cooldown when the host explicitly declines a send', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    notifications.send.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const options = { title: 'Approval', dedupeKey: 'request:1', cooldownScope: 'permission' }
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(notifications.send).toHaveBeenCalledOnce()
    await expect(notifyDesktop(options)).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(notifications.send).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('keeps a desktop denial even when the browser grants notifications', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    notifications.permissionState.mockResolvedValue('denied')
    await expect(getDesktopNotificationPermission()).resolves.toBe('denied')
  })

  it('keeps void send acknowledgements compatible with an existing preload', async () => {
    notifications.send.mockResolvedValueOnce(undefined)
    const options = { title: 'Complete', dedupeKey: 'turn:1' }
    await expect(notifyDesktop(options)).resolves.toBe(true)
    await expect(notifyDesktop(options)).resolves.toBe(false)
    expect(notifications.send).toHaveBeenCalledExactlyOnceWith({ title: 'Complete', body: undefined })
  })

  it('lets the host choose settings independently of the reported renderer platform', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
    notifications.openSettings.mockResolvedValue(true)
    await expect(openDesktopNotificationSettings()).resolves.toBe(true)
    expect(notifications.openSettings).toHaveBeenCalledExactlyOnceWith()
  })

  it.each(['declined', 'rejected'])('does not replay a %s settings action through the shell or a popup', async outcome => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    const open = vi.spyOn(window, 'open')
    if (outcome === 'declined') notifications.openSettings.mockResolvedValue(false)
    else notifications.openSettings.mockRejectedValue(new Error('result unavailable'))
    await expect(openDesktopNotificationSettings()).resolves.toBe(false)
    expect(notifications.openSettings).toHaveBeenCalledExactlyOnceWith()
    expect(shellOpen).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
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
    const onTarget = vi.fn()
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    const click = notifications.onAction.mock.calls[0]![0]
    const target = { type: 'session' as const, sessionId: 'session-1' }
    for (let index = 0; index <= 1024; index += 1) {
      await notifyDesktop({ title: 'Complete', target })
    }
    const first = notifications.send.mock.calls[0]![0]
    const latest = notifications.send.mock.calls[1024]![0]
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

  it.each(['declined', 'rejected'])('drops the target ID of a %s send and never resends through the browser', async outcome => {
    const web = Object.assign(vi.fn(), { permission: 'granted' })
    vi.stubGlobal('Notification', web)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    if (outcome === 'declined') notifications.send.mockResolvedValueOnce(false)
    else notifications.send.mockRejectedValueOnce(new Error('send failed'))
    const onTarget = vi.fn()
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    await expect(notifyDesktop({ title: 'Complete', target: { type: 'scheduled' } })).resolves.toBe(false)
    expect(notifications.send).toHaveBeenCalledOnce()
    expect(web).not.toHaveBeenCalled()
    const click = notifications.onAction.mock.calls[0]![0]
    click({ id: notifications.send.mock.calls[0]![0].id })
    expect(onTarget).not.toHaveBeenCalled()
    cleanup()
  })

  it('still opens the target once if focusing throws and the diagnostic acknowledgement fails', async () => {
    vi.mocked(window.desktopHost!.window.focus).mockImplementationOnce(() => { throw new Error('focus failed') })
    notifications.ackAction.mockRejectedValueOnce(new Error('diagnostics unavailable'))
    const onTarget = vi.fn()
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    const target = { type: 'scheduled' }
    const click = notifications.onAction.mock.calls[0]![0]
    click({ target })
    expect(onTarget).toHaveBeenCalledExactlyOnceWith(target)
    expect(notifications.ackAction).toHaveBeenCalledOnce()
    cleanup()
  })

  it('routes valid clicks once through the preload action channel and cleans up once', async () => {
    const unlisten = vi.fn()
    const subscribe = vi.fn().mockResolvedValue(unlisten)
    const invoke = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('desktopHost', createElectronHost({ invoke, subscribe }))
    const onTarget = vi.fn()
    const cleanup = await installDesktopNotificationClickListener(onTarget)
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(ELECTRON_EVENT_CHANNELS.notificationAction, expect.any(Function))
    const click = subscribe.mock.calls[0]![1]
    const session = { type: 'session', sessionId: 'session-1', title: 'Build fix' }
    const scheduled = { type: 'scheduled' }
    const direct = { target: session, action: 'click' }
    const embedded = { extra: { agentMatesTarget: JSON.stringify(scheduled) } }
    const nested = { payload: { target: JSON.stringify(session) } }
    click({ target: { type: 'session', sessionId: '' } })
    click({ target: 'malformed' })
    click(direct)
    click(embedded)
    click(nested)
    expect(onTarget.mock.calls).toEqual([[session], [scheduled], [session]])
    expect(invoke.mock.calls).toEqual([
      [ELECTRON_IPC_CHANNELS.windowFocus, undefined],
      [ELECTRON_IPC_CHANNELS.notificationActionAck, { target: session, payload: direct }],
      [ELECTRON_IPC_CHANNELS.windowFocus, undefined],
      [ELECTRON_IPC_CHANNELS.notificationActionAck, { target: scheduled, payload: embedded }],
      [ELECTRON_IPC_CHANNELS.windowFocus, undefined],
      [ELECTRON_IPC_CHANNELS.notificationActionAck, { target: session, payload: nested }],
    ])
    cleanup()
    cleanup()
    expect(unlisten).toHaveBeenCalledOnce()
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
    await vi.waitFor(() => expect(requestUserAttentionMock).toHaveBeenCalledTimes(1))
    expect(requestUserAttentionMock).toHaveBeenCalledWith()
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
