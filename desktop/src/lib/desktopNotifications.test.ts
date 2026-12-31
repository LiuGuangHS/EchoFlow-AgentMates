import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ELECTRON_EVENT_CHANNELS, ELECTRON_IPC_CHANNELS } from '../../electron/ipc/channels'
import { sendDesktopNotification } from '../../electron/services/notifications'
import { getBaseUrl, setAuthToken, setBaseUrl } from '../api/client'
import { connectionSignal } from '../api/connectionLifetime'
import { tasksApi } from '../api/tasks'
import { useScheduledTaskDesktopNotifications } from '../hooks/useScheduledTaskDesktopNotifications'
import * as desktopRuntime from './desktopRuntime'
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
    { change: 'same-host reconnect', revoke: reconnectSameHost },
  ])('immediately frees the key and cooldown after $change while the old permission query stalls', async ({ change, revoke }) => {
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
    notifications.send.mockImplementation(async options => deliver(options))
    return { show, failures }
  }

  it.each(['Linux x86_64', 'MacIntel', 'Win32'])('keeps two approvals at two notifications after a renderer reload on %s', async (platform) => {
    vi.useFakeTimers()
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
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
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const send = notifications.send
    send.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const options = { title: 'Done', dedupeKey: 'scheduled-task:retry', target: { type: 'scheduled' as const } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(notifyDesktop(options)).resolves.toBe(false)
      await expect(notifyDesktop(options)).resolves.toBe(true)
      await expect(notifyDesktop(options)).resolves.toBe(false)
      expect(send).toHaveBeenCalledTimes(2)
      const payload = send.mock.calls[1]![0]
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
    let click!: (event: unknown) => void
    notifications.onAction.mockImplementation(async handler => {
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
      const sends = notifications.send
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

  it('ignores malformed approval targets instead of treating them as completion links', async () => {
    const onTarget = vi.fn()
    let click!: (payload: unknown) => void
    notifications.onAction.mockImplementation(async handler => {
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
