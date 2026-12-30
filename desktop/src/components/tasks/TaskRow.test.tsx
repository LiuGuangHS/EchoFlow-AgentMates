import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'

import { TaskRow } from './TaskRow'
import { TaskList } from './TaskList'
import { SessionScheduleMark } from './SessionScheduleMark'
import { ScheduledTasks } from '@/pages/ScheduledTasks'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { tasksApi } from '@/api/tasks'
import { ToastContainer } from '@/components/layout/Toast'
import { t } from '@/i18n'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTaskStore } from '../../stores/taskStore'
import type { CronTask } from '../../types/task'

const task: CronTask = {
  id: 'task-1',
  name: 'daily-code-review',
  description: 'Review yesterday’s commits',
  cron: '*/20 * * * *',
  recurring: true,
  prompt: 'Look at the commits',
  enabled: true,
  createdAt: Date.parse('2026-07-26T09:00:00.000Z'),
  lastFiredAt: '2026-07-26T09:20:00.000Z',
}

function renderRow(props: Partial<Parameters<typeof TaskRow>[0]> = {}) {
  useSettingsStore.setState({ locale: 'en' })
  return render(
    <TaskRow task={task} showLogs={false} onToggleLogs={vi.fn()} {...props} />,
  )
}

const button = (name: string) => screen.getByRole('button', { name })
const confirmation = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name })
const item = (name: string) => screen.getByRole('menuitem', { name })

function mockPopoverRects(trigger: HTMLElement, triggerRect: DOMRect, panelRect: DOMRect) {
  // A second spy on the trigger would reuse the inherited spy and resize the panel too.
  const measure = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === trigger) return triggerRect
    if (this.getAttribute('role') === 'dialog') return panelRect
    return measure.call(this)
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function confirmToggle(action: 'Enable' | 'Disable') {
  fireEvent.click(button('More actions'))
  fireEvent.click(item(action))
  return button(action)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  useUIStore.setState(useUIStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
})

describe('TaskRow', () => {
  it.each([
    ['en', /Waiting for the scheduler/, /Session busy/, /Run deferred/, /Originally scheduled for/],
    ['zh', /等待调度/, /会话忙碌/, /顺延/, /原定/],
    ['zh-TW', /等待排程/, /對話忙碌/, /順延/, /原訂/],
    ['jp', /スケジューラの実行待ち/, /セッションが使用中/, /延期/, /当初の予定時刻/],
    ['kr', /스케줄 대기 중/, /세션 사용 중/, /연기/, /원래 예정 시각/],
  ] as const)('schedule deferral: %s updates the row and session clock on a same-revision refresh', async (
    locale, waiting, busy, deferred, original,
  ) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T01:50:00Z'))
    useSettingsStore.setState({ locale })
    const due = {
      ...task, revision: 4, lastFiredAt: '2026-10-23T01:00:00Z',
      execution: { kind: 'session' as const, targetSessionId: 'chat' },
      schedule: { kind: 'cron' as const, expression: task.cron, timeZone: 'Asia/Shanghai' },
      nextRunAt: Date.parse('2026-10-23T01:20:00Z'),
    }
    const later = {
      ...due, id: 'later', name: 'Later', lastFiredAt: '2026-10-23T01:40:00Z',
      nextRunAt: Date.parse('2026-10-23T02:00:00Z'),
    }
    const observed = { ...due, deferredReason: 'session_busy' as const }
    vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [later, due] })
      .mockResolvedValue({ tasks: [later, observed] })
    await act(async () => {
      render(<><ScheduledTasks /><button aria-label="Chat"><SessionScheduleMark sessionId="chat" /></button></>)
    })
    const row = screen.getByRole('group', { name: due.name })
    const clock = within(button('Chat')).getByRole('img')
    expect(within(row).getByText(waiting)).toBeVisible()
    expect(clock).toHaveAccessibleName(waiting)
    expect(row).not.toHaveTextContent(busy)
    expect(clock).not.toHaveAccessibleName(busy)

    await act(async () => { await useTaskStore.getState().fetchTasks() })
    expect(within(row).getByText(busy)).toBeVisible()
    expect(row).not.toHaveTextContent(waiting)
    expect(clock).not.toHaveAccessibleName(waiting)
    for (const meaning of [busy, deferred, original, /9:20/, /Asia\/Shanghai/]) {
      expect(row).toHaveTextContent(meaning)
      expect(clock).toHaveAccessibleName(meaning)
    }
    expect(clock).not.toHaveAccessibleName(/10:00/)
    expect(clock.getAttribute('title')).toBe(clock.getAttribute('aria-label'))
    act(() => useTaskStore.getState().setRowState(due.id, { run: true }))
    expect(row).not.toHaveTextContent(busy)
    expect(row).not.toHaveTextContent(waiting)
    expect(clock).toHaveAccessibleName(/10:00/)
    expect(clock).not.toHaveAccessibleName(busy)
  })

  it('schedule deferral: a claimed or inactive snapshot retires the busy status', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T01:50:00Z'))
    const observed = {
      ...task, deferredReason: 'session_busy' as const, nextRunAt: Date.parse('2026-10-23T01:20:00Z'),
      execution: { kind: 'session' as const, targetSessionId: 'chat' },
    }
    const view = renderRow({ task: observed })
    const group = screen.getByRole('group', { name: task.name })
    expect(group).toHaveTextContent(/Session busy.*Originally scheduled for/i)
    for (const state of [
      { enabled: false }, { scheduleState: 'paused' }, { scheduleState: 'completed' },
      { lastFiredAt: '2026-10-23T01:20:00Z' }, { nextRunAt: undefined },
    ] as const) {
      view.rerender(<TaskRow task={{ ...observed, ...state }} showLogs={false} onToggleLogs={vi.fn()} />)
      expect(group).not.toHaveTextContent(/busy|waiting for the scheduler/i)
    }
  })

  it('schedule deferral: a manual admission refreshes the waiting occurrence before unlocking the row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T01:50:00Z'))
    useSettingsStore.setState({ locale: 'en' })
    const bound = {
      ...task, revision: 4, execution: { kind: 'session' as const, targetSessionId: 'chat' },
    }
    const waiting = { ...bound, nextRunAt: Date.parse('2026-10-23T01:20:00Z'), deferredReason: 'session_busy' as const }
    const list = vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [waiting] })
      .mockResolvedValue({ tasks: [{ ...bound, lastFiredAt: '2026-10-23T01:50:00Z' }] })
    const run = vi.spyOn(tasksApi, 'runTask').mockResolvedValue({ ok: true })
    vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    await act(async () => { render(<ScheduledTasks />) })
    expect(screen.getByText(/Session busy/)).toBeVisible()
    fireEvent.click(button('Run now'))
    await act(async () => { fireEvent.click(confirmation('Run now')) })
    expect(run).toHaveBeenCalledExactlyOnceWith(task.id, 4)
    expect(list).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Session busy/)).toBeNull()
    expect(button('Run now')).toBeEnabled()
  })

  it('exposes the full review branch on hover when the caption is truncated', () => {
    const branch = 'feature/' + 'a'.repeat(192)
    renderRow({ task: { ...task, review: { branch } } })
    expect(screen.getByText(branch)).toHaveAttribute('title', branch)
  })

  it('keeps a diverged review editable while preventing another run or unguarded resume', async () => {
    renderRow({ task: {
      ...task, scheduleState: 'paused', review: { branch: 'trunk' },
      reviewState: { blocked: { reason: 'diverged', runId: 'run' } },
    } })
    expect(screen.getByText('trunk')).toBeVisible()
    expect(screen.getByText(t('tasks.reviewDiverged'))).toBeVisible()
    expect(screen.getByText(t('tasks.reviewDiverged'))).toHaveClass(
      'bg-[var(--color-warning-container)]', 'text-[var(--color-on-warning-container)]',
    )
    expect(button('Run now')).toBeDisabled()
    await userEvent.setup().click(button('More actions'))
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: 'Enable' })).toBeNull()
  })

  it('navigates the menu, cancels a keyboard confirmation and returns focus without writing', async () => {
    const user = userEvent.setup()
    const deleteTask = vi.fn()
    useTaskStore.setState({ deleteTask })
    renderRow()
    const trigger = button('More actions')
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(item('Edit')).toHaveFocus())
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(item('Disable')).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard('{Enter}')
    await waitFor(() => expect(item('Edit')).toHaveFocus())
    await user.keyboard('{End}')
    await waitFor(() => expect(item('Delete')).toHaveFocus())
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog', { name: t('tasks.confirmDelete') })
    expect(dialog).toHaveAccessibleDescription(task.name)
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus())
    await user.tab()
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toHaveFocus()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it('places focus on the next action, previous action or page creation button after deleting', async () => {
    const user = userEvent.setup()
    useSettingsStore.setState({ locale: 'en' })
    const tasks = ['one', 'two', 'three'].map(id => ({ ...task, id, name: id, revision: 2 }))
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks })
    const remove = vi.spyOn(tasksApi, 'delete').mockResolvedValue({ ok: true })
    await act(async () => { render(<ScheduledTasks />) })
    const trigger = (name: string) => within(screen.getByRole('group', { name })).getByRole('button', { name: 'More actions' })
    const create = button(t('tasks.newTask'))
    for (const [name, next] of [['two', 'three'], ['three', 'one'], ['one', null]] as const) {
      await user.click(trigger(name))
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
      await user.click(button('Delete'))
      expect(screen.queryByRole('group', { name })).toBeNull()
      await waitFor(() => expect(next ? trigger(next) : create).toHaveFocus())
    }
    expect(remove.mock.calls).toEqual([['two', 2], ['three', 2], ['one', 2]])
  })

  it('leaves focus where the user moved while deletion was pending', async () => {
    const user = userEvent.setup()
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [task] })
    const removal = deferred<{ ok: true }>()
    vi.spyOn(tasksApi, 'delete').mockReturnValue(removal.promise)
    await act(async () => { render(<><ScheduledTasks /><input aria-label="Other" /></>) })
    await user.click(button('More actions'))
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    await user.click(button('Delete'))
    const other = screen.getByRole('textbox', { name: 'Other' })
    await user.click(other)
    await act(async () => { removal.resolve({ ok: true }) })
    expect(screen.queryByRole('group', { name: task.name })).toBeNull()
    expect(other).toHaveFocus()
  })

  it('opens the run confirmation on Cancel and dismisses without taking focus from another control', async () => {
    const user = userEvent.setup()
    const runTask = vi.fn()
    useTaskStore.setState({ runTask })
    renderRow()
    const run = button('Run now')
    const logs = button('Logs')
    await user.click(run)
    await waitFor(() => expect(button('Cancel')).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(run).toHaveFocus())
    await user.click(run)
    await user.click(logs)
    expect(logs).toHaveFocus()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(runTask).not.toHaveBeenCalled()
  })

  it('keeps the last task list visible after a failed refresh and retries the read', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const list = vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [task] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ tasks: [] })
    await act(async () => { render(<ScheduledTasks />) })
    await act(async () => { await useTaskStore.getState().fetchTasks() })
    expect(screen.getByRole('group', { name: task.name })).toBeVisible()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('offline')
    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: 'Retry' })) })
    expect(list).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('group', { name: task.name })).toBeNull()
    expect(screen.getByText(t('tasks.emptyTitle'))).toBeVisible()
  })

  it('counts omitted enabled as active and distinguishes completed from disabled', () => {
    useSettingsStore.setState({ locale: 'en' })
    const { enabled: _enabled, ...legacy } = task
    render(<TaskList tasks={[
      legacy,
      { ...task, id: 'enabled', name: 'Enabled task' },
      { ...task, id: 'off', name: 'Paused task', enabled: false },
      { ...task, id: 'done', name: 'Finished task', enabled: false, scheduleState: 'completed' },
    ]} />)
    expect(screen.getByText(t('tasks.active')).parentElement).toHaveTextContent('Active2')
    expect(screen.getByText(t('tasks.disabled')).parentElement).toHaveTextContent('Disabled1')
    expect(screen.getByText(t('tasks.completed')).parentElement).toHaveTextContent('Tasks completed1')
    const row = within(screen.getByRole('group', { name: task.name }))
    expect(row.getByLabelText('Active')).toBeInTheDocument()
    expect(row.getByRole('button', { name: 'Run now' })).toBeEnabled()
    expect(within(screen.getByRole('group', { name: 'Finished task' })).getByRole('button', { name: 'Run now' })).toBeDisabled()
  })

  it('disables a default-enabled task even after an equivalent explicit refresh', async () => {
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    const { rerender } = renderRow({ task: { ...task, enabled: undefined, revision: 4 } })
    confirmToggle('Disable')
    rerender(<TaskRow task={{ ...task, revision: 4 }} showLogs={false} onToggleLogs={vi.fn()} />)
    await act(async () => { fireEvent.click(button('Disable')) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: false, revision: 4 })
  })

  it('keeps the phone run confirmation on screen at the lower edge and returns focus on cancel', () => {
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('innerWidth', 360)
    vi.stubGlobal('innerHeight', 300)
    const runTask = vi.fn()
    useTaskStore.setState({ runTask })
    renderRow({ task: { ...task, recurring: false } })
    const trigger = button('Run now')
    mockPopoverRects(trigger, new DOMRect(178, 242, 44, 44), new DOMRect(0, 0, 268, 148))
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Run now' })
    expect(trigger).toHaveAttribute('aria-controls', dialog.id)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(dialog).toHaveAccessibleDescription(t('tasks.confirmRunOnce'))
    expect(dialog.style.position).toBe('fixed')
    expect(parseFloat(dialog.style.left)).toBeGreaterThanOrEqual(8)
    expect(parseFloat(dialog.style.top) + 148).toBeLessThanOrEqual(242)
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    for (const action of within(dialog).getAllByRole('button')) expect(action).toHaveClass('min-h-11')
    fireEvent.pointerDown(cancel, { pointerType: 'touch' })
    fireEvent.click(cancel)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(runTask).not.toHaveBeenCalled()
  })

  it('keeps phone action and confirmation scrolling inside a short viewport', () => {
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('innerWidth', 320)
    vi.stubGlobal('innerHeight', 140)
    const deleteTask = vi.fn()
    useTaskStore.setState({ deleteTask })
    renderRow()
    const more = button('More actions')
    mockPopoverRects(more, new DOMRect(266, 56, 44, 44), new DOMRect(0, 0, 210, 168))
    fireEvent.click(more)
    const actions = screen.getByRole('dialog', { name: 'More actions' })
    expect(more).toHaveAttribute('aria-haspopup', 'dialog')
    expect(more).toHaveAttribute('aria-controls', actions.id)
    expect(button('Edit')).toHaveFocus()
    for (const action of within(actions).getAllByRole('button')) expect(action).toHaveClass('min-h-11')
    expect(actions).toHaveClass('overflow-y-auto', 'overscroll-contain')
    expect(parseFloat(actions.style.maxHeight)).toBeLessThanOrEqual(124)
    fireEvent.scroll(actions)
    fireEvent.click(button('Delete'))
    const confirm = screen.getByRole('dialog', { name: 'Delete' })
    expect(confirm).toHaveAccessibleDescription(t('tasks.confirmDelete'))
    expect(parseFloat(confirm.style.maxHeight)).toBeLessThanOrEqual(124)
    fireEvent.scroll(confirm)
    expect(button('Cancel')).toHaveFocus()
    fireEvent.keyDown(button('Cancel'), { key: 'Escape' })
    expect(more).toHaveFocus()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(more)
    fireEvent.click(button('Disable'))
    fireEvent.pointerDown(document.body, { pointerType: 'touch' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it('keeps a phone confirmation within a panned visual viewport until its list scrolls', () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const viewport = Object.assign(new EventTarget(), { width: 320, height: 190, offsetTop: 60, offsetLeft: 10 })
    vi.stubGlobal('visualViewport', viewport)
    const { container } = renderRow()
    const trigger = button('More actions')
    mockPopoverRects(trigger, new DOMRect(274, 184, 44, 44), new DOMRect(0, 0, 230, 134))
    fireEvent.click(trigger)
    const returnedFocus = vi.fn()
    trigger.addEventListener('focus', returnedFocus)
    fireEvent.click(button('Disable'))
    const confirm = confirmation('Disable')
    const panel = screen.getByRole('dialog', { name: 'Disable' })
    expect(returnedFocus).not.toHaveBeenCalled()
    expect(button('Cancel')).toHaveFocus()
    expect(parseFloat(panel.style.top)).toBeGreaterThanOrEqual(68)
    expect(parseFloat(panel.style.top) + 134).toBeLessThanOrEqual(242)
    // Panning exposes enough room above the trigger without changing the layout viewport.
    viewport.offsetTop = 32
    viewport.dispatchEvent(new Event('scroll'))
    expect(parseFloat(panel.style.top)).toBeGreaterThanOrEqual(40)
    expect(parseFloat(panel.style.top) + 134).toBeLessThanOrEqual(184)
    confirm.focus()
    Object.assign(viewport, { width: 196, height: 112, offsetTop: 48 })
    viewport.dispatchEvent(new Event('resize'))
    expect(panel).toHaveStyle({ maxWidth: '180px', maxHeight: '96px', left: '18px', top: '56px' })
    expect(confirm).toHaveFocus()
    fireEvent.pointerDown(confirm, { pointerType: 'touch' })
    fireEvent.scroll(panel)
    expect(panel).toBeVisible()
    fireEvent.scroll(container)
    expect(panel).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('keeps the schedule and actions associated with the full task name on narrow rows', () => {
    const name = 'Review changes in the mobile workspace before the daily standup'
    renderRow({ task: { ...task, name } })
    const row = within(screen.getByRole('group', { name }))
    expect(row.getByText(name)).toBeVisible()
    expect(row.getByText('Runs every 20 minutes')).toBeVisible()
    expect(row.getByRole('button', { name: 'Run now' })).toBeEnabled()
    expect(row.getByRole('button', { name: 'More actions' })).toBeEnabled()
  })

  it('exposes the logs toggle as a pressed state rather than a background class', async () => {
    // The open state used to be a bare `bg-[…]` override, which is invisible to
    // assistive tech and could lose to the tone's own hover fill depending on
    // stylesheet order.
    vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    const { rerender } = renderRow()
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'false')

    await act(async () => { rerender(<TaskRow task={task} showLogs onToggleLogs={vi.fn()} />) })
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('reads the schedule out as one caption line with the raw cron on hover', () => {
    renderRow()
    expect(screen.getByTitle('*/20 * * * *')).toHaveTextContent('Runs every 20 minutes')
    // Created / last run / description used to be two stacked lines; the handoff
    // folds them into a single caption separated by middots.
    expect(screen.getByText(/Review yesterday/)).toHaveTextContent(/Created: .+ · Last run: .+ · Review/)
  })

  it('keeps the run button unavailable while the task is disabled', () => {
    renderRow({ task: { ...task, enabled: false } })
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  })

  it('keeps a broken fixed date and a healthy neighbor readable on the scheduled tasks page', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const schedule = { kind: 'once' as const, runAt: '2031-02-29T12:00Z', timeZone: 'UTC' }
    const broken = { ...task, id: 'broken', name: 'Needs repair', schedule }
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [broken, task] })
    await act(async () => { render(<ScheduledTasks />) })
    const row = within(screen.getByRole('group', { name: broken.name }))
    expect(row.getByTitle(schedule.runAt)).toHaveTextContent('Invalid date')
    expect(row.queryByTitle(task.cron)).toBeNull()
    expect(screen.getByTitle(task.cron)).toHaveTextContent('Runs every 20 minutes')
  })

  it('withdraws stale consent when the host projects a one-shot at the same revision', async () => {
    const schedule = { kind: 'cron' as const, expression: '0 9 * * 7', timeZone: 'Asia/Tokyo' }
    const current = { ...task, schedule, revision: 4, recurring: false, lastFiredAt: undefined }
    const runTask = vi.fn()
    const fetchTasks = vi.fn()
    useTaskStore.setState({ runTask, fetchTasks })
    const { rerender } = renderRow({ task: current })
    fireEvent.click(button('Run now'))
    const old = confirmation('Run now')
    const marked = { ...current, cronRunsOnce: true as const }
    rerender(<TaskRow task={marked} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(old)
    expect(runTask).not.toHaveBeenCalled()
    expect(screen.getByTitle(schedule.expression)).toHaveTextContent('Once · Sun · 09:00 · Asia/Tokyo')
    fireEvent.click(button('Run now'))
    await waitFor(() => expect(screen.getByRole('dialog', { name: t('tasks.confirmRunOnce') })).toBeVisible())
    await act(async () => { fireEvent.click(confirmation('Run now')) })
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 4)
    expect(fetchTasks).toHaveBeenCalledOnce()
  })

  it.each([undefined, { kind: 'cron' as const, expression: '0 9 * * *', timeZone: 'UTC' }])(
    'guards a claimed one-shot until a new schedule anchor arrives for %j', schedule => {
      const claimed = { ...task, recurring: false, schedule, revision: 4, cronRunsOnce: true as const }
      const { rerender } = renderRow({ task: claimed })
      expect(button('Run now')).toBeDisabled()
      const resumed = { ...claimed, revision: 5, scheduleAnchorAt: Date.parse(task.lastFiredAt!) + 1 }
      rerender(<TaskRow task={resumed} showLogs={false} onToggleLogs={vi.fn()} />)
      expect(button('Run now')).toBeEnabled()
      fireEvent.click(button('Run now'))
      const admitted = { ...resumed, lastFiredAt: new Date(resumed.scheduleAnchorAt).toISOString() }
      rerender(<TaskRow task={admitted} showLogs={false} onToggleLogs={vi.fn()} />)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(button('Run now')).toBeDisabled()
    },
  )

  it('retires a run confirmation when an unversioned refresh changes the one-time warning', async () => {
    const runTask = vi.fn()
    useTaskStore.setState({ runTask, fetchTasks: vi.fn() })
    const { rerender } = renderRow()
    fireEvent.click(button('Run now'))
    await waitFor(() => expect(screen.getByRole('dialog', { name: t('tasks.confirmRun') })).toBeVisible())
    const old = confirmation('Run now')
    rerender(<TaskRow task={{ ...task, recurring: undefined }} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(old)
    expect(runTask).not.toHaveBeenCalled()
    fireEvent.click(button('Run now'))
    await waitFor(() => expect(screen.getByRole('dialog', { name: t('tasks.confirmRunOnce') })).toBeVisible())
  })

  it.each([undefined, 3])('reconciles legacy one-time schedules through the page and preserves revision %s on the wire', async revision => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    const { recurring: _recurring, enabled: _enabled, ...legacy } = task
    const current = { ...legacy, revision }
    const startedAt = '2026-07-26T10:00:00Z'
    const running = { ...current, lastFiredAt: startedAt }
    const paused = { ...running, enabled: false, scheduleState: 'paused' as const, revision: revision === undefined ? undefined : 4 }
    const list = vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [current] })
      .mockResolvedValueOnce({ tasks: [running] })
      .mockResolvedValue({ tasks: [paused] })
    const history = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    const request = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected request'))
      .mockResolvedValueOnce(Response.json(revision === undefined ? { ok: true } : {}))
      .mockResolvedValueOnce(Response.json({ task: { ...running, enabled: true } }))
    await act(async () => { render(<ScheduledTasks />) })
    expect(screen.getByTitle(task.cron)).toHaveTextContent('Once · */20 * * * *')
    fireEvent.click(button('Run now'))
    expect(screen.getByRole('dialog', { name: t('tasks.confirmRunOnce') })).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
    await act(async () => { confirmation('Run now').click() })
    expect(list).toHaveBeenCalledTimes(2)
    expect(!!screen.queryByText(t('tasks.runUnconfirmed'))).toBe(revision !== undefined)
    history.mockResolvedValue({ runs: [{
      id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt, status: 'completed',
    }] })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(list).toHaveBeenCalledTimes(3)
    expect(screen.getByLabelText('Disabled')).toBeVisible()
    expect(button('Run now')).toBeDisabled()
    const enable = confirmToggle('Enable')
    await act(async () => { enable.click() })
    expect(button('Run now')).toBeEnabled()
    fireEvent.click(button('Run now'))
    expect(screen.getByRole('dialog', { name: t('tasks.confirmRunOnce') })).toBeInTheDocument()
    const path = '/api/scheduled-tasks/' + task.id
    expect(request.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname, JSON.parse(String(init?.body))])).toEqual([
      ['POST', path + '/run', revision === undefined ? {} : { expectedRevision: 3 }],
      ['PUT', path, revision === undefined ? { enabled: true } : { enabled: true, expectedRevision: 4 }],
    ])
  })

  it('prevents a second run until the confirmed request settles', async () => {
    let finish!: () => void
    const runTask = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    useTaskStore.setState({ runTask })
    renderRow()
    const run = screen.getByRole('button', { name: 'Run now' })
    fireEvent.click(run)
    expect(runTask).not.toHaveBeenCalled()
    const confirm = screen.getAllByRole('button', { name: 'Run now' }).find(button => button !== run)
    act(() => {
      confirm!.click()
      confirm!.click()
    })
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id)
    expect(run).toBeDisabled()
    expect(run).toHaveAttribute('aria-busy', 'true')
    await act(async () => { finish() })
    expect(run).toBeEnabled()
    expect(run).not.toHaveAttribute('aria-busy')
  })

  it.each([
    [new ApiError(409, { error: 'SCHEDULED_SESSION_BUSY', message: 'private detail' }), 'Task is unavailable · Session running'],
    [new ApiError(409, { error: 'SCHEDULED_TASK_RUNNING', message: 'private detail' }), 'Task is unavailable · Task in progress'],
    [new ApiError(503, { error: 'SCHEDULED_TASK_UNAVAILABLE', message: 'private detail' }), 'Task is unavailable'],
    [new ApiError(500, { error: 'SCHEDULED_SESSION_BUSY', message: 'private detail' }), 'Task is unavailable'],
    [new Error('private detail'), 'Task is unavailable'],
  ] as const)('announces a refused manual run and waits for an explicit retry (case %#)', async (error, message) => {
    vi.useFakeTimers()
    const runTask = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ runTask })
    renderRow()
    render(<ToastContainer />)
    const run = button('Run now')
    fireEvent.click(run)
    await act(async () => { fireEvent.click(confirmation('Run now')) })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('data-tone', 'error')
    expect(alert.textContent).toBe(message)
    expect(screen.queryByText(/private detail/)).toBeNull()
    expect(run).toBeEnabled()
    expect(run).not.toHaveAttribute('aria-busy')
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id)

    fireEvent.click(run)
    expect(runTask).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(confirmation('Run now')) })
    expect(run).toBeEnabled()
    expect(runTask.mock.calls).toEqual([[task.id], [task.id]])
  })

  it('names the menu items by their label alone, not by the icon ligature', () => {
    // The material-symbols spans render their glyph name as text, so without
    // `aria-hidden` every menu item was announced as "edit Edit".
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(item('Edit')).toBeInTheDocument()
    expect(item('Delete')).toBeInTheDocument()
  })

  it('shows a finished one-time task as completed and offers no enable action', () => {
    renderRow({ task: { ...task, enabled: false, scheduleState: 'completed' } })
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByLabelText('Disabled')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(item('Delete')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Enable' })).not.toBeInTheDocument()
  })

  it.each([
    { change: 'revision', patch: { revision: 4 } },
    { change: 'revision and action', patch: { revision: 4, enabled: false } },
    { change: 'action alone', patch: { enabled: false } },
    { change: 'task ID', patch: { id: 'task-2' } },
    { change: 'schedule anchor', patch: { scheduleAnchorAt: task.createdAt + 1 } },
  ])('retires an open confirmation after a change in $change', ({ patch }) => {
    const updateTask = vi.fn()
    useTaskStore.setState({ updateTask })
    const current = { ...task, revision: 3 }
    const { rerender } = renderRow({ task: current })
    const oldConfirm = confirmToggle('Disable')
    const next = { ...current, ...patch }
    rerender(<TaskRow task={next} showLogs={false} onToggleLogs={vi.fn()} />)
    act(() => oldConfirm.click())
    expect(updateTask).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(button('More actions')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByLabelText(next.enabled ? 'Active' : 'Disabled')).toBeInTheDocument()
  })

  describe.each(['Run now', 'Delete'])('%s confirmation', action => {
    function openConfirmation() {
      if (action === 'Delete') fireEvent.click(button('More actions'))
      fireEvent.click(action === 'Delete' ? item(action) : button(action))
      return confirmation(action)
    }

    it.each([
      { change: 'revision', patch: { revision: 4 } },
      { change: 'revision and enabled state', patch: { revision: 4, enabled: false } },
      { change: 'enabled state alone', patch: { enabled: false } },
      { change: 'task ID', patch: { id: 'task-2' } },
      { change: 'creation time', patch: { createdAt: task.createdAt + 1 } },
      { change: 'cron expression', patch: { cron: '0 9 * * *' } },
    ])('discards the old confirmation after a change in $change', async ({ patch }) => {
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
      const current = { ...task, revision: 3 }
      const { rerender } = renderRow({ task: current })
      const oldConfirm = openConfirmation()
      const next = { ...current, ...patch }
      rerender(<TaskRow task={next} showLogs={false} onToggleLogs={vi.fn()} />)
      await act(async () => { oldConfirm.click() })
      expect(request).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
      expect(button('More actions')).toHaveAttribute('aria-expanded', 'false')

      if (action === 'Run now' && !next.enabled) {
        expect(button('Run now')).toBeDisabled()
        return
      }
      const confirm = openConfirmation()
      expect(request).not.toHaveBeenCalled()
      await act(async () => { confirm.click() })
      const path = `/api/scheduled-tasks/${next.id}`
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(action === 'Delete' ? path : `${path}/run`),
        expect.objectContaining({ method: action === 'Delete' ? 'DELETE' : 'POST' }),
      )
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ expectedRevision: next.revision })
    })

    it('refreshes on a conflicting change before the row has rerendered and never replays', async () => {
      const submit = vi.fn().mockRejectedValue(new ApiError(409, { error: 'CONFLICT' }))
      const fetchTasks = vi.fn().mockResolvedValue(undefined)
      const addToast = vi.fn()
      useTaskStore.setState({ runTask: submit, deleteTask: submit, fetchTasks })
      useUIStore.setState({ addToast })
      renderRow({ task: { ...task, revision: 3 } })
      const confirm = openConfirmation()
      await act(async () => { confirm.click() })
      expect(submit).toHaveBeenCalledExactlyOnceWith(task.id, 3)
      expect(fetchTasks).toHaveBeenCalledTimes(1)
      expect(addToast).toHaveBeenCalledWith({ type: 'warning', message: t('tasks.toggleConflict') })
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    })

    it('keeps a legacy confirmation valid when only the last run changes', async () => {
      const submit = vi.fn().mockResolvedValue(undefined)
      useTaskStore.setState({ runTask: submit, deleteTask: submit })
      const { rerender } = renderRow()
      const confirm = openConfirmation()
      const updated = { ...task, lastFiredAt: '2026-07-26T10:00:00Z' }
      rerender(<TaskRow task={updated} showLogs={false} onToggleLogs={vi.fn()} />)
      await act(async () => { confirm.click() })
      expect(submit).toHaveBeenCalledExactlyOnceWith(task.id)
    })
  })

  it('keeps a pending launch and its missing receipt across page changes until a fresh confirmation', async () => {
    const pending = deferred<void>()
    const runTask = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ runTask })
    useUIStore.setState({ addToast: vi.fn() })
    const current = { ...task, revision: 3 }
    const first = renderRow({ task: current })
    fireEvent.click(button('Run now'))
    const oldConfirm = confirmation('Run now')
    fireEvent.click(oldConfirm)
    first.unmount()
    const second = renderRow({ task: { ...current } })
    expect(button('Run now')).toBeDisabled()
    second.unmount()
    await act(async () => pending.reject(new TypeError('lost receipt')))

    renderRow({ task: { ...current } })
    expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeVisible()
    fireEvent.click(oldConfirm)
    fireEvent.click(button('Run now'))
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    await act(async () => { confirmation('Run now').click() })
    expect(runTask.mock.calls).toEqual([[task.id, 3], [task.id, 3]])
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
  })

  it('keeps a late missing receipt with its original one-shot anchor', async () => {
    const pending = deferred<void>()
    useTaskStore.setState({ runTask: () => pending.promise, fetchTasks: vi.fn() })
    useUIStore.setState({ addToast: vi.fn() })
    const current = { ...task, cronRunsOnce: true as const, recurring: false, revision: 3, lastFiredAt: undefined }
    const { rerender } = renderRow({ task: current })
    fireEvent.click(button('Run now'))
    fireEvent.click(confirmation('Run now'))
    const rearmed = { ...current, scheduleAnchorAt: current.createdAt + 1 }
    rerender(<TaskRow task={rearmed} showLogs={false} onToggleLogs={vi.fn()} />)
    await act(async () => pending.reject(new TypeError('lost receipt')))
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
    expect(button('Run now')).toBeEnabled()
  })

  it('refreshes logs opened on the returning page when the old request settles', async () => {
    const pending = deferred<void>()
    const fetchTaskRuns = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
      id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt,
      status: 'completed', startedAt: '2026-07-26T10:00:00Z',
    }])
    useTaskStore.setState({ runTask: () => pending.promise, fetchTaskRuns })
    const first = renderRow()
    fireEvent.click(button('Run now'))
    fireEvent.click(confirmation('Run now'))
    first.unmount()
    renderRow({ showLogs: true })
    await screen.findByText(t('tasks.noLogs'))
    await act(async () => pending.resolve())
    expect(screen.getByText(t('tasks.runStatus.completed'))).toBeVisible()
    expect(fetchTaskRuns).toHaveBeenCalledTimes(2)
  })

  it.each(['Disable', 'Delete'])('keeps %s pending when returning to the task list', async action => {
    const pending = deferred<void>()
    const submit = vi.fn(() => pending.promise)
    useTaskStore.setState({ updateTask: submit, deleteTask: submit })
    const first = renderRow()
    fireEvent.click(button('More actions'))
    fireEvent.click(item(action))
    fireEvent.click(button(action))
    first.unmount()
    renderRow()
    fireEvent.click(button('More actions'))
    expect(item(action)).toBeDisabled()
    await act(async () => pending.resolve())
    expect(item(action)).toBeEnabled()
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('retires a confirmation even if a replacement connection has the same task and revision', () => {
    const updateTask = vi.fn()
    useTaskStore.setState({ updateTask })
    renderRow({ task: { ...task, revision: 3 } })
    const old = confirmToggle('Disable')
    act(() => {
      endConnection()
      old.click()
    })
    expect(updateTask).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })

  it.each(['Run now', 'Delete', 'Disable'])('ignores a late %s conflict on another connection', async action => {
    const pending = deferred<void>()
    const submit = vi.fn(() => pending.promise)
    const fetchTasks = vi.fn()
    const addToast = vi.fn()
    useTaskStore.setState({ runTask: submit, updateTask: submit, deleteTask: submit, fetchTasks })
    useUIStore.setState({ addToast })
    const view = renderRow({ task: { ...task, revision: 3 } })
    if (action !== 'Run now') fireEvent.click(button('More actions'))
    fireEvent.click(action === 'Run now' ? button(action) : item(action))
    fireEvent.click(confirmation(action))
    expect(submit).toHaveBeenCalledTimes(1)
    view.unmount()
    endConnection()
    await act(async () => pending.reject(new ApiError(409, { error: 'CONFLICT' })))
    expect(fetchTasks).not.toHaveBeenCalled()
    expect(addToast).not.toHaveBeenCalled()
  })

  it('ignores a successful one-time receipt after leaving the previous connection', async () => {
    const pending = deferred<void>()
    const fetchTasks = vi.fn()
    useTaskStore.setState({ runTask: () => pending.promise, fetchTasks })
    const view = renderRow({ task: { ...task, recurring: false } })
    fireEvent.click(button('Run now'))
    fireEvent.click(confirmation('Run now'))
    view.unmount()
    endConnection()
    await act(async () => pending.resolve())
    expect(fetchTasks).not.toHaveBeenCalled()
  })

  it('releases the run control when the conflict refresh fails without replaying the write', async () => {
    const runTask = vi.fn().mockRejectedValue(new ApiError(409, { error: 'CONFLICT' }))
    const list = vi.spyOn(tasksApi, 'list').mockRejectedValue(new Error('offline'))
    const current = { ...task, revision: 3 }
    useTaskStore.setState({ tasks: [current], runTask })
    useUIStore.setState({ addToast: vi.fn() })
    renderRow({ task: current })
    fireEvent.click(button('Run now'))
    await act(async () => { confirmation('Run now').click() })
    expect(list).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState()).toMatchObject({ tasks: [current], error: 'offline', isLoading: false })
    expect(button('Run now')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
  })

  it('locks a pending deletion and reports failure before allowing a new confirmation', async () => {
    let refuse!: (error: Error) => void
    const pending = new Promise<void>((_resolve, reject) => { refuse = reject })
    const deleteTask = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(undefined)
    useTaskStore.setState({ deleteTask })
    renderRow({ task: { ...task, revision: 3 } })
    render(<ToastContainer />)
    fireEvent.click(button('More actions'))
    fireEvent.click(item('Delete'))
    const confirm = button('Delete')
    act(() => {
      confirm.click()
      confirm.click()
    })
    fireEvent.click(button('More actions'))
    expect(item('Delete')).toBeDisabled()
    await act(async () => { refuse(new Error('private detail')) })
    expect(screen.getByRole('alert').textContent).toBe(t('tasks.deleteFailed'))
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    fireEvent.click(item('Delete'))
    expect(deleteTask).toHaveBeenCalledTimes(1)
    await act(async () => { button('Delete').click() })
    expect(deleteTask).toHaveBeenCalledTimes(2)
  })

  it.each([
    [new ApiError(503, { error: 'SCHEDULED_TASK_UNAVAILABLE' }), 'failed'],
    [new TypeError('lost receipt'), 'completed'],
  ] as const)('refreshes an already empty log after a manual run settles with %s', async (error, status) => {
    const runTask = vi.fn().mockRejectedValue(error)
    const fetchTaskRuns = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
      id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, status,
      startedAt: '2026-07-26T10:00:00Z',
    }])
    useTaskStore.setState({ runTask, fetchTaskRuns })
    renderRow({ showLogs: true })
    await screen.findByText(t('tasks.noLogs'))
    fireEvent.click(button('Run now'))
    fireEvent.click(confirmation('Run now'))
    await screen.findByText(t(`tasks.runStatus.${status}`))
    expect(runTask).toHaveBeenCalledTimes(1)
    if (status === 'completed') expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeInTheDocument()
  })

  it.each(['accepted', 'lost'])('reconciles a one-time launch when the receipt is %s', async outcome => {
    const once: CronTask = {
      ...task, revision: 3, lastFiredAt: undefined, cron: '',
      schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
      nextRunAt: Date.parse('2099-01-01T12:00:00Z'),
    }
    const runTask = vi.fn(async () => {
      if (outcome === 'lost') throw new TypeError('lost receipt')
    })
    let finishRefresh!: () => void
    const fetchTasks = vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve }))
    useTaskStore.setState({ runTask, fetchTasks })
    const view = renderRow({ task: once })
    const run = button('Run now')
    fireEvent.click(run)
    expect(screen.getByText(t('tasks.confirmRunOnce'))).toBeInTheDocument()
    await act(async () => { confirmation('Run now').click() })
    expect(fetchTasks).toHaveBeenCalledTimes(1)
    expect(run).toBeDisabled()
    const claimed = { ...once, lastFiredAt: '2026-07-26T10:00:00Z', nextRunAt: undefined }
    view.rerender(<TaskRow task={claimed} showLogs={false} onToggleLogs={vi.fn()} />)
    await act(async () => { finishRefresh() })
    expect(run).toBeDisabled()
    expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, 3)
    view.rerender(<TaskRow task={{ ...once, revision: 4, lastFiredAt: claimed.lastFiredAt }} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(run).toBeEnabled()
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
  })

  it('reconciles a one-time run through the page and log polling after a missing receipt', async () => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    const startedAt = '2026-07-26T10:00:00Z'
    const once: CronTask = {
      ...task, revision: 3, lastFiredAt: undefined, cron: '',
      schedule: { kind: 'once', runAt: '2099-01-01T12:00:00Z', timeZone: 'UTC' },
      nextRunAt: Date.parse('2099-01-01T12:00:00Z'),
    }
    const claimed = { ...once, lastFiredAt: startedAt, nextRunAt: undefined }
    const run = { id: 'run', taskId: task.id, taskName: task.name, prompt: task.prompt, startedAt }
    vi.spyOn(tasksApi, 'list')
      .mockResolvedValueOnce({ tasks: [once] })
      .mockResolvedValueOnce({ tasks: [claimed] })
      .mockResolvedValue({ tasks: [{ ...claimed, revision: 4, enabled: false, scheduleState: 'completed' }] })
    const logs = vi.spyOn(tasksApi, 'getTaskRuns').mockResolvedValue({ runs: [] })
    // Exercise the actual POST and acknowledgement check. The log starts empty.
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))

    await act(async () => { render(<ScheduledTasks />) })
    fireEvent.click(button('Run now'))
    expect(screen.getByText(t('tasks.confirmRunOnce'))).toBeInTheDocument()
    await act(async () => { confirmation('Run now').click() })
    expect(button('Logs')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(t('tasks.noLogs'))).toBeInTheDocument()
    expect(screen.getByText(t('tasks.runUnconfirmed'))).toBeInTheDocument()
    expect(button('Run now')).toBeDisabled()

    logs.mockResolvedValue({ runs: [{ ...run, status: 'completed' }] })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText(t('tasks.runStatus.completed'))).toBeInTheDocument()
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByText(t('tasks.runUnconfirmed'))).toBeNull()
    expect(button('Run now')).toBeDisabled()
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/api\/scheduled-tasks\/task-1\/run$/),
      expect.objectContaining({ method: 'POST' }),
    )
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ expectedRevision: 3 })
  })

  it('withdraws a pending resume when a one-time task completes', () => {
    const paused = { ...task, enabled: false, scheduleState: 'paused' as const }
    const { rerender } = renderRow({ task: paused })
    confirmToggle('Enable')
    rerender(<TaskRow task={{ ...paused, scheduleState: 'completed' }} showLogs={false} onToggleLogs={vi.fn()} />)
    expect(screen.getByLabelText('Completed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })

  it.each([3, undefined])('submits the observed revision %s exactly once through the task API', async revision => {
    const current = { ...task, revision }
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ task: { ...current, enabled: false } }))
    const { rerender } = renderRow({ task: current })
    confirmToggle('Disable')
    rerender(<TaskRow task={{ ...current, lastFiredAt: '2026-07-26T10:00:00Z' }} showLogs={false} onToggleLogs={vi.fn()} />)
    fireEvent.click(button('Disable'))
    await waitFor(() => expect(useTaskStore.getState().tasks[0]?.enabled).toBe(false))
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/scheduled-tasks\/task-1$/), expect.objectContaining({ method: 'PUT' }))
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(
      revision === undefined ? { enabled: false } : { enabled: false, expectedRevision: 3 },
    )
  })

  it('blocks repeated confirmations and a second toggle while the write is pending', async () => {
    const pending = deferred<void>()
    const updateTask = vi.fn(() => pending.promise)
    useTaskStore.setState({ updateTask })
    renderRow({ task: { ...task, revision: 3, enabled: false } })
    const confirm = confirmToggle('Enable')
    act(() => {
      confirm.click()
      confirm.click()
    })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: true, revision: 3 })
    fireEvent.click(button('More actions'))
    expect(item('Enable')).toBeDisabled()
    await act(async () => pending.resolve())
    expect(item('Enable')).toBeEnabled()
  })

  it('refreshes after a 409 and requires a new confirmation against the returned version', async () => {
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    const current = { ...task, revision: 3 }
    const newer = { ...task, revision: 4, enabled: false }
    const refresh = deferred<Response>()
    const request = vi.fn<typeof fetch>()
      .mockRejectedValue(new Error('Unexpected request'))
      .mockResolvedValueOnce(Response.json({ error: 'CONFLICT' }, { status: 409 }))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(Response.json({ task: { ...task, revision: 5 } }))
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) =>
      String(url).endsWith('/api/diagnostics/events') ? Promise.resolve(Response.json({})) : request(url, options))
    useTaskStore.setState({ tasks: [current] })
    useSettingsStore.setState({ locale: 'en' })
    function CurrentRow() {
      const latest = useTaskStore(state => state.tasks[0]!)
      return <TaskRow task={latest} showLogs={false} onToggleLogs={vi.fn()} />
    }
    render(<CurrentRow />)
    fireEvent.click(confirmToggle('Disable'))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ enabled: false, expectedRevision: 3 })
    expect(request).toHaveBeenLastCalledWith(expect.stringMatching(/\/api\/scheduled-tasks$/), expect.objectContaining({ method: 'GET' }))
    fireEvent.click(button('More actions'))
    expect(item('Disable')).toBeDisabled()
    await act(async () => refresh.resolve(Response.json({ tasks: [newer] })))
    expect(await screen.findByLabelText('Disabled')).toBeInTheDocument()
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ message: t('tasks.toggleConflict') }))
    expect(request).toHaveBeenCalledTimes(2)
    fireEvent.click(item('Enable'))
    expect(request).toHaveBeenCalledTimes(2)
    fireEvent.click(button('Enable'))
    await screen.findByLabelText('Active')
    expect(request).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({ enabled: true, expectedRevision: 4 })
  })

  it('reports a refused resume and allows an explicit retry without refreshing', async () => {
    const updateTask = vi.fn().mockRejectedValueOnce(new Error('One-time task must be scheduled in the future')).mockResolvedValueOnce(undefined)
    const fetchTasks = vi.fn()
    const addToast = vi.fn()
    useUIStore.setState({ addToast })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useTaskStore.setState({ updateTask, fetchTasks })
    renderRow({ task: { ...task, enabled: false } })
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(item('Enable'))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }))
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith('Failed to update task:', expect.any(Error)))
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ message: t('tasks.toggleFailed') }))
    expect(fetchTasks).not.toHaveBeenCalled()
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: true })
    const retry = confirmToggle('Enable')
    await act(async () => { fireEvent.click(retry) })
    expect(updateTask).toHaveBeenCalledTimes(2)
  })
})
