import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { ToastContainer } from '@/components/layout/Toast'
import { t } from '@/i18n'
import type { DesktopNotificationOptions } from '@/lib/desktopHost'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { installDesktopNotificationNavigation } from '@/lib/desktopNotificationNavigation'
import * as notifications from '@/lib/desktopNotifications'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import type { SessionListItem } from '@/types/session'
import {
  decisionIdentity, permissionDecision, type AttentionSnapshot, type SessionAttention,
} from '../../../../src/shared/sessionAttentionSnapshot'
import { changeReminder, quietInboxNotification, readReminderFile, REMINDER_STORAGE_KEY } from './inboxReminders'
import { groupTaskInbox } from './taskInboxModel'
import { useTaskInbox } from './useTaskInbox'

const row: SessionListItem = {
  id: 'chat', title: 'Book', projectPath: '/book', workDir: '/book', workDirExists: true,
  createdAt: '2026-09-25T10:00:00Z', modifiedAt: '2026-09-25T10:00:00Z', messageCount: 10,
}
const sessions = [row]
const running = new Set<string>()
const request = { requestId: 'id', requestInstanceId: '1', toolName: 'Write', input: {} }
const decision = permissionDecision(request)
const waiting: SessionAttention = { id: row.id, activityState: 'waiting', decisions: [decision], complete: true }
const snapshot = (rows: SessionAttention[] = [waiting], hostId = 'host'): AttentionSnapshot =>
  ({ version: 1, scope: 'attention', complete: true, sessions: rows, hostId })

async function flush(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function snooze(ms: number) {
  changeReminder('host', row.id, { until: Date.now() + ms, signals: [decisionIdentity(decision)] })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(notifications, 'notifyDesktop').mockResolvedValue(true)
  vi.spyOn(sessionsApi, 'getAttention').mockResolvedValue(snapshot())
  useSessionStore.setState({ sessions })
  useChatStore.setState({ sessions: {} })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  notifications.resetDesktopNotificationsForTests()
  useUIStore.setState({ toasts: [] })
  localStorage.removeItem(REMINDER_STORAGE_KEY)
  useSessionStore.setState({ sessions: [] })
  useChatStore.setState({ sessions: {} })
  vi.useRealTimers()
  endConnection()
})

describe('task inbox refresh and reminders', () => {
  it('keeps inactive views quiet, polls without overlap, and discards an old host after A to B to A', async () => {
    let release!: (data: AttentionSnapshot) => void
    vi.mocked(sessionsApi.getAttention).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const hook = renderHook(visible => useTaskInbox(visible, sessions, running), { initialProps: false })
    await flush(8_000)
    expect(sessionsApi.getAttention).not.toHaveBeenCalled()
    hook.rerender(true)
    await flush(20_000)
    expect(sessionsApi.getAttention).toHaveBeenCalledOnce()
    vi.mocked(sessionsApi.getAttention).mockResolvedValueOnce(snapshot([], 'b'))
    act(() => endConnection())
    await flush()
    expect(vi.mocked(sessionsApi.getAttention).mock.calls[0]?.[0].aborted).toBe(true)
    expect(hook.result.current.attention.ids.size).toBe(0)
    act(() => endConnection())
    await flush()
    expect(hook.result.current.attention.ids.has(row.id)).toBe(true)
    release(snapshot([]))
    await flush()
    expect(hook.result.current.attention.rows).toEqual(sessions)
    hook.unmount()
    await flush(10_000)
    expect(sessionsApi.getAttention).toHaveBeenCalledTimes(3)
  })

  it('discards old metadata after host change, excludes mismatches, and does not insert cold rows into the recent list', async () => {
    const cold = { ...row, id: 'cold' }
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([
      { ...waiting, id: 'cold' }, { ...waiting, id: 'missing' }, { ...waiting, id: 'archived' },
    ]))
    let finish!: (value: SessionListItem) => void
    const summaries = vi.spyOn(sessionsApi, 'getSummary').mockImplementation(async id => {
      if (id === 'cold') return new Promise(resolve => { finish = resolve })
      if (id === 'archived') return { ...row, id, archived: true }
      return { ...row, id: 'mismatch' }
    })
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    vi.mocked(sessionsApi.getAttention).mockResolvedValueOnce(snapshot([], 'new'))
    act(() => endConnection())
    await flush()
    finish(cold)
    await flush()
    expect(result.current.attention.rows).toEqual([])
    summaries.mockResolvedValueOnce(cold)
    await flush(5_000)
    expect(result.current.attention.rows).toEqual([cold])
    expect(result.current.complete).toBe(false)
    expect(useSessionStore.getState().sessions).toEqual(sessions)
    expect(result.current.items.has('archived')).toBe(false)
    act(() => result.current.forget(['cold']))
    expect(result.current.attention.rows).toEqual([])
  })

  it('keeps an off-page approval on summary timeout, recovers, and drops confirmed removals', async () => {
    const cold = { ...row, id: 'cold' }
    const archived = { ...row, id: 'archived' }
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([
      { ...waiting, id: cold.id }, { ...waiting, id: archived.id },
    ]))
    const summaries = vi.spyOn(sessionsApi, 'getSummary').mockImplementation(async id => ({ ...row, id }))
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    expect(result.current.attention.rows).toEqual([cold, archived])
    summaries.mockRejectedValueOnce(new Error('timeout'))
    await flush(5_000)
    expect(result.current.attention.ids).toEqual(new Set([cold.id, archived.id]))
    expect(result.current.stale).toBe(true)
    expect(result.current.complete).toBe(false)

    await flush(5_000)
    expect(result.current.stale).toBe(false)
    expect(result.current.complete).toBe(true)
    summaries.mockRejectedValueOnce(new ApiError(404, null)).mockResolvedValueOnce({ ...archived, archived: true })
      .mockRejectedValue(new Error('timeout'))
    await flush(10_000)
    expect(result.current.attention.rows).toEqual([])
    expect(result.current.items.size).toBe(sessions.length)
    expect(useSessionStore.getState().sessions).toEqual(sessions)
  })

  it('keeps a running off-page task through completion and bounds cold lookups to recent results', async () => {
    const cold = { ...row, id: 'cold' }
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([
      { id: cold.id, activityState: 'running', decisions: [], complete: true },
    ]))
    const summaries = vi.spyOn(sessionsApi, 'getSummary').mockImplementation(async id => ({ ...row, id }))
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    expect(result.current.items.get(cold.id)?.execution).toBe('running')
    const completed = (id: string, completedAt: number): SessionAttention =>
      ({ id, activityState: 'completed', completedAt, decisions: [], complete: true })
    const now = Date.now()
    const recent = Array.from({ length: 100 }, (_, i) => completed('recent-' + i, now + i))
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([completed(cold.id, now - 1), ...recent]))
    summaries.mockClear()
    await flush(5_000)
    const groups = groupTaskInbox([...result.current.items.values()], Date.now())
    const done = groups.find(group => group.id === 'completed')?.sessions ?? []
    expect(done).toContainEqual(cold)
    expect(done).toContainEqual({ ...row, id: 'recent-99' })
    expect(summaries.mock.calls.length).toBeLessThanOrEqual(4)
    summaries.mockClear()
    await flush(5_000)
    expect(summaries).not.toHaveBeenCalled()
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    await flush(5_000)
    expect(result.current.items.size).toBe(sessions.length)
  })

  it('never borrows an off-page summary from another host on the same connection', async () => {
    const cold = { ...row, id: 'cold' }
    const remote = { ...waiting, id: cold.id }
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([remote]))
    const summaries = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue(cold)
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    expect(result.current.attention.rows).toEqual([cold])
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([remote], 'another'))
    summaries.mockRejectedValue(new Error('timeout'))
    await flush(5_000)
    expect(result.current.attention.rows).toEqual([])
    expect(result.current.stale).toBe(true)
  })

  it('retires local decisions as soon as a synchronized socket clears and does not count stale results', async () => {
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    expect(result.current.attention.rows).toEqual(sessions)
    vi.mocked(sessionsApi.getAttention).mockRejectedValueOnce(new Error('network'))
    await flush(5_000)
    expect(result.current.stale).toBe(true)
    expect(result.current.complete).toBe(false)
    expect(result.current.attention.rows).toEqual(sessions)
    const connected = { ...createDefaultSessionState(), connectionState: 'connected' as const, connectionSnapshotReady: true }
    act(() => useChatStore.setState({ sessions: { [row.id]: connected } }))
    expect(result.current.attention.rows).toEqual([])
    act(() => useChatStore.setState({ sessions: { [row.id]: { ...connected, pendingPermission: request } } }))
    expect(result.current.attention.rows).toEqual(sessions)
    act(() => result.current.refresh())
    await flush()
    expect(result.current.stale).toBe(false)
    expect(result.current.complete).toBe(true)
  })

  it.each(['host', 'another'])('routes only current reminder clicks after reconnecting to %s with the same session ID', async host => {
    vi.mocked(notifications.notifyDesktop).mockRestore()
    const previous = window.desktopHost
    const enabled = useSettingsStore.getState().desktopNotificationsEnabled
    const focus = vi.fn().mockResolvedValue(undefined)
    const ackAction = vi.fn().mockResolvedValue(true)
    const sent: DesktopNotificationOptions[] = []
    let click!: (payload: unknown) => void
    window.desktopHost = {
      ...browserHost,
      window: { ...browserHost.window, focus },
      notifications: {
        ...browserHost.notifications,
        permissionState: async () => 'granted',
        async send(options) { sent.push(options) },
        async onAction(handler) {
          click = handler
          return () => {}
        },
        ackAction,
      },
    }
    const uninstall = await installDesktopNotificationNavigation()
    try {
      useSettingsStore.setState({ desktopNotificationsEnabled: true })
      snooze(1_000)
      const { result } = renderHook(() => useTaskInbox(true, sessions, running))
      await flush()
      await flush(1_000)
      expect(sent).toHaveLength(1)
      const old = sent[0]!
      vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([waiting], host))
      act(() => endConnection())
      await flush()
      useSettingsStore.setState({ desktopNotificationsEnabled: true })
      act(() => expect(result.current.remind?.(result.current.items.get(row.id)!, Date.now() + 2_000)).toBe(true))
      await flush(2_000)
      expect(sent).toHaveLength(2)
      const open = vi.spyOn(useTabStore.getState(), 'openTab').mockImplementation(() => {})
      const connect = vi.spyOn(useChatStore.getState(), 'connectToSession').mockImplementation(() => {})
      click({ id: old.id })
      click({ extra: old.extra })
      click({ target: JSON.stringify(old.target) })
      expect(open).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
      expect(focus).not.toHaveBeenCalled()
      expect(ackAction).not.toHaveBeenCalled()
      expect(old.extra).toMatchObject({ agentMatesScheduled: true })
      click(sent[1])
      expect(open).toHaveBeenCalledExactlyOnceWith(row.id, row.title, 'session')
      expect(connect).toHaveBeenCalledExactlyOnceWith(row.id)
      expect(focus).toHaveBeenCalledOnce()
      expect(ackAction).toHaveBeenCalledOnce()
    } finally {
      uninstall()
      window.desktopHost = previous
      useSettingsStore.setState({ desktopNotificationsEnabled: enabled })
    }
  })

  it('shows an idle reminder once in the app when native notifications are off and the inbox is closed', async () => {
    vi.mocked(notifications.notifyDesktop).mockRestore()
    const send = vi.fn(() => true)
    notifications.setNativeNotificationSenderForTests(send)
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    render(<ToastContainer />)
    const hook = renderHook(visible => useTaskInbox(visible, sessions, running), { initialProps: true })
    await flush()
    const item = hook.result.current.items.get(row.id)!
    expect(item.execution).toBe('idle')
    act(() => expect(hook.result.current.remind?.(item, Date.now() + 1_000)).toBe(true))
    hook.rerender(false)
    renderHook(() => useTaskInbox(false, sessions, running))
    await flush(999)
    expect(screen.queryByRole('status')).toBeNull()
    await flush(1)
    expect(readReminderFile()?.reminders).toEqual([])
    expect(screen.getByRole('status').textContent).toContain(t('inbox.reminder'))
    expect(screen.getByRole('status').textContent).toContain(row.title)
    await flush(10_000)
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['host', 'local'])('keeps the same failure snoozed but wakes for a new %s failure', async source => {
    const failed: SessionAttention = { id: row.id, activityState: 'failed', startedAt: 50, decisions: [], complete: true }
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([failed]))
    useChatStore.setState({ sessions: { [row.id]: createDefaultSessionState() } })
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    const fail = () => useChatStore.getState().handleServerMessage(row.id, { type: 'error', code: 'CLI_ERROR', message: 'failed' })
    act(fail)
    const item = result.current.items.get(row.id)!
    expect(item.execution).toBe('failed')
    act(() => expect(result.current.remind?.(item, Date.now() + 60_000)).toBe(true))
    if (source === 'host') act(() => useChatStore.getState().disconnectSession(row.id))
    await flush(5_000)
    expect(result.current.items.get(row.id)?.reminder).toBeDefined()
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    if (source === 'local') {
      act(fail)
    } else {
      vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([{ ...failed, startedAt: 100 }]))
      await flush(5_000)
    }
    expect(readReminderFile()?.reminders).toEqual([])
    await flush(5_000)
    expect(notifications.notifyDesktop).toHaveBeenCalledOnce()
  })

  it('restores a snooze when the list is closed, ignores completion and fires exactly once at expiry', async () => {
    snooze(6_000)
    const { result } = renderHook(() => useTaskInbox(false, sessions, running))
    await flush()
    expect(result.current.items.get(row.id)?.reminder).toBeDefined()
    expect(quietInboxNotification(row.id, decision)).toBe(true)
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([{ ...waiting, activityState: 'completed', decisions: [] }]))
    await flush(5_999)
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    await flush(1)
    expect(notifications.notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({
      body: row.title, target: { type: 'session', sessionId: row.id },
    }))
    expect(readReminderFile()?.reminders).toEqual([])
    await flush(30_000)
    expect(notifications.notifyDesktop).toHaveBeenCalledOnce()
    expect(sessionsApi.getAttention).toHaveBeenCalledTimes(2)
  })

  it.each<SessionAttention>([
    { ...waiting, activityState: 'failed', startedAt: 50, decisions: [] },
    { ...waiting, decisions: [{ ...decision, requestInstanceId: '2' }] },
    { ...waiting, decisions: [{ kind: 'team_plan', incarnationId: 'team', planId: 'p', revision: 1 }] },
  ])('wakes a cold task for a new failure or decision ($activityState, $decisions)', async newer => {
    snooze(60_000)
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    expect(result.current.items.get(row.id)?.reminder).toBeDefined()
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([newer]))
    await flush(5_000)
    expect(result.current.items.get(row.id)?.reminder).toBeUndefined()
    expect(readReminderFile()?.reminders).toEqual([])
    await flush(10_000)
    expect(notifications.notifyDesktop).toHaveBeenCalledOnce()
  })

  it('honors cancellation in another window, and never retires an unreachable host’s reminder', async () => {
    snooze(10_000)
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    changeReminder('host', row.id, null)
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: REMINDER_STORAGE_KEY })) })
    expect(result.current.items.get(row.id)?.reminder).toBeUndefined()
    snooze(5_000)
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([], 'another'))
    act(() => {
      endConnection()
      window.dispatchEvent(new StorageEvent('storage', { key: REMINDER_STORAGE_KEY }))
    })
    await flush(10_000)
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    expect(readReminderFile()?.reminders).toHaveLength(1)
  })

  it('probes once for a foreign reminder while hidden and resumes only on a relevant connection', async () => {
    snooze(60_000)
    const cold = { ...waiting, id: 'unrelated' }
    const summaries = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue({ ...row, id: cold.id })
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([cold], 'another'))
    const hook = renderHook(visible => useTaskInbox(visible, sessions, running), { initialProps: false })
    await flush()
    await flush(20_000)
    expect(sessionsApi.getAttention).toHaveBeenCalledOnce()
    expect(summaries).not.toHaveBeenCalled()
    expect(hook.result.current.items.size).toBe(0)
    hook.rerender(true)
    await flush()
    expect(summaries).toHaveBeenCalledOnce()
    expect(hook.result.current.attention.ids.has(cold.id)).toBe(true)
    hook.rerender(false)
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([waiting, cold]))
    act(() => endConnection())
    await flush(5_000)
    expect(sessionsApi.getAttention).toHaveBeenCalledTimes(4)
    expect(summaries).toHaveBeenCalledOnce()
    expect(hook.result.current.items.get(row.id)?.reminder).toBeDefined()
  })

  it('reports failed writes and leaves a task in its current group', async () => {
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    const item = result.current.items.get(row.id)!
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    act(() => expect(result.current.remind?.(item, Date.now() + 60_000)).toBe(false))
    expect(result.current.attention.ids.has(row.id)).toBe(true)
    expect(readReminderFile()?.reminders).toEqual([])
  })

  it.each(['deleted', 'recovered'])('defers a due off-page reminder after a cached summary times out (%s)', async outcome => {
    snooze(6_000)
    const saved = readReminderFile()
    const empty: SessionListItem[] = []
    useSessionStore.setState({ sessions: empty })
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValueOnce(row)
      .mockRejectedValueOnce(new Error('timeout'))
    if (outcome === 'deleted') summary.mockRejectedValue(new ApiError(404, null))
    else summary.mockResolvedValue({ ...row, title: 'Recovered book' })
    const { result } = renderHook(() => useTaskInbox(false, empty, running))
    await flush()
    expect(result.current.items.get(row.id)?.reminder).toBeDefined()
    await flush(5_000)
    expect(result.current.stale).toBe(true)
    expect(result.current.items.get(row.id)?.session).toEqual(row)
    await flush(1_000)
    expect(readReminderFile()).toEqual(saved)
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([])

    await flush(4_000)
    expect(summary).toHaveBeenCalledTimes(3)
    expect(readReminderFile()?.reminders).toEqual([])
    await flush(10_000)
    if (outcome === 'deleted') {
      expect(notifications.notifyDesktop).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toEqual([])
    } else {
      expect(notifications.notifyDesktop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        body: 'Recovered book', target: { type: 'session', sessionId: row.id },
      }))
      expect(useUIStore.getState().toasts).toMatchObject([{ type: 'info', message: expect.stringContaining('Recovered book') }])
    }
  })

  it('claims only verified off-page reminders and current page reminders during a partial timeout', async () => {
    snooze(6_000)
    const until = Date.now() + 6_000
    changeReminder('host', 'unreachable', { until, signals: [] })
    changeReminder('host', 'reachable', { until, signals: [] })
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockImplementation(async id => ({ ...row, id }))
    const { result } = renderHook(() => useTaskInbox(true, sessions, running))
    await flush()
    summary.mockRejectedValueOnce(new Error('timeout'))
    await flush(5_000)
    expect(result.current.stale).toBe(true)
    await flush(1_000)
    expect(readReminderFile()?.reminders).toMatchObject([{ sessionId: 'unreachable', until }])
    expect(vi.mocked(notifications.notifyDesktop).mock.calls.map(([options]) => options.target)).toEqual([
      { type: 'session', sessionId: row.id }, { type: 'session', sessionId: 'reachable' },
    ])
  })

  it('waits for an in-flight off-page summary before claiming an expired reminder', async () => {
    snooze(6_000)
    const empty: SessionListItem[] = []
    useSessionStore.setState({ sessions: empty })
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    let reject!: (error: ApiError) => void
    const pending = new Promise<SessionListItem>((_, fail) => { reject = fail })
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValueOnce(row).mockReturnValue(pending)
    renderHook(() => useTaskInbox(false, empty, running))
    await flush()
    await flush(5_000)
    expect(summary).toHaveBeenCalledTimes(2)
    await flush(1_000)
    expect(readReminderFile()?.reminders).toHaveLength(1)
    reject(new ApiError(404, null))
    await flush()
    expect(readReminderFile()?.reminders).toEqual([])
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('rechecks a cached off-page row when another window delivers an expired reminder', async () => {
    const empty: SessionListItem[] = []
    useSessionStore.setState({ sessions: empty })
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValueOnce(row)
      .mockRejectedValueOnce(new Error('timeout')).mockRejectedValue(new ApiError(404, null))
    const { result } = renderHook(() => useTaskInbox(true, empty, running))
    await flush()
    expect(result.current.items.get(row.id)?.session).toEqual(row)
    snooze(100)
    await flush(100)
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: REMINDER_STORAGE_KEY })) })
    await flush()
    expect(summary).toHaveBeenCalledTimes(2)
    expect(readReminderFile()?.reminders).toHaveLength(1)
    await flush(5_000)
    expect(readReminderFile()?.reminders).toEqual([])
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('retains a reminder on transient errors and retires it without a notification on confirmed deletion', async () => {
    snooze(100)
    useSessionStore.setState({ sessions: [] })
    const empty: SessionListItem[] = []
    vi.mocked(sessionsApi.getAttention).mockResolvedValue(snapshot([]))
    const summary = vi.spyOn(sessionsApi, 'getSummary').mockRejectedValueOnce(new Error('network'))
    renderHook(() => useTaskInbox(false, empty, running))
    await flush(2_000)
    expect(readReminderFile()?.reminders).toHaveLength(1)
    summary.mockRejectedValueOnce(new ApiError(404, null))
    await flush(3_000)
    expect(readReminderFile()?.reminders).toEqual([])
    expect(notifications.notifyDesktop).not.toHaveBeenCalled()
  })
})
