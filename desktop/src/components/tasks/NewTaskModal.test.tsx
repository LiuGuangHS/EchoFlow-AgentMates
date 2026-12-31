import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'

import { NewTaskModal } from './NewTaskModal'
import { TaskEditorHost } from './TaskEditorHost'
import { ScheduledTasks } from '@/pages/ScheduledTasks'
import { useUIStore } from '@/stores/uiStore'
import { tasksApi } from '@/api/tasks'
import { api, ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import * as phone from '@/lib/phoneWorkspace'
import { translate, type Locale } from '@/i18n'
import { useAdapterStore } from '../../stores/adapterStore'
import { useHahaOAuthStore } from '@/stores/hahaOAuthStore'
import { useHahaOpenAIOAuthStore } from '@/stores/hahaOpenAIOAuthStore'
import { useHahaGrokOAuthStore } from '@/stores/hahaGrokOAuthStore'
import { useHahaDeepSeekOAuthStore } from '@/stores/hahaDeepSeekOAuthStore'
import { useProviderStore } from '../../stores/providerStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTaskStore } from '../../stores/taskStore'
import { invalidateRecentProjectsCache, setCachedRecentProjects } from '../../lib/recentProjectsCache'
import type { CronTask } from '@/types/task'

beforeEach(() => {
  // Scheduling uses the mounted model picker with a local provider snapshot.
  useProviderStore.setState({ hasLoadedProviders: true })
  const signedOut = { status: { loggedIn: false }, fetchStatus: async () => {} } as const
  useHahaOAuthStore.setState(signedOut)
  useHahaOpenAIOAuthStore.setState(signedOut)
  useHahaGrokOAuthStore.setState(signedOut)
  useHahaDeepSeekOAuthStore.setState(signedOut)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  useUIStore.setState(useUIStore.getInitialState(), true)
  invalidateRecentProjectsCache()
  useAdapterStore.setState(useAdapterStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useHahaOAuthStore.setState(useHahaOAuthStore.getInitialState(), true)
  useHahaOpenAIOAuthStore.setState(useHahaOpenAIOAuthStore.getInitialState(), true)
  useHahaGrokOAuthStore.setState(useHahaGrokOAuthStore.getInitialState(), true)
  useHahaDeepSeekOAuthStore.setState(useHahaDeepSeekOAuthStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
})

describe('NewTaskModal', () => {
  it('saves the displayed default provider and current model without requiring a selector click', async () => {
    useSessionStore.setState({ activeSessionId: 'project-session', sessions: [{ id: 'project-session', title: 'Project', createdAt: '', modifiedAt: '', messageCount: 0, projectPath: '/workspace/project', projectRoot: '/workspace/project', workDir: '/workspace/project', workDirExists: true }] })
    const createTask = vi.fn(async () => {})
    useTaskStore.setState({ createTask })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    useSettingsStore.setState({
      locale: 'en', currentModel: { id: 'provider-fast', name: 'provider-fast', description: '', context: '' },
      activeProviderName: 'Provider A',
    })
    useProviderStore.setState({
      providers: [{ id: 'provider-a', presetId: 'custom', name: 'Provider A', apiKey: 'fixture', baseUrl: 'https://api.example.com', apiFormat: 'anthropic', models: { main: 'provider-main', haiku: 'provider-fast', sonnet: 'provider-main', opus: '' } }],
      activeId: 'provider-a', hasLoadedProviders: true, isLoading: true,
    })
    render(<NewTaskModal open onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: /provider-fast/i })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Use visible model' } })
    fireEvent.change(screen.getByPlaceholderText(/Look at the commits/i), { target: { value: 'Check the fixture.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledOnce())
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'provider-a', model: 'provider-fast' }))
  })

  it('creates scheduled tasks with a provider-scoped model selection', async () => {
    useSessionStore.setState({ activeSessionId: 'project-session', sessions: [{ id: 'project-session', title: 'Project', createdAt: '', modifiedAt: '', messageCount: 0, projectPath: '/workspace/project', projectRoot: '/workspace/project', workDir: '/workspace/project', workDirExists: true }] })
    const createTask = vi.fn(async () => {})
    useTaskStore.setState({ createTask } as Partial<ReturnType<typeof useTaskStore.getState>>)
    useAdapterStore.setState({
      fetchConfig: vi.fn(async () => {}),
      config: {},
    } as Partial<ReturnType<typeof useAdapterStore.getState>>)
    useSettingsStore.setState({
      locale: 'en',
      currentModel: {
        id: 'provider-main',
        name: 'provider-main',
        description: '',
        context: '',
      },
      availableModels: [
        { id: 'claude-sonnet-4-6', name: 'Sonnet', description: '', context: '' },
      ],
      activeProviderName: 'Provider A',
    })
    useProviderStore.setState({
      providers: [{
        id: 'provider-a',
        presetId: 'custom',
        name: 'Provider A',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        models: {
          main: 'provider-main',
          haiku: 'provider-fast',
          sonnet: 'provider-main',
          opus: '',
        },
      }],
      activeId: 'provider-a',
      hasLoadedProviders: true,
      isLoading: true,
    })

    render(<NewTaskModal open onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: 'provider cron' },
    })
    fireEvent.change(screen.getByLabelText(/^Description/), {
      target: { value: 'exercise provider selection' },
    })
    fireEvent.change(screen.getByPlaceholderText(/Look at the commits/i), {
      target: { value: 'Say hello from the scheduled task.' },
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /provider-main/i }))
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /provider-fast/i }))
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
      await Promise.resolve()
    })

    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1))
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      model: 'provider-fast',
      providerId: 'provider-a',
      permissionMode: 'bypassPermissions',
      enabled: true,
      recurring: true,
    }))
  })

  it('defaults the folder to the project root when the active session ran in an isolated worktree', async () => {
    const createTask = vi.fn(async () => {})
    useTaskStore.setState({ createTask } as Partial<ReturnType<typeof useTaskStore.getState>>)
    useAdapterStore.setState({
      fetchConfig: vi.fn(async () => {}),
      config: {},
    } as Partial<ReturnType<typeof useAdapterStore.getState>>)
    useSettingsStore.setState({ locale: 'en' })
    useSessionStore.setState({
      sessions: [{
        id: 'wt-1',
        title: 'Worktree Session',
        createdAt: '2026-05-01T00:00:00.000Z',
        modifiedAt: '2026-05-01T00:00:00.000Z',
        messageCount: 3,
        projectPath: '/workspace/repo',
        projectRoot: '/workspace/repo',
        workDir: '/workspace/repo/.claude/worktrees/desktop-main-12345678',
        workDirExists: true,
      }],
      activeSessionId: 'wt-1',
    })

    render(<NewTaskModal open onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: 'worktree cron' },
    })
    fireEvent.change(screen.getByLabelText(/^Description/), {
      target: { value: 'exercise worktree folder default' },
    })
    fireEvent.change(screen.getByPlaceholderText(/Look at the commits/i), {
      target: { value: 'Say hello from the scheduled task.' },
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
      await Promise.resolve()
    })

    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1))
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      folderPath: '/workspace/repo',
    }))
  })

  describe('schedule controls', () => {
    function renderModal(locale: Locale = 'en', onClose = vi.fn()) {
      useSettingsStore.setState({ locale })
      useAdapterStore.setState({
        fetchConfig: vi.fn(async () => {}),
        config: {},
      } as Partial<ReturnType<typeof useAdapterStore.getState>>)
      return render(<NewTaskModal open onClose={onClose} />)
    }

    function fillCreateForm() {
      fireEvent.change(screen.getByLabelText('Execution'), { target: { value: 'session' } })
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Check' } })
      fireEvent.change(screen.getByLabelText(translate('en', 'scheduledChat.prompt')), { target: { value: 'Check the build' } })
      return screen.getByRole('button', { name: 'Create task' })
    }

    it('pairs the error colors on both review fields without styling the SHA hint as an error', () => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      renderModal()
      fillCreateForm()
      fireEvent.click(screen.getByRole('checkbox', { name: 'Incremental Git review' }))
      fireEvent.change(screen.getByLabelText(/^Local branch/), { target: { value: 'topic..bad' } })
      fireEvent.change(screen.getByLabelText(/^Start after commit SHA/), { target: { value: 'abc' } })

      const alerts = screen.getAllByRole('alert')
      expect(alerts).toHaveLength(2)
      for (const alert of alerts) {
        expect(alert.parentElement).toHaveClass(
          '[&>[role=alert]]:bg-[var(--color-error-container)]',
          '[&>[role=alert]]:text-[var(--color-on-error-container)]',
        )
      }
      expect(screen.getByText(translate('en', 'newTask.reviewHint'))).toHaveClass('text-[var(--color-text-secondary)]')
    })

    it('creates a Git review through the existing chat and HTTP entry, validating both ends without rewriting instructions', async () => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      const post = vi.spyOn(api, 'post').mockResolvedValue({ task: { id: 'review' } })
      renderModal()
      const create = fillCreateForm()
      const toggle = screen.getByRole('checkbox', { name: 'Incremental Git review' })
      expect(toggle).not.toBeChecked()
      fireEvent.click(toggle)
      expect(screen.getByText(translate('en', 'newTask.reviewHint'))).toBeVisible()
      const branch = screen.getByLabelText(/^Local branch/)
      const base = screen.getByLabelText(/^Start after commit SHA/)
      expect(branch).toHaveValue('main')
      expect(base).toHaveValue('')
      expect(base).toHaveAccessibleDescription(translate('en', 'newTask.reviewHint'))
      fireEvent.change(branch, { target: { value: '--all' } })
      expect(branch).toHaveAccessibleDescription(translate('en', 'newTask.reviewInvalidBranch'))
      expect(create).toBeDisabled()
      fireEvent.change(branch, { target: { value: 'release/v2' } })
      fireEvent.change(base, { target: { value: 'HEAD~1' } })
      expect(base).toHaveAccessibleDescription([translate('en', 'newTask.reviewHint'), translate('en', 'newTask.reviewInvalidSha')].join(' '))
      expect(create).toBeDisabled()
      fireEvent.change(base, { target: { value: 'A'.repeat(40) } })
      await act(async () => { fireEvent.click(create) })
      expect(post).toHaveBeenCalledOnce()
      expect(post.mock.calls[0]?.[1]).toMatchObject({
        execution: { kind: 'session', targetSessionId: 'chat' }, prompt: 'Check the build',
        review: { branch: 'release/v2', startAfter: 'a'.repeat(40) },
      })
    })

    it('saves a new conversation review with its selected workspace and a localized first-run instruction', async () => {
      useSessionStore.setState({ activeSessionId: 'chat', sessions: [{
        id: 'chat', title: 'Chat', createdAt: '', modifiedAt: '', messageCount: 0, projectPath: '/work', workDir: '/work', workDirExists: true,
      }] })
      const createTask = vi.fn(async () => {})
      useTaskStore.setState({ createTask })
      renderModal('zh')
      fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: '审查' } })
      fireEvent.click(screen.getByRole('checkbox', { name: '增量 Git 审查' }))
      expect(screen.getByLabelText('任务指令')).toHaveValue(translate('zh', 'newTask.reviewPrompt'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: translate('zh', 'newTask.create') })) })
      expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
        folderPath: '/work', execution: { kind: 'new-session' }, review: { branch: 'main' },
      }))
    })

    it.each(['rename', 'change', 'remove', 'reset'])('edits an incremental review via the task editor (%s)', async action => {
      useSettingsStore.setState({ locale: 'en' })
      const review = { branch: 'trunk', startAfter: 'b'.repeat(40) }
      const task = {
        id: 'review', revision: 7, createdAt: 1, cron: '0 9 * * *', name: 'Review', prompt: 'Read this',
        execution: { kind: 'session' as const, targetSessionId: 'chat' }, review,
        reviewState: {
          cursor: 'c'.repeat(40),
          ...(action === 'reset' && { blocked: { reason: 'uncertain' as const, runId: 'blocked-run' } }),
        },
      }
      useTaskStore.setState({ tasks: [task], editorTaskId: task.id, fetchTasks: vi.fn(async () => {}) })
      const put = vi.spyOn(api, 'put').mockResolvedValue({ task })
      render(<TaskEditorHost />)
      const save = screen.getByRole('button', { name: 'Save changes' })
      expect(screen.getByText(/Reviewed through/)).toHaveTextContent(task.reviewState.cursor)
      const branch = screen.getByLabelText(/^Local branch/)
      const base = screen.getByLabelText(/^Start after commit SHA/)
      expect(branch).toHaveValue('trunk')
      expect(base).toHaveValue(review.startAfter)
      if (action === 'rename') fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Renamed' } })
      if (action === 'remove') fireEvent.click(screen.getByRole('checkbox', { name: 'Incremental Git review' }))
      if (action === 'change') {
        fireEvent.change(branch, { target: { value: 'topic/new' } })
        fireEvent.change(base, { target: { value: '' } })
        expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
      }
      if (action === 'reset') {
        expect(screen.getByRole('alert')).toHaveTextContent(translate('en', 'tasks.reviewUncertain'))
        expect(screen.getByRole('alert')).toHaveClass(
          'bg-[var(--color-warning-container)]', 'text-[var(--color-on-warning-container)]',
        )
        expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
        fireEvent.change(base, { target: { value: task.reviewState.cursor } })
        expect(save).toBeDisabled()
        const reset = screen.getByRole('checkbox', { name: translate('en', 'newTask.reviewReset') })
        reset.focus()
        expect(reset).toHaveAccessibleDescription(translate('en', 'tasks.reviewUncertain'))
        fireEvent.click(reset)
      }
      await act(async () => { fireEvent.click(save) })
      expect(put).toHaveBeenCalledOnce()
      const body = put.mock.calls[0]?.[1]
      expect(body).toMatchObject({ expectedRevision: 7 })
      expect(body).not.toHaveProperty('reviewState')
      if (action === 'rename') expect(body).not.toHaveProperty('review')
      if (action === 'remove') expect(body).toMatchObject({ review: null })
      if (action === 'change') expect(body).toMatchObject({ review: { branch: 'topic/new' } })
      if (action === 'reset') expect(body).toMatchObject({
        reviewResetRunId: 'blocked-run', review: { branch: 'trunk', startAfter: task.reviewState.cursor },
      })
    })

    it('retries an unconfirmed create on HTTP with one UUID until the payload changes or creation succeeds', async () => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      const post = vi.spyOn(api, 'post')
        .mockRejectedValueOnce(new Error('lost receipt'))
        .mockResolvedValueOnce({})
        .mockResolvedValue({ task: { id: 'abc12345' } })
      vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
      try {
        const close = vi.fn()
        renderModal('en', close)
        const submit = fillCreateForm()
        await act(async () => { fireEvent.click(submit) })
        expect(screen.getByRole('alert')).toHaveTextContent('lost receipt')
        submit.focus()
        expect(submit).toHaveAccessibleDescription('lost receipt')
        const first = post.mock.calls[0]!
        expect(first[0]).toMatch(/^\/api\/scheduled-tasks\?requestId=[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
        expect(first[1]).toMatchObject({ name: 'Check', execution: { kind: 'session', targetSessionId: 'chat' } })
        expect(first[1]).not.toHaveProperty('requestId')
        fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: '  Check  ' } })
        await act(async () => { fireEvent.click(submit) })
        expect(post.mock.calls[1]).toEqual(first)
        expect(close).not.toHaveBeenCalled()
        expect(useTaskStore.getState().tasks).toEqual([])

        fireEvent.change(screen.getByLabelText('Run time'), { target: { value: '10:00' } })
        await act(async () => { fireEvent.click(submit) })
        const changed = post.mock.calls[2]!
        expect(changed[0]).not.toBe(first[0])
        expect(changed[1]).toMatchObject({ cron: '0 10 * * *' })
        expect(close).toHaveBeenCalledOnce()
        expect(submit).not.toHaveAttribute('aria-describedby')
        expect(screen.queryByRole('alert')).toBeNull()
        await act(async () => { fireEvent.click(submit) })
        expect(post.mock.calls[3]![0]).not.toBe(changed[0])
        expect(post.mock.calls[3]![1]).toEqual(changed[1])
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it.each(['reopen', 'switch host'])('isolates the same draft and ignores a late creation receipt after %s', async change => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      let finish!: (value: unknown) => void
      const post = vi.spyOn(api, 'post')
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
        .mockRejectedValue(new Error('offline'))
      const close = vi.fn()
      const view = renderModal('en', close)
      const first = fillCreateForm()
      fireEvent.click(first)
      expect(first).toBeDisabled()
      if (change === 'reopen') {
        view.rerender(<NewTaskModal open={false} onClose={close} />)
        view.rerender(<NewTaskModal open onClose={close} />)
      } else {
        act(() => {
          endConnection()
          useSessionStore.setState({ activeSessionId: 'chat' })
        })
      }
      expect(screen.getByLabelText(/^Name/)).toHaveValue('')
      const second = fillCreateForm()
      expect(second).toBeEnabled()
      await act(async () => { fireEvent.click(second) })
      expect(post.mock.calls[1]![0]).not.toBe(post.mock.calls[0]![0])
      expect(post.mock.calls[1]![1]).toEqual(post.mock.calls[0]![1])
      await act(async () => { finish({ task: { id: 'abc12345' } }) })
      expect(close).not.toHaveBeenCalled()
      if (change === 'switch host') expect(useTaskStore.getState().tasks).toEqual([])
      await act(async () => { fireEvent.click(second) })
      expect(post.mock.calls[2]).toEqual(post.mock.calls[1])
    })

    it.each([
      ['daily', '0 0 * * *'],
      ['weekdays', '0 0 * * 1-5'],
      ['monthly', '0 0 1 * *'],
      ['specificDays', '0 0 * * 1'],
    ])('blocks a cleared %s run time until a valid time is entered', async (frequency, cron) => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      const create = vi.spyOn(tasksApi, 'create').mockRejectedValue(new Error('offline'))
      renderModal()
      const submit = fillCreateForm()
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: frequency } })
      const time = screen.getByLabelText('Run time')
      expect(submit).toBeEnabled()
      fireEvent.change(time, { target: { value: '' } })
      expect(submit).toBeDisabled()
      expect(create).not.toHaveBeenCalled()
      expect(time).toHaveAttribute('aria-invalid', 'true')
      expect(time).toHaveAccessibleDescription(screen.getByRole('alert').textContent!)
      expect(screen.getByRole('dialog')).not.toHaveTextContent(/undefined|NaN/)

      fireEvent.change(time, { target: { value: '00:00' } })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => { fireEvent.click(submit) })
      expect(create).toHaveBeenCalledOnce()
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ cron, schedule: expect.objectContaining({ expression: cron }) }))
    })

    it.each(['legacy', 'session'])('blocks a cleared run time on a %s edit but permits an hourly schedule', async mode => {
      useSettingsStore.setState({ locale: 'en' })
      useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
      const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
      useTaskStore.setState({ updateTask })
      render(<NewTaskModal open onClose={vi.fn()} editTask={{
        id: 'task', name: 'Check', prompt: 'Check build', cron: '0 9 * * *', enabled: true, createdAt: 1, revision: 7,
        execution: mode === 'session' ? { kind: 'session', targetSessionId: 'chat' } : undefined,
      }} />)
      const save = screen.getByRole('button', { name: 'Save changes' })
      fireEvent.change(screen.getByLabelText('Run time'), { target: { value: '' } })
      expect(save).toBeDisabled()
      expect(updateTask).not.toHaveBeenCalled()
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'everyNHours' } })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => { fireEvent.click(save) })
      expect(updateTask).toHaveBeenCalledOnce()
      expect(updateTask).toHaveBeenCalledWith('task', expect.objectContaining({ cron: '0 */1 * * *', revision: 7 }))
      expect(updateTask.mock.calls[0]![1]).not.toHaveProperty('requestId')
    })

    it('keeps a one-time schedule valid when switching away from a cleared daily time', async () => {
      useSessionStore.setState({ activeSessionId: 'chat' })
      const createTask = vi.fn(async () => {})
      useTaskStore.setState({ createTask })
      renderModal()
      const submit = fillCreateForm()
      fireEvent.change(screen.getByLabelText('Run time'), { target: { value: '' } })
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'once' } })
      fireEvent.change(screen.getByLabelText('Date and time'), { target: { value: '2035-10-26T09:00' } })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => { fireEvent.click(submit) })
      expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
        cron: '0 9 * * *', recurring: false, schedule: expect.objectContaining({ kind: 'once' }),
      }))
    })

    it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('keeps a single prompt label across execution modes in %s', locale => {
      renderModal(locale)
      const execution = screen.getByLabelText(translate(locale, 'scheduledChat.execution'))
      const name = translate(locale, 'scheduledChat.prompt')
      fireEvent.change(execution, { target: { value: 'session' } })
      const sessionPrompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name })
      expect(sessionPrompt.labels).toHaveLength(1)
      fireEvent.change(sessionPrompt, { target: { value: 'Review changes' } })

      fireEvent.change(execution, { target: { value: 'new-session' } })
      const newChatPrompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name })
      expect(newChatPrompt.labels).toHaveLength(1)
      expect(newChatPrompt).toHaveValue('Review changes')
    })

    it('gives the frequency select a name', () => {
      // All seven native selects in the app shipped without a label or an
      // `aria-label`, leaving them nameless in the accessibility tree.
      renderModal()
      expect(screen.getByLabelText('Frequency')).toHaveValue('daily')
    })

    it('puts the compact desktop schedule before instructions and describes the permission risk', () => {
      renderModal()
      const frequency = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Frequency' })
      const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task instructions' })
      const zone = screen.getByRole('combobox', { name: 'Time zone' })
      expect(zone).toHaveClass('h-8')
      fireEvent.change(zone, { target: { value: 'Asia/Tokyo' } })
      expect(frequency.options).toHaveLength(8)
      for (const option of frequency.options) {
        fireEvent.change(frequency, { target: { value: option.value } })
        expect(frequency).toHaveValue(option.value)
        expect(screen.getByLabelText('Time zone')).toHaveValue('Asia/Tokyo')
        // Base UI also renders an aria-hidden input for form bookkeeping.
        for (const control of screen.getByRole('dialog').querySelectorAll('input:not([type="checkbox"]):not([aria-hidden="true"]), select')) {
          expect(control).toHaveClass('h-8')
          expect(control.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        }
      }
      fireEvent.change(frequency, { target: { value: 'specificDays' } })
      const days = screen.getByRole('group', { name: 'Specific days of week' })
      const runTime = screen.getByLabelText<HTMLInputElement>('Run time')
      expect(days.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(runTime.labels?.[0]).toHaveTextContent('Run time')
      expect(prompt.labels?.[0]).not.toHaveClass('sr-only')
      expect(prompt).toBeRequired()
      expect(prompt).toHaveAccessibleDescription(/Bypass mode grants full system access.*select a folder/)
      expect(screen.getByRole('note')).toHaveTextContent(/Bypass mode grants full system access/)
    })

    it('distinguishes pending, failed and confirmed channel readiness without dropping the selection', async () => {
      let fail!: (error: Error) => void
      const capabilities = vi.spyOn(tasksApi, 'notificationCapabilities')
        .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
        .mockResolvedValueOnce({ channels: { desktop: true, feishu: true, telegram: false } })
      useSessionStore.setState({ activeSessionId: 'chat' })
      renderModal()
      const submit = fillCreateForm()
      fireEvent.click(screen.getByRole('checkbox', { name: /Push notification on completion/ }))
      expect(screen.queryAllByText('Not configured')).toHaveLength(0)
      expect(screen.getByRole('status')).toHaveTextContent(translate('en', 'common.loading'))
      expect(screen.getByRole('checkbox', { name: /Feishu/ })).toBeDisabled()
      expect(screen.getByRole('checkbox', { name: 'Desktop' })).toBeChecked()
      await act(async () => { fail(new Error('offline')) })
      expect(screen.queryAllByText('Not configured')).toHaveLength(0)
      expect(screen.getByRole('alert')).toHaveTextContent(translate('en', 'newTask.notifyChannelsLoadFailed'))
      expect(screen.getByRole('checkbox', { name: /Telegram/ })).toBeDisabled()
      expect(submit).toBeEnabled()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
      expect(capabilities).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('checkbox', { name: /Feishu/ })).toBeEnabled()
      expect(screen.getByRole('checkbox', { name: /Telegram.*Not configured/ })).toBeDisabled()
      expect(screen.getByRole('checkbox', { name: 'Desktop' })).toBeChecked()
    })

    it('keeps the named run time when switching between frequency types', () => {
      renderModal()
      const time = screen.getByLabelText('Run time')
      expect(time).toHaveValue('09:00')
      expect(time).toHaveAttribute('type', 'time')
      fireEvent.change(time, { target: { value: '17:45' } })
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'everyNHours' } })
      expect(screen.queryByLabelText('Run time')).toBeNull()
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'weekdays' } })
      expect(screen.getByLabelText('Run time')).toHaveValue('17:45')
    })

    it('announces an invalid custom cron instead of only printing it', () => {
      renderModal()
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'customCron' } })

      const cronField = screen.getByLabelText('Custom cron expression')
      fireEvent.change(cronField, { target: { value: 'not a cron' } })

      expect(screen.getAllByRole('alert').some(alert => alert.textContent?.includes('Invalid cron expression'))).toBe(true)
      expect(cronField).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByRole('button', { name: 'Create task' })).toBeDisabled()
    })
  })
})

describe('scheduled tasks in the Android workspace', () => {
  const root = '/phone/project'
  const project = root + '/Notes'
  const provider = {
    id: 'phone-provider', name: 'Saved', presetId: 'custom', apiKey: '', hasApiKey: true,
    baseUrl: 'https://api.example.com', apiFormat: 'anthropic' as const,
    models: { main: 'saved-model', haiku: '', sonnet: '', opus: '' },
  }

  function setup(local = true) {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (local) workspace.projectRoot = root
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const get = vi.spyOn(api, 'get').mockResolvedValue({ channels: { desktop: true, feishu: true, telegram: false } })
    const fetchConfig = vi.fn(async () => {})
    const createTask = vi.fn(async (_task: unknown) => {})
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useAdapterStore.setState({ fetchConfig, config: {} })
    useTaskStore.setState({ createTask, updateTask })
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({ providers: [provider], activeId: provider.id })
    useSessionStore.setState({ sessions: [project, project, '/other', root + '/Gone'].map((workDir, i) => ({
      id: String(i), title: 'Session ' + i, workDir, workDirExists: i !== 3,
      projectPath: workDir, createdAt: '', modifiedAt: '', messageCount: 0,
    })) })
    return { createTask, updateTask, get, fetchConfig }
  }

  function fillTask() {
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Review' } })
    fireEvent.change(screen.getByLabelText(translate('en', 'scheduledChat.prompt')), { target: { value: 'Review notes' } })
  }

  it('opens the same localized phone editor from both 44px page actions and returns focus', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    setup()
    useSettingsStore.setState({ locale: 'zh' })
    useTaskStore.setState({ fetchTasks: vi.fn(async () => {}), tasks: [], loaded: true })
    await act(async () => { render(<ScheduledTasks />) })
    const triggers = screen.getAllByRole('button', { name: translate('zh', 'tasks.newTask') })
    expect(triggers).toHaveLength(2)
    for (const trigger of triggers) {
      expect(trigger).toHaveClass('min-h-11')
      trigger.focus()
      fireEvent.click(trigger)
      const dialog = screen.getByRole('dialog', { name: translate('zh', 'newTask.title') })
      const close = within(dialog).getByRole('button', { name: translate('zh', 'common.close') })
      expect(dialog).toHaveAttribute('aria-modal', 'true')
      expect(dialog).toHaveClass('[&>div:first-child_button]:min-h-11', '[&>div:first-child_button]:min-w-11')
      for (const key of ['common.cancel', 'newTask.create'] as const) {
        expect(within(dialog).getByRole('button', { name: translate('zh', key) })).toHaveClass('min-h-11')
      }
      fireEvent.click(close)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(trigger).toHaveFocus()
    }
  })

  it('fits the phone schedule fields and weekday targets across all frequency changes', () => {
    vi.stubEnv('MODE', 'phone-workspace')
    setup()
    render(<NewTaskModal open onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('combobox', { name: 'Time zone' })).toHaveClass('h-11')
    expect(within(dialog).getByRole('button', { name: 'Choose a time zone' })).toHaveClass('h-11', 'w-11')
    const frequency = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Frequency' })
    for (const option of frequency.options) {
      fireEvent.change(frequency, { target: { value: option.value } })
      for (const control of dialog.querySelectorAll('input:not([aria-hidden="true"]), select')) {
        expect(control).toHaveClass('h-11')
      }
    }
    fireEvent.change(frequency, { target: { value: 'specificDays' } })
    const days = screen.getByRole('group', { name: 'Specific days of week' })
    const buttons = within(days).getAllByRole('button')
    expect(buttons).toHaveLength(7)
    for (const button of buttons) expect(button).toHaveClass('size-11')
    fireEvent.click(buttons[1]!)
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(buttons[0]!)
    fireEvent.click(buttons[1]!)
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true')
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('keeps touch weekdays distinct in forced colors in %s', locale => {
    vi.stubEnv('MODE', 'phone-workspace')
    setup()
    useSettingsStore.setState({ locale })
    render(<NewTaskModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(translate(locale, 'newTask.frequency')), { target: { value: 'specificDays' } })
    const days = screen.getByRole('group', { name: translate(locale, 'newTask.specificDays') })
    const buttons = within(days).getAllByRole('button')
    const labels = ['newTask.dayMon', 'newTask.dayTue', 'newTask.dayWed', 'newTask.dayThu',
      'newTask.dayFri', 'newTask.daySat', 'newTask.daySun'] as const
    expect(buttons.map(button => button.textContent)).toEqual(labels.map(key => translate(locale, key)))
    expect(days).toHaveClass('grid-cols-4', 'min-[352px]:flex-wrap')
    for (const button of buttons) {
      expect(button).toHaveClass('size-11', 'focus-visible:outline-hidden')
      expect(button.className).not.toContain('transition-')
    }
    const monday = buttons[0]!
    const sunday = buttons[6]!
    expect(monday).toHaveClass('forced-colors:underline')
    expect(sunday).not.toHaveClass('forced-colors:underline')
    fireEvent.click(sunday)
    expect(within(days).getAllByRole('button', { pressed: true })).toEqual([monday, sunday])
    fireEvent.click(monday)
    expect(monday).not.toHaveClass('forced-colors:underline')
    expect(sunday).toHaveClass('forced-colors:underline')
  })

  it('keeps a focused phone field and the actions reachable when the keyboard pans and shrinks', () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const viewport = Object.assign(new EventTarget(), { width: 360, height: 800, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    setup()
    const view = render(<NewTaskModal open onClose={vi.fn()} />)
    const panel = screen.getByRole('dialog')
    const zone = screen.getByLabelText(translate('en', 'scheduledChat.zone'))
    const body = zone.closest<HTMLElement>('.overflow-y-auto')!
    const create = screen.getByRole('button', { name: 'Create task' })
    const footer = create.closest('footer')!
    expect(body).toHaveClass('overscroll-contain')
    expect(body).toContainElement(footer)
    expect(footer.style.position).toBe('sticky')
    zone.focus()
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 110, 360, 154))
    vi.spyOn(zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 275, 328, 44))
    Object.assign(viewport, { offsetTop: 32, height: 360 })
    viewport.dispatchEvent(new Event('resize'))
    expect(panel.style.bottom).toBe('calc(100% - 392px)')
    expect(body.scrollTop).toBeGreaterThanOrEqual(55)
    expect(zone).toHaveFocus()
    Object.assign(viewport, { offsetTop: 48, height: 208 })
    viewport.dispatchEvent(new Event('scroll'))
    expect(panel.style.bottom).toBe('calc(100% - 256px)')
    expect(footer.style.position).toBe('static')
    expect(body).toContainElement(create)
    expect(zone).toHaveFocus()
    view.unmount()
    viewport.offsetTop = 0
    viewport.dispatchEvent(new Event('resize'))
    expect(panel.style.bottom).toBe('calc(100% - 256px)')
  })

  it('keeps a failed phone edit reachable with its draft and retry actions', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const { updateTask } = setup()
    updateTask.mockRejectedValueOnce(new Error('Edit conflict'))
    const task = {
      id: '1234abcd', revision: 3, enabled: true, createdAt: 1, name: 'Review',
      prompt: 'Review notes', cron: '0 9 * * *', execution: { kind: 'new-session' as const },
    }
    useTaskStore.setState({ tasks: [task], editorTaskId: task.id, fetchTasks: vi.fn(async () => {}) })
    await act(async () => { render(<TaskEditorHost />) })
    expect(screen.getByRole('dialog', { name: 'Edit scheduled task' })).toBeVisible()
    const save = screen.getByRole('button', { name: 'Save changes' })
    expect(save).toHaveClass('min-h-11')
    expect(screen.getByRole('button', { name: 'Pause' })).toHaveClass('min-h-11')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Updated review' } })
    fireEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveFocus()
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Updated review')
    expect(save).toBeEnabled()
    save.focus()
    expect(save).toHaveAccessibleDescription('Edit conflict')
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updateTask).toHaveBeenCalledTimes(2)
  })

  it('keeps the phone editor accessible while retrying an unavailable task', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    setup()
    const fetchTasks = vi.fn(async () => {})
    useTaskStore.setState({ editorTaskId: 'gone', tasks: [], loaded: true, fetchTasks, error: 'Offline' })
    await act(async () => { render(<TaskEditorHost />) })
    const dialog = screen.getByRole('dialog', { name: 'Edit scheduled task' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    expect(fetchTasks).toHaveBeenCalledTimes(2)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(dialog).not.toBeInTheDocument()
  })

  it('keeps Tab inside the narrow paired editor and Escape inside its model sheet', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    setup(false)
    const close = vi.fn()
    await act(async () => { render(<NewTaskModal open onClose={close} />) })
    const dialog = screen.getByRole('dialog', { name: 'New scheduled task' })
    const first = within(dialog).getByRole('button', { name: 'Close' })
    const last = within(dialog).getByRole('button', { name: 'Cancel' })
    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()
    const notify = screen.getByRole('checkbox', { name: /Push notification/ })
    await act(async () => { fireEvent.click(notify) })
    expect(screen.getByRole('combobox', { name: 'Notifications' })).toHaveClass('h-11')
    for (const control of screen.getAllByRole('checkbox')) expect(control.closest('label')).toHaveClass('min-h-11')
    const picker = screen.getByRole('button', { name: /saved-model/i })
    picker.focus()
    await act(async () => { fireEvent.click(picker) })
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(close).not.toHaveBeenCalled()
    expect(picker).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('creates a phone task with the visible saved model and an existing private project', async () => {
    const { createTask, fetchConfig, get } = setup()
    render(<NewTaskModal open onClose={vi.fn()} />)
    expect(screen.getByText(/foreground/i)).toBeInTheDocument()
    expect(screen.queryByText(/Full permissions|Push notification on completion/i)).toBeNull()
    const picker = screen.getByLabelText('Project on this phone')
    expect(picker).toHaveValue(root)
    expect(Array.from((picker as HTMLSelectElement).options, option => option.value)).toEqual([root, project])
    fireEvent.change(picker, { target: { value: project } })
    fillTask()
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledOnce())
    const input = createTask.mock.calls[0]![0]
    expect(input).toMatchObject({
      execution: { kind: 'new-session' }, folderPath: project, model: 'saved-model', providerId: provider.id,
      notificationPolicy: 'none', schedule: { kind: 'cron', expression: '0 9 * * *' }, enabled: true,
    })
    for (const key of ['permissionMode', 'useWorktree', 'notification']) expect(input).not.toHaveProperty(key)
    expect(fetchConfig).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('requires credentials for new sessions but allows a phone task to inherit an existing session', async () => {
    const { createTask } = setup()
    const incomplete = { ...provider, hasApiKey: false }
    useProviderStore.setState({ providers: [incomplete] })
    render(<NewTaskModal open onClose={vi.fn()} />)
    fillTask()
    const create = screen.getByRole('button', { name: 'Create task' })
    expect(create).toBeDisabled()
    const model = screen.getByRole('button', { name: 'Model Configuration' })
    expect(model).toBeInTheDocument()
    model.focus()
    expect(model).toHaveFocus()
    const error = translate('en', 'mobile.workspace.taskModel')
    expect(screen.getByRole('alert')).toHaveTextContent(error)
    expect(model).toHaveAccessibleDescription(error)
    expect(create).toHaveAccessibleDescription(error)
    const group = screen.getByRole('group', { name: translate('en', 'scheduledChat.newChat') })
    expect(group).toContainElement(model)
    expect(group).toHaveAccessibleDescription(error)
    const execution = screen.getByLabelText('Execution')
    expect(execution).toHaveAccessibleDescription(error)
    fireEvent.change(execution, { target: { value: 'session' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(execution).not.toHaveAttribute('aria-describedby')
    expect(create).not.toHaveAttribute('aria-describedby')
    fireEvent.change(screen.getByLabelText('Run in'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledOnce())
    const input = createTask.mock.calls[0]![0]
    expect(input).toMatchObject({ execution: { kind: 'session', targetSessionId: '0' }, notificationPolicy: 'none' })
    for (const key of ['providerId', 'model', 'folderPath', 'permissionMode', 'notification']) expect(input).not.toHaveProperty(key)
  })

  it.each(['new-session', 'session'] as const)('edits a phone %s schedule without rebinding the task', async kind => {
    const { updateTask } = setup()
    render(<NewTaskModal open onClose={vi.fn()} editTask={{
      id: '1234abcd', revision: 3, enabled: true, createdAt: 1, name: 'Review', prompt: 'Review notes',
      cron: '0 9 * * *', schedule: { kind: 'cron', timeZone: 'UTC', expression: '0 9 * * *' },
      execution: kind === 'session' ? { kind, targetSessionId: '0' } : { kind },
      folderPath: project, providerId: 'removed-provider', model: 'original-model',
    }} />)
    expect(screen.getByLabelText('Execution')).toBeDisabled()
    if (kind === 'session') expect(screen.getByLabelText('Run in')).toBeDisabled()
    else expect(screen.getByText('original-model')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Revised' } })
    fireEvent.change(screen.getByLabelText(translate('en', 'newTask.time')), { target: { value: '10:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    expect(updateTask).toHaveBeenCalledWith('1234abcd', {
      revision: 3, name: 'Revised', description: '', prompt: 'Review notes', cron: '30 10 * * *', recurring: true,
      schedule: { kind: 'cron', expression: '30 10 * * *', timeZone: 'UTC' },
    })
  })

  it('keeps the conversion above the touch editor and returns focus to Save on Escape', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const { updateTask } = setup()
    const onClose = vi.fn()
    render(<NewTaskModal open onClose={onClose} editTask={{
      id: 'task', name: 'Check', prompt: 'Check', createdAt: 1, cron: '0 9 * * *',
      execution: { kind: 'session', targetSessionId: '0' }, recurring: false,
    }} />)
    const setZone = screen.getByRole('button', { name: 'Set time zone' })
    expect(setZone).toHaveClass('min-h-11')
    fireEvent.click(setZone)
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'Asia/Tokyo' } })
    const save = screen.getByRole('button', { name: 'Save changes' })
    save.focus()
    fireEvent.click(save)
    const dialog = screen.getByRole('dialog', { name: 'Review schedule' })
    expect(dialog).toHaveAttribute('data-mobile-sheet')
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toHaveClass('min-h-11')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(save).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
    expect(updateTask).not.toHaveBeenCalled()
    fireEvent.click(save)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm' })) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith('task', {
      name: 'Check', description: '', prompt: 'Check', revision: 1, recurring: true,
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
    })
  })

  it('uses notification readiness from the paired computer without reading adapter credentials', async () => {
    const { get, fetchConfig } = setup(false)
    await act(async () => { render(<NewTaskModal open onClose={vi.fn()} />) })
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: /Push notification on completion/ })) })
    expect(get.mock.calls.map(([path]) => path)).toContain('/api/scheduled-tasks/notification-capabilities')
    expect(fetchConfig).not.toHaveBeenCalled()
    expect(screen.getByRole('checkbox', { name: /Feishu/ })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: /Telegram/ })).toBeDisabled()
  })
})

describe('conversation schedules', () => {
  function inheritedNewChatTask() {
    useSettingsStore.setState({ locale: 'en' })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    useSessionStore.setState({
      activeSessionId: 'other',
      sessions: ['source', 'other'].map(id => ({
        id, title: id, createdAt: '', modifiedAt: '', messageCount: 0,
        projectPath: `/workspace/${id}`, projectRoot: `/workspace/${id}`, workDir: `/workspace/${id}`, workDirExists: true,
      })),
    })
    return {
      id: 'task', name: 'Check', prompt: 'Check source repo', cron: '0 9 * * *',
      enabled: true, createdAt: 1, revision: 1, sourceSessionId: 'source',
      execution: { kind: 'new-session' as const },
      schedule: { kind: 'cron' as const, expression: '0 9 * * *', timeZone: 'UTC' },
    }
  }

  it.each(['Pause', 'Resume'])('allows %s on an untouched legacy task without a name', async action => {
    useSettingsStore.setState({ locale: 'en' })
    const task = {
      id: 'legacy', cron: '0 9 * * *', prompt: 'Check the build',
      createdAt: 1, revision: 3, enabled: action === 'Pause',
    }
    vi.spyOn(api, 'get').mockResolvedValue({ tasks: [task] })
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ editorTaskId: task.id, updateTask })
    render(<TaskEditorHost />)
    const toggle = await screen.findByRole('button', { name: action })
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(toggle).toBeEnabled()
    const name = screen.getByLabelText(/^Name/)
    fireEvent.change(name, { target: { value: 'Has edits' } })
    expect(toggle).toBeDisabled()
    fireEvent.change(name, { target: { value: '' } })
    await act(async () => { fireEvent.click(toggle) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: !task.enabled, revision: 3 })
  })

  it.each(['Pause', 'Resume'])('protects an edited draft from %s until the edits are reverted', async action => {
    const task = { ...inheritedNewChatTask(), enabled: action === 'Pause' }
    const onClose = vi.fn()
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={onClose} editTask={task} />)
    const toggle = screen.getByRole('button', { name: action })
    const name = screen.getByLabelText(/^Name/)
    const prompt = screen.getByLabelText('Task instructions')
    expect(toggle).toBeEnabled()
    fireEvent.change(name, { target: { value: 'Keep this name' } })
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAccessibleDescription(translate('en', 'newTask.saveBeforeToggle'))
    expect(screen.getByText(translate('en', 'newTask.saveBeforeToggle'))).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    fireEvent.change(prompt, { target: { value: 'Keep this prompt' } })
    fireEvent.change(name, { target: { value: task.name } })
    expect(toggle).toBeDisabled()
    expect(prompt).toHaveValue('Keep this prompt')
    expect(onClose).not.toHaveBeenCalled()
    expect(updateTask).not.toHaveBeenCalled()
    fireEvent.change(prompt, { target: { value: task.prompt } })
    expect(toggle).toBeEnabled()
    expect(toggle).not.toHaveAttribute('aria-describedby')
    await act(async () => { fireEvent.click(toggle) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { enabled: !task.enabled, revision: task.revision })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('guards unsaved timing, execution, description and notification changes separately', async () => {
    const task = inheritedNewChatTask()
    vi.spyOn(tasksApi, 'notificationCapabilities').mockResolvedValue({ channels: { desktop: true, feishu: true, telegram: false } })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    const pause = screen.getByRole('button', { name: 'Pause' })
    for (const [label, value] of [
      ['Run time', ''], ['Time zone', 'Asia/Tokyo'], ['Frequency', 'once'],
      ['Execution', 'session'], ['Description', 'Needs review'],
    ] as const) {
      const control = screen.getByLabelText<HTMLInputElement | HTMLSelectElement>(label)
      const previous = control.value
      fireEvent.change(control, { target: { value } })
      expect(pause).toBeDisabled()
      fireEvent.change(control, { target: { value: previous } })
      expect(pause).toBeEnabled()
    }
    const notify = screen.getByRole('checkbox', { name: /Push notification/ })
    await act(async () => { fireEvent.click(notify) })
    expect(pause).toBeDisabled()
    fireEvent.click(notify)
    expect(pause).toBeEnabled()
  })

  it.each(['Pause', 'Resume', 'Save changes'])('shows a pending %s only on the requested action', async action => {
    const task = { ...inheritedNewChatTask(), enabled: action !== 'Resume' }
    let fail!: (error: Error) => void
    const updateTask = vi.fn(() => new Promise<void>((_, reject) => { fail = reject }))
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    const requested = screen.getByRole('button', { name: action })
    const other = screen.getByRole('button', { name: action === 'Save changes' ? 'Pause' : 'Save changes' })
    fireEvent.click(requested)
    expect(requested).toHaveAttribute('aria-busy', 'true')
    expect(requested).toBeDisabled()
    expect(other).toBeDisabled()
    expect(other).not.toHaveAttribute('aria-busy')
    expect(screen.getByLabelText(/^Name/)).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Choose a time zone' })).toBeDisabled()
    await act(async () => { fail(new Error('offline')) })
    expect(screen.getByRole('alert')).toHaveTextContent('offline')
    expect(requested).not.toHaveAttribute('aria-busy')
    expect(requested).toBeEnabled()
    requested.focus()
    expect(requested).toHaveAccessibleDescription('offline')
    expect(other).not.toHaveAccessibleDescription()
    expect(other).toBeEnabled()
    expect(screen.getByLabelText(/^Name/)).toBeEnabled()
  })

  it('uses the explicit paused state when an older snapshot omits enabled', async () => {
    const task = { ...inheritedNewChatTask(), enabled: undefined, scheduleState: 'paused' as const }
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ tasks: [task], updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume' })) })
    expect(updateTask).toHaveBeenCalledWith(task.id, { enabled: true, revision: 1 })
  })

  it.each(['Save changes', 'Pause', 'Resume'])('keeps %s bound to the draft until the user loads the updated target', async action => {
    const task = { ...inheritedNewChatTask(), enabled: action !== 'Resume' }
    const changed = {
      ...task, name: 'Different target', revision: 2,
      execution: { kind: 'session' as const, targetSessionId: 'other' },
    }
    const update = vi.spyOn(tasksApi, 'update').mockResolvedValue({ task: { ...changed, revision: 3 } })
    useTaskStore.setState({ tasks: [task], editorTaskId: task.id, fetchTasks: vi.fn(async () => {}) })
    render(<TaskEditorHost />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'My draft' } })
    act(() => useTaskStore.setState({ tasks: [changed] }))
    const button = () => screen.getByRole('button', { name: action })
    fireEvent.click(button())
    expect(update).not.toHaveBeenCalled()
    expect(button()).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('Task changed')
    expect(screen.getByLabelText(/^Name/)).toHaveValue('My draft')
    expect(screen.getByLabelText('Execution')).toHaveValue('new-session')

    const reload = screen.getByRole('button', { name: 'Discard draft and reload' })
    reload.focus()
    expect(reload).toHaveAccessibleDescription(translate('en', 'scheduledChat.changed'))
    fireEvent.click(reload)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Different target')
    expect(screen.getByLabelText('Execution')).toHaveValue('session')
    expect(screen.getByLabelText('Run in')).toHaveValue('other')
    await act(async () => { fireEvent.click(button()) })
    expect(update).toHaveBeenCalledOnce()
    expect(update).toHaveBeenCalledWith('task', expect.objectContaining({
      revision: 2, ...(action === 'Save changes' ? { name: 'Different target' } : { enabled: !task.enabled }),
    }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['Pause', 'Save changes'])('guards a legacy revision on %s, refreshes after conflict and never retries automatically', async action => {
    const task = { ...inheritedNewChatTask(), revision: undefined }
    const changed = { ...task, name: 'Already updated', revision: 2, enabled: false }
    vi.spyOn(tasksApi, 'list').mockResolvedValueOnce({ tasks: [task] }).mockResolvedValue({ tasks: [changed] })
    const update = vi.spyOn(api, 'put').mockRejectedValue(new ApiError(409, { message: 'revision conflict' }))
    useTaskStore.setState({ tasks: [task], editorTaskId: task.id })
    render(<TaskEditorHost />)
    const draftName = action === 'Pause' ? task.name : 'Keep me'
    if (action === 'Save changes') fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: draftName } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: action })) })
    expect(update).toHaveBeenCalledWith('/api/scheduled-tasks/task', action === 'Pause'
      ? { enabled: false, expectedRevision: 1 }
      : expect.objectContaining({ name: draftName, expectedRevision: 1 }))
    expect(update).toHaveBeenCalledOnce()
    expect(screen.getByLabelText(/^Name/)).toHaveValue(draftName)
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    const reload = screen.getByRole('button', { name: 'Discard draft and reload' })
    expect(reload).toHaveAccessibleDescription(translate('en', 'scheduledChat.changed'))
    fireEvent.click(reload)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Already updated')
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled()
    expect(update).toHaveBeenCalledOnce()
  })

  it('rejects a changed target even if the previous writer supplied no revision', () => {
    const task = { ...inheritedNewChatTask(), revision: undefined }
    const props = { open: true, onClose: vi.fn() }
    const { rerender } = render(<NewTaskModal {...props} editTask={task} />)
    rerender(<NewTaskModal {...props} editTask={{ ...task, execution: { kind: 'session', targetSessionId: 'other' } }} />)
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    rerender(<NewTaskModal {...props} editTask={{ ...task, id: 'new-id', name: 'New task' }} />)
    expect(screen.getByLabelText(/^Name/)).toHaveValue('New task')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
  })

  it.each(['Save changes', 'Pause', 'Resume'])('keeps a reopened task draft after a late %s receipt', async action => {
    const task = { ...inheritedNewChatTask(), enabled: action !== 'Resume', execution: { kind: 'session' as const, targetSessionId: 'source' } }
    const saved = { ...task, revision: 2, ...(action === 'Save changes' ? { name: 'First edit' } : { enabled: !task.enabled }) }
    let finish!: (value: { task: typeof saved }) => void
    const saving = new Promise<{ task: typeof saved }>(resolve => { finish = resolve })
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ tasks: [task] })
    const update = vi.spyOn(tasksApi, 'update').mockReturnValue(saving)
    useTaskStore.setState({ tasks: [task], editorTaskId: task.id })
    render(<TaskEditorHost />)
    const rename = (value: string) => fireEvent.change(screen.getByLabelText(/^Name/), { target: { value } })
    if (action === 'Save changes') rename('First edit')
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(update).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await act(async () => { useTaskStore.getState().openTaskEditor(task.id) })
    rename('New unsaved draft')
    await act(async () => { finish({ task: saved }) })

    expect(useTaskStore.getState().tasks[0]).toEqual(saved)
    expect(useTaskStore.getState().editorTaskId).toBe(task.id)
    expect(screen.getByLabelText(/^Name/)).toHaveValue('New unsaved draft')
    expect(update).toHaveBeenCalledOnce()
  })

  it.each([
    ['default', 'Ask permissions'],
    ['plan', 'Plan mode'],
    ['acceptEdits', 'Auto accept'],
    ['bypassPermissions', 'Full permissions (fixed)'],
    ['future-mode', 'future-mode'],
    [undefined, 'Use default permissions'],
  ] as const)('keeps standalone permissions (%s) and notification policy on rename', async (permissionMode, label) => {
    const task = {
      ...inheritedNewChatTask(), sourceSessionId: undefined, folderPath: '/workspace/source',
      permissionMode, notificationPolicy: 'important' as const,
    }
    const update = vi.spyOn(api, 'put').mockResolvedValue({ task: { ...task, revision: 2 } })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Rename only' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(update).toHaveBeenCalledOnce()
    const [path, body] = update.mock.calls[0]!
    expect(path).toBe('/api/scheduled-tasks/task')
    expect(body).toMatchObject({ name: 'Rename only', expectedRevision: 1 })
    for (const field of ['permissionMode', 'notification', 'notificationPolicy']) expect(body).not.toHaveProperty(field)
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(!!screen.queryByText(/Bypass mode grants/)).toBe(permissionMode === 'bypassPermissions')
  })

  it('sends explicit notification changes when editing a task', async () => {
    const task = inheritedNewChatTask()
    vi.spyOn(tasksApi, 'notificationCapabilities').mockResolvedValue({ channels: { desktop: true, feishu: false, telegram: false } })
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Push notification on completion/ }))
    fireEvent.change(screen.getByLabelText('Notifications'), { target: { value: 'failed' } })
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask).toHaveBeenCalledWith('task', expect.objectContaining({
      notification: { enabled: true, channels: ['desktop'] }, notificationPolicy: 'failed',
    }))
  })

  it.each([true, false])('keeps workspace and model inheritance when renamed from another chat (source loaded: %s)', async sourceLoaded => {
    const task = inheritedNewChatTask()
    if (!sourceLoaded) useSessionStore.setState(state => ({ sessions: state.sessions.filter(session => session.id !== 'source') }))
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Rename only' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    expect(updateTask.mock.calls[0]![1]).toMatchObject({ name: 'Rename only', revision: 1 })
    for (const field of ['folderPath', 'model', 'providerId', 'permissionMode']) expect(updateTask.mock.calls[0]![1]).not.toHaveProperty(field)
    expect(screen.getByText('Use source chat permissions')).toBeInTheDocument()
    expect(screen.queryByText(/Bypass mode grants/)).toBeNull()
  })

  it('snapshots the visible runtime when converting a source-less session task to a new chat', async () => {
    const inherited = inheritedNewChatTask()
    const { sourceSessionId: _sourceSessionId, ...task } = inherited
    useSettingsStore.setState({ currentModel: { id: 'visible-model', name: 'visible-model', description: '', context: '' }, activeProviderName: 'Provider A' })
    useProviderStore.setState({ providers: [{ id: 'provider-a', presetId: 'custom', name: 'Provider A', apiKey: 'fixture', baseUrl: 'https://api.example.com', apiFormat: 'anthropic', models: { main: 'visible-model', haiku: '', sonnet: '', opus: '' } }], activeId: 'provider-a', hasLoadedProviders: true, isLoading: true })
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={{ ...task, execution: { kind: 'session', targetSessionId: 'source' } }} />)
    fireEvent.change(screen.getByLabelText('Execution'), { target: { value: 'new-session' } })
    expect(screen.getByRole('button', { name: /visible-model/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    expect(updateTask.mock.calls[0]![1]).toMatchObject({
      execution: { kind: 'new-session' }, folderPath: '/workspace/other', model: 'visible-model', providerId: 'provider-a',
      permissionMode: 'bypassPermissions',
    })
  })

  it('saves an explicit workspace override while leaving an inherited model unchanged', async () => {
    const task = inheritedNewChatTask()
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    setCachedRecentProjects([{
      projectPath: '/workspace/selected', realPath: '/workspace/selected', projectName: 'Selected project',
      isGit: false, repoName: null, branch: null, modifiedAt: '', sessionCount: 0,
    }])
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    fireEvent.click(screen.getByRole('button', { name: 'source' }))
    fireEvent.click(await screen.findByRole('option', { name: /Selected project/ }))
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    expect(updateTask.mock.calls[0]![1]).toMatchObject({ folderPath: '/workspace/selected' })
    for (const field of ['model', 'providerId']) expect(updateTask.mock.calls[0]![1]).not.toHaveProperty(field)
  })

  it('saves a one-shot in the selected zone without overriding the target chat runtime', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={{
      id: 'task', name: 'Check build', prompt: 'Check build', description: '', cron: '0 9 * * *',
      enabled: true, createdAt: 1, revision: 7,
      execution: { kind: 'session', targetSessionId: 'chat' },
      schedule: { kind: 'once', runAt: '2035-10-26T01:00:00.000Z', timeZone: 'Asia/Shanghai' },
      model: 'legacy-model', providerId: 'legacy-provider', permissionMode: 'bypassPermissions',
    }} />)
    expect(screen.getByLabelText('Date and time')).toHaveValue('2035-10-26T09:00')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Date and time'), { target: { value: '2035-10-26T10:00' } })
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    const payload = updateTask.mock.calls[0]![1]
    expect(payload).toMatchObject({ revision: 7, recurring: false, execution: { kind: 'session', targetSessionId: 'chat' }, schedule: { kind: 'once', runAt: '2035-10-26T02:00:00.000Z', timeZone: 'Asia/Shanghai' } })
    for (const key of ['model', 'providerId', 'permissionMode', 'folderPath']) expect(payload).not.toHaveProperty(key)
  })

  it.each([
    { cron: '00 09 * * *', legacy: true },
    { cron: '00 09 * * *', legacy: false },
    { cron: '0 9 * * 5,1', legacy: false },
    { cron: '0 9 * * 7,1', legacy: false },
    { cron: '0 9 * * 0,7', legacy: false },
    { cron: '0 9 * * 0,7', legacy: true },
    { cron: '0 9 * * 1,1', legacy: false },
  ])('preserves the scheduling anchor when renaming $cron (legacy: $legacy)', async ({ cron, legacy }) => {
    const task = {
      ...inheritedNewChatTask(), cron,
      execution: legacy ? undefined : { kind: 'new-session' as const },
      schedule: legacy ? undefined : { kind: 'cron' as const, expression: cron, timeZone: 'UTC' },
      recurring: !legacy, lastFiredAt: '2026-01-01T09:00:00Z',
    }
    const updateTask = vi.fn(async (_id: string, _patch: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Renamed' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    const patch = updateTask.mock.calls[0]![1]
    expect(patch).toMatchObject({ name: 'Renamed', revision: 1 })
    for (const field of ['cron', 'schedule', 'recurring']) expect(patch).not.toHaveProperty(field)
  })

  it('uses the authoritative expression over an old cron mirror and only submits changed timing', async () => {
    const task = { ...inheritedNewChatTask(), cron: '0 18 * * *' }
    const updateTask = vi.fn(async (_id: string, _patch: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    const time = screen.getByLabelText('Run time')
    expect(time).toHaveValue('09:00')
    fireEvent.change(time, { target: { value: '10:15' } })
    fireEvent.change(time, { target: { value: '09:00' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask.mock.calls[0]![1]).not.toHaveProperty('schedule')
    expect(updateTask.mock.calls[0]![1]).not.toHaveProperty('cron')
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'Asia/Tokyo' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask.mock.calls[1]![1]).toMatchObject({
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' }, recurring: true,
    })
  })

  describe('schedule repair and conversion', () => {
    const save = () => screen.getByRole('button', { name: 'Save changes' })
    const review = () => screen.getByRole('dialog', { name: 'Review schedule' })
    const confirm = () => within(review()).getByRole('button', { name: 'Confirm' })
    const change = (label: string | RegExp, value: string) => {
      fireEvent.change(screen.getByLabelText(label), { target: { value } })
    }

    function edit(task: CronTask) {
      const updateTask = vi.fn(async (_id: string, _patch: Partial<CronTask>) => {})
      useTaskStore.setState({ updateTask })
      render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
      return updateTask
    }

    it.each([undefined, '', ['UTC'], 'Mars/Orbit'].map(value => ({ value })))(
      'requires an explicit repair of saved time zone $value', async ({ value }) => {
        const task = inheritedNewChatTask()
        Object.assign(task.schedule, { timeZone: value })
        const update = edit(task)
        const zone = screen.getByLabelText('Time zone')
        change(/^Name/, 'Review')
        expect(save()).toBeDisabled()
        expect(zone).toHaveValue(typeof value === 'string' ? value : '')
        expect(zone).toHaveAccessibleDescription('Invalid time zone')
        expect(screen.getByRole('alert')).toHaveTextContent('Invalid time zone')
        expect(update).not.toHaveBeenCalled()
        change('Time zone', 'Asia/Kathmandu')
        await act(async () => { fireEvent.click(save()) })
        expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
          name: 'Review', schedule: { kind: 'cron', expression: task.cron, timeZone: 'Asia/Kathmandu' },
        }))
      },
    )

    it.each([{ expression: { broken: true } }, { expression: '' }])(
      'requires an explicit replacement for a damaged single cron rule $expression', async ({ expression }) => {
        const task = { ...inheritedNewChatTask(), cronRunsOnce: true as const }
        Object.assign(task.schedule, { expression })
        const update = edit(task)
        const input = screen.getByLabelText('Custom cron expression')
        expect(input).toHaveValue('')
        expect(input).toHaveAttribute('aria-invalid', 'true')
        change(/^Name/, 'Edited')
        expect(save()).toBeDisabled()
        change('Custom cron expression', '15 11 * * *')
        fireEvent.click(save())
        expect(review()).toHaveTextContent('Invalid cron expression')
        expect(review()).not.toHaveTextContent(task.cron)
        expect(review()).toHaveTextContent('15 11 * * *')
        expect(update).not.toHaveBeenCalled()
        await act(async () => { fireEvent.click(confirm()) })
        expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
          recurring: true, schedule: { kind: 'cron', expression: '15 11 * * *', timeZone: 'UTC' },
        }))
      },
    )

    it('searches zones by city and waits for Save after keyboard selection', async () => {
      const user = userEvent.setup()
      const task = inheritedNewChatTask()
      const update = edit(task)
      const zone = screen.getByRole('combobox', { name: 'Time zone' })
      const saveButton = save()
      await user.clear(zone)
      await user.type(zone, 'new york')
      expect(saveButton).toBeDisabled()
      expect(await screen.findByRole('option', { name: 'America/New_York' })).toBeVisible()
      await user.keyboard('{Enter}')
      expect(zone).toHaveValue('America/New_York')
      expect(zone).toHaveFocus()
      expect(saveButton).toBeEnabled()
      expect(update).not.toHaveBeenCalled()
      await user.click(saveButton)
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
        revision: 1, schedule: { kind: 'cron', expression: task.cron, timeZone: 'America/New_York' },
      }))
    })

    it.each(['desktop', 'touch'])('dismisses empty zone suggestions before the %s editor without clearing the draft', async layout => {
      if (layout === 'touch') vi.stubEnv('MODE', 'phone-workspace')
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(<NewTaskModal open onClose={onClose} editTask={inheritedNewChatTask()} />)
      const zone = screen.getByRole('combobox', { name: 'Time zone' })
      await user.clear(zone)
      await user.type(zone, 'Mars/Orbit')
      expect(zone).toHaveAttribute('aria-expanded', 'true')
      expect(await screen.findByText(translate('en', 'scheduledChat.zoneManual'))).toBeVisible()
      await user.keyboard('{Escape}')
      expect(onClose).not.toHaveBeenCalled()
      expect(zone).toHaveAttribute('aria-expanded', 'false')
      expect(zone).toHaveValue('Mars/Orbit')
      expect(zone).toHaveAccessibleDescription('Invalid time zone')
      expect(save()).toBeDisabled()
      await user.keyboard('{Escape}')
      expect(onClose).toHaveBeenCalledOnce()
      expect(zone).toHaveValue('Mars/Orbit')
    })

    it('repairs a zone without moving the second occurrence of an overlapping minute', async () => {
      const runAt = '2030-11-03T01:30:34.567-05:00'
      const task = {
        ...inheritedNewChatTask(), cron: '', enabled: false,
        schedule: { kind: 'once' as const, timeZone: '', runAt },
      }
      const update = edit(task)
      const date = screen.getByLabelText('Date and time')
      expect(date).toHaveValue('')
      expect(save()).toBeDisabled()
      change('Time zone', 'UTC')
      expect(date).toHaveValue('2030-11-03T06:30')
      change('Time zone', 'America/New_York')
      expect(date).toHaveValue('2030-11-03T01:30')
      await act(async () => { fireEvent.click(save()) })
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
        revision: 1, recurring: false, schedule: { kind: 'once', runAt, timeZone: 'America/New_York' },
      }))
      expect(update.mock.calls[0]![1]).not.toHaveProperty('enabled')
    })

    it('keeps an explicitly cleared date empty during zone repair and blocks DST gaps', async () => {
      const update = edit({
        ...inheritedNewChatTask(), cron: '',
        schedule: { kind: 'once', timeZone: '', runAt: '2030-03-10T06:30:00Z' },
      })
      change('Time zone', 'UTC')
      change('Date and time', '')
      change('Time zone', 'America/New_York')
      const date = screen.getByLabelText('Date and time')
      expect(date).toHaveValue('')
      expect(save()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
      change('Date and time', '2030-03-10T02:30')
      expect(date).toHaveAccessibleDescription(translate('en', 'scheduledChat.invalidTime'))
      expect(save()).toBeDisabled()
      expect(update).not.toHaveBeenCalled()
      change('Date and time', '2030-03-10T03:30')
      await act(async () => { fireEvent.click(save()) })
      expect(update).toHaveBeenCalledExactlyOnceWith('task', expect.objectContaining({
        schedule: { kind: 'once', timeZone: 'America/New_York', runAt: '2030-03-10T07:30:00.000Z' },
      }))
    })

    it.each(['2030-02-30T09:00Z', 'invalid', '2030-02-28T09:00'])(
      'requires a replacement for a malformed saved date %s', async runAt => {
        const update = edit({
          ...inheritedNewChatTask(), cron: '',
          schedule: { kind: 'once', timeZone: 'UTC', runAt },
        })
        const date = screen.getByLabelText('Date and time')
        expect(date).toHaveValue('')
        expect(date).toHaveAttribute('aria-invalid', 'true')
        expect(date).toHaveAccessibleDescription(screen.getByRole('alert').textContent!)
        expect(save()).toBeDisabled()
        change('Date and time', '2099-02-28T09:00')
        await act(async () => { fireEvent.click(save()) })
        expect(update).toHaveBeenCalledExactlyOnceWith('task', expect.objectContaining({
          schedule: { kind: 'once', runAt: '2099-02-28T09:00:00.000Z', timeZone: 'UTC' },
        }))
      },
    )

    it('leaves nested extensions with the server and sends only editable fields on conversion', async () => {
      const initial = inheritedNewChatTask()
      const task = {
        ...initial, cronRunsOnce: true as const, scheduleAnchorAt: 123,
        execution: { kind: 'session' as const, targetSessionId: 'source', annotation: { saved: true } },
        schedule: { ...initial.schedule, extra: ['stored'] },
        notification: { enabled: false, channels: [], template: 'fixture' },
        review: { branch: 'main', metadata: 'stored' },
      }
      const put = vi.spyOn(api, 'put').mockResolvedValue({ task })
      render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
      change(/^Name/, 'Renamed')
      await act(async () => { fireEvent.click(save()) })
      const rename = put.mock.calls[0]![1]
      expect(rename).toMatchObject({ name: 'Renamed', expectedRevision: 1 })
      for (const key of ['cron', 'schedule', 'recurring', 'execution', 'notification', 'review', 'cronRunsOnce', 'scheduleAnchorAt']) {
        expect(rename).not.toHaveProperty(key)
      }
      change('Frequency', 'once')
      change('Date and time', '2099-02-28T09:00')
      change('Run in', 'other')
      await act(async () => { fireEvent.click(save()) })
      const conversion = put.mock.calls[1]![1]
      expect(conversion).toEqual({
        name: 'Renamed', description: '', prompt: task.prompt, expectedRevision: 1, recurring: false,
        execution: { kind: 'session', targetSessionId: 'other' },
        schedule: { kind: 'once', timeZone: 'UTC', runAt: '2099-02-28T09:00:00.000Z' },
      })
      expect(task.schedule.extra).toEqual(['stored'])
      expect(task.execution.annotation).toEqual({ saved: true })
    })

    it.each([false, undefined])('keeps host cron edits single when recurring is %s', recurring => {
      const task = { ...inheritedNewChatTask(), schedule: undefined, cron: '00 09 * * *', recurring }
      edit(task)
      expect(screen.getByLabelText('Frequency')).toHaveAccessibleDescription(/once at the next match/i)
      expect(screen.getByText('Once · 09:00')).toBeVisible()
      change('Run time', '10:15')
      expect(screen.getByText('Once · 10:15')).toBeVisible()
      expect(screen.queryByText(/Runs daily/)).toBeNull()
      change('Frequency', 'once')
      expect(screen.getByLabelText('Frequency')).not.toHaveAccessibleDescription(/once at the next match/i)
    })

    it.each([
      ['7', null, '0 9 * * 2'],
      ['1,7,1', 'Mon', '0 9 * * 1,2'],
      ['0,07', 'Sun', '0 9 * * 0,2'],
      ['0,7', 'Sun', '0 9 * * 0,2'],
    ])('only selects visible weekdays when replacing device weekday %s', async (days, selected, cron) => {
      const task = { ...inheritedNewChatTask(), cron: '0 9 * * ' + days, schedule: undefined, recurring: true }
      const update = edit(task)
      expect(screen.getByLabelText('Custom cron expression')).toHaveValue(task.cron)
      change('Frequency', 'specificDays')
      const group = screen.getByRole('group', { name: 'Specific days of week' })
      if (selected) {
        const day = within(group).getByRole('button', { name: selected, pressed: true })
        fireEvent.click(day)
        expect(day).toHaveAttribute('aria-pressed', 'true')
      } else {
        expect(within(group).queryAllByRole('button', { pressed: true })).toHaveLength(0)
        expect(save()).toBeDisabled()
        expect(screen.queryByText(/Custom:|Runs every/)).toBeNull()
        expect(group).toHaveAccessibleDescription('Select at least one day.')
      }
      expect(update).not.toHaveBeenCalled()
      fireEvent.click(within(group).getByRole('button', { name: 'Tue', pressed: false }))
      expect(screen.queryByText('Select at least one day.')).toBeNull()
      await act(async () => { fireEvent.click(save()) })
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({ cron, revision: 1 }))
      for (const key of ['schedule', 'recurring']) expect(update.mock.calls[0]![1]).not.toHaveProperty(key)
    })

    it('restores the pending device rule after trying a time zone and a fixed date', async () => {
      const task = { ...inheritedNewChatTask(), schedule: undefined, cron: '00 09 * * *' }
      const update = edit(task)
      change('Run time', '10:15')
      fireEvent.click(screen.getByRole('button', { name: 'Set time zone' }))
      change('Time zone', 'Asia/Tokyo')
      change('Run time', '11:45')
      change('Frequency', 'once')
      fireEvent.click(screen.getByRole('button', { name: 'Use device time' }))
      expect(screen.queryByLabelText('Time zone')).toBeNull()
      expect(screen.getByLabelText('Run time')).toHaveValue('10:15')
      await act(async () => { fireEvent.click(save()) })
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({ cron: '15 10 * * *' }))
      for (const key of ['schedule', 'recurring']) expect(update.mock.calls[0]![1]).not.toHaveProperty(key)
    })

    it('reviews both clock rules, restores focus on Escape and saves only the confirmed draft', async () => {
      const user = userEvent.setup()
      const task = { ...inheritedNewChatTask(), schedule: undefined, cron: '0 9 */3 * 5-7/2' }
      const update = edit(task)
      await user.click(screen.getByRole('button', { name: 'Set time zone' }))
      change('Time zone', 'Europe/Berlin')
      expect(screen.getByLabelText('Frequency')).toHaveAccessibleDescription(/makes the task repeat/)
      expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveAccessibleDescription(/makes the task repeat/)
      await user.click(save())
      expect(update).not.toHaveBeenCalled()
      expect(review()).toHaveTextContent('Device time')
      expect(review()).toHaveTextContent('Europe/Berlin')
      expect(within(review()).getAllByText(task.cron)).toHaveLength(2)
      expect(review()).toHaveTextContent(/weekday 7/i)
      expect(review()).toHaveTextContent(/start at 1/i)
      expect(review()).toHaveTextContent(/both must match/i)
      await user.keyboard('{Escape}')
      expect(save()).toHaveFocus()
      expect(update).not.toHaveBeenCalled()
      change('Time zone', 'Asia/Tokyo')
      await user.click(save())
      expect(review()).not.toHaveTextContent('Europe/Berlin')
      await user.click(confirm())
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
        revision: 1, recurring: true, schedule: { kind: 'cron', expression: task.cron, timeZone: 'Asia/Tokyo' },
      }))
    })

    it('requires confirmation of the local time and UTC instant before replacing a repeating device rule', async () => {
      const task = { ...inheritedNewChatTask(), schedule: undefined, recurring: true }
      const update = edit(task)
      expect(screen.getByText('Runs daily at 09:00')).toBeVisible()
      change('Frequency', 'once')
      change('Time zone', 'Asia/Kathmandu')
      change('Date and time', '2099-01-01T02:15')
      fireEvent.click(save())
      expect(update).not.toHaveBeenCalled()
      expect(review()).toHaveTextContent('2099-01-01 02:15')
      expect(review()).toHaveTextContent('2098-12-31T20:30:00.000Z')
      await act(async () => { fireEvent.click(confirm()) })
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
        recurring: false, schedule: { kind: 'once', timeZone: 'Asia/Kathmandu', runAt: '2098-12-31T20:30:00.000Z' },
      }))
    })

    it('rejects a date that elapsed while its confirmation was open', () => {
      const update = edit({ ...inheritedNewChatTask(), schedule: undefined })
      change('Frequency', 'once')
      change('Time zone', 'UTC')
      change('Date and time', '2099-01-01T09:00')
      fireEvent.click(save())
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-01-01T09:00:00Z'))
      fireEvent.click(confirm())
      expect(update).not.toHaveBeenCalled()
      expect(save()).toBeDisabled()
      expect(screen.getByLabelText('Date and time')).toHaveAttribute('aria-invalid', 'true')
    })

    it('shows the exact instant before turning the second DST occurrence into a repeating rule', async () => {
      const task = {
        ...inheritedNewChatTask(), cron: '',
        schedule: { kind: 'once' as const, timeZone: 'America/New_York', runAt: '2030-11-03T01:30:34.567-05:00' },
      }
      const update = edit(task)
      change('Frequency', 'daily')
      fireEvent.click(save())
      expect(review()).toHaveTextContent('2030-11-03 01:30')
      expect(review()).toHaveTextContent('2030-11-03T06:30:34.567Z')
      expect(update).not.toHaveBeenCalled()
      fireEvent.click(within(review()).getByRole('button', { name: 'Cancel' }))
      change('Frequency', 'once')
      expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
      await act(async () => { fireEvent.click(save()) })
      for (const key of ['cron', 'schedule', 'recurring']) expect(update.mock.calls[0]![1]).not.toHaveProperty(key)
    })

    it('keeps a projected one-shot on rename and asks again after a rejected conversion', async () => {
      const task = { ...inheritedNewChatTask(), cronRunsOnce: true as const, cron: '0 18 * * *' }
      const update = edit(task)
      expect(screen.getByText('Once · 09:00 · UTC')).toBeVisible()
      change('Run time', '11:00')
      change('Run time', '09:00')
      change(/^Name/, 'Edited')
      await act(async () => { fireEvent.click(save()) })
      for (const key of ['cron', 'schedule', 'recurring']) expect(update.mock.calls[0]![1]).not.toHaveProperty(key)
      update.mockClear().mockRejectedValueOnce(new ApiError(503, { message: 'Busy' }))
      change('Time zone', 'Asia/Tokyo')
      fireEvent.click(save())
      expect(update).not.toHaveBeenCalled()
      expect(review()).toHaveTextContent('Once')
      expect(review()).toHaveTextContent('Repeating')
      expect(review()).not.toHaveTextContent(task.cron)
      await act(async () => { fireEvent.click(confirm()) })
      expect(screen.getByRole('alert')).toHaveTextContent('Busy')
      fireEvent.click(save())
      expect(update).toHaveBeenCalledOnce()
      await act(async () => { fireEvent.click(confirm()) })
      expect(update).toHaveBeenCalledTimes(2)
      expect(update.mock.calls[1]![1]).toMatchObject({
        recurring: true, schedule: { ...task.schedule, timeZone: 'Asia/Tokyo' },
      })
    })

    it('requires a literal one-shot projection before treating a structured cron as single', async () => {
      const task = inheritedNewChatTask()
      Object.assign(task, { cronRunsOnce: 'true' })
      const update = edit(task)
      change('Run time', '10:30')
      expect(screen.getByLabelText('Frequency')).not.toHaveAccessibleDescription(/makes the task repeat/)
      await act(async () => { fireEvent.click(save()) })
      expect(update).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
        schedule: { ...task.schedule, expression: '30 10 * * *' }, recurring: true,
      }))
    })

    it.each([
      { cronRunsOnce: true as const },
      { scheduleAnchorAt: 123 },
      { schedule: { kind: 'cron' as const, expression: '0 8 * * *', timeZone: 'UTC' } },
    ])('blocks a stale draft when timing changes without a revision bump: %o', timing => {
      const task = inheritedNewChatTask()
      const props = { open: true, onClose: vi.fn() }
      const { rerender } = render(<NewTaskModal {...props} editTask={task} />)
      change('Time zone', 'Europe/Berlin')
      rerender(<NewTaskModal {...props} editTask={{ ...task, ...timing }} />)
      expect(save()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
      expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Berlin')
    })

    it('discards a review after a transient projection change or connection replacement', () => {
      const task = { ...inheritedNewChatTask(), cronRunsOnce: true as const }
      const update = vi.spyOn(tasksApi, 'update').mockResolvedValue({ task })
      useTaskStore.setState({ tasks: [task], editorTaskId: task.id, fetchTasks: vi.fn(async () => {}) })
      render(<TaskEditorHost />)
      change('Time zone', 'Europe/Berlin')
      fireEvent.click(save())
      expect(review()).toBeVisible()
      act(() => useTaskStore.setState({ tasks: [{ ...task, cronRunsOnce: undefined }] }))
      expect(save()).toBeDisabled()
      act(() => useTaskStore.setState({ tasks: [task] }))
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      fireEvent.click(save())
      expect(review()).toBeVisible()
      act(() => endConnection())
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(update).not.toHaveBeenCalled()
    })
  })

  it('keeps a session task without a structured schedule on the legacy local clock', async () => {
    const task = { ...inheritedNewChatTask(), schedule: undefined, recurring: false }
    const updateTask = vi.fn(async (_id: string, _patch: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    expect(screen.queryByLabelText('Time zone')).toBeNull()
    fireEvent.change(screen.getByLabelText('Run time'), { target: { value: '10:15' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    const patch = updateTask.mock.calls[0]![1]
    expect(patch).toMatchObject({ cron: '15 10 * * *' })
    for (const field of ['schedule', 'recurring']) expect(patch).not.toHaveProperty(field)
  })

  it.each([
    ['*/7 * * * *', 'Every N minutes', '7'],
    ['13 */5 * * *', 'Every N hours', '5'],
    ['13 */5 * * *', 'at minute :00', '13'],
    ['0 9 29 * *', 'Monthly', '29'],
    ['0 9 30 * *', 'Monthly', '30'],
    ['0 9 31 * *', 'Monthly', '31'],
  ])('displays the actual saved option in %s for %s', (cron, label, value) => {
    const initial = inheritedNewChatTask()
    const task = { ...initial, cron, schedule: { ...initial.schedule, expression: cron } }
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    expect(screen.getByRole('combobox', { name: label })).toHaveValue(value)
  })

  it('shows Sunday once for equivalent structured weekdays and guards the final selection', async () => {
    const initial = inheritedNewChatTask()
    const cron = '0 9 * * 7,0,1,1'
    const task = { ...initial, cron, schedule: { ...initial.schedule, expression: cron } }
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    const sunday = screen.getByRole('button', { name: 'Sun', pressed: true })
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    expect(screen.getByText(/Runs every/).textContent?.match(/Sun/g)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Mon', pressed: true }))
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    fireEvent.click(sunday)
    expect(sunday).toHaveAttribute('aria-pressed', 'true')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask).toHaveBeenCalledWith('task', expect.objectContaining({ cron: '0 9 * * 0' }))
  })

  it.each(['0,7', '7,0'])('edits one structured Sunday for %s and saves matching cron fields', async days => {
    const initial = inheritedNewChatTask()
    const cron = '0 9 * * ' + days
    const task = { ...initial, cron, schedule: { ...initial.schedule, expression: cron } }
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    const group = within(screen.getByRole('group', { name: 'Specific days of week' }))
    const sunday = group.getByRole('button', { pressed: true })
    expect(sunday).toHaveAccessibleName('Sun')
    fireEvent.click(sunday)
    expect(sunday).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    fireEvent.click(group.getByRole('button', { name: 'Tue' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
      cron: '0 9 * * 0,2',
      schedule: { kind: 'cron', expression: '0 9 * * 0,2', timeZone: 'UTC' },
    }))
  })

  it.each(['7', '1,7', '5-7'])('keeps legacy weekday %s literal instead of promising a Sunday run', dow => {
    const cron = '0 9 * * ' + dow
    const task = { ...inheritedNewChatTask(), cron, schedule: undefined }
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    expect(screen.getByLabelText('Custom cron expression')).toHaveValue(cron)
    expect(screen.getByText('Custom: ' + cron)).toBeVisible()
    expect(screen.queryByText(/Runs every.*Sun/)).toBeNull()
  })

  it('requires a new date to reschedule a one-shot completed early', async () => {
    const task = {
      ...inheritedNewChatTask(), enabled: false, scheduleState: 'completed' as const,
      schedule: { kind: 'once' as const, runAt: '2099-01-01T10:00:00Z', timeZone: 'UTC' },
    }
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={task} />)
    expect(screen.queryByRole('button', { name: /Resume|Pause/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('Date and time'), { target: { value: '2099-01-02T11:00' } })
    expect(updateTask).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
      revision: 1, recurring: false,
      schedule: { kind: 'once', runAt: '2099-01-02T11:00:00.000Z', timeZone: 'UTC' },
    }))
    expect(updateTask.mock.calls[0]![1]).not.toHaveProperty('enabled')
  })

  it('retires resume if a paused one-shot finishes without a revision change', () => {
    const paused = {
      ...inheritedNewChatTask(), enabled: false, scheduleState: 'paused' as const,
      schedule: { kind: 'once' as const, runAt: '2099-01-01T10:00:00Z', timeZone: 'UTC' },
    }
    const updateTask = vi.fn(async () => {})
    useTaskStore.setState({ updateTask })
    const { rerender } = render(<NewTaskModal open onClose={vi.fn()} editTask={paused} />)
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled()
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'My draft' } })
    rerender(<NewTaskModal open onClose={vi.fn()} editTask={{ ...paused, scheduleState: 'completed' }} />)
    expect(screen.getByLabelText(/^Name/)).toHaveValue('My draft')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
    expect(updateTask).not.toHaveBeenCalled()
  })

  it.each(['once', 'cron'] as const)('does not reschedule an unchanged %s schedule when editing its name', async kind => {
    useSettingsStore.setState({ locale: 'en' })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => {})
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={{
      id: 'task', name: 'Check', prompt: 'Check', cron: '0 9 * * *', enabled: false, createdAt: 1, revision: 3,
      scheduleState: 'completed', execution: { kind: 'session', targetSessionId: 'chat' },
      schedule: kind === 'once' ? { kind, runAt: '2020-01-01T01:00:23Z', timeZone: 'Asia/Shanghai' } : { kind, expression: '0 9 * * *', timeZone: 'Asia/Shanghai' },
    }} />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce())
    expect(updateTask.mock.calls[0]![1]).toMatchObject({ name: 'Renamed', revision: 3 })
    for (const field of ['schedule', 'recurring', 'cron', 'enabled']) expect(updateTask.mock.calls[0]![1]).not.toHaveProperty(field)
  })

  it('requires a workspace before creating a new-chat task without a source chat', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    setCachedRecentProjects([{
      projectPath: '/workspace/selected', realPath: '/workspace/selected', projectName: 'Selected project',
      isGit: false, repoName: null, branch: null, modifiedAt: '', sessionCount: 0,
    }])
    render(<NewTaskModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Check' } })
    fireEvent.change(screen.getByPlaceholderText(/Look at the commits/i), { target: { value: 'Check build' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a workspace folder')
    const create = screen.getByRole('button', { name: 'Create task' })
    expect(create).toBeDisabled()
    const picker = screen.getByRole('button', { name: 'Select a project...' })
    picker.focus()
    expect(picker).toHaveFocus()
    const error = translate('en', 'scheduledChat.workspaceRequired')
    expect(picker).toHaveAccessibleDescription(error)
    expect(create).toHaveAccessibleDescription(error)
    expect(screen.getByLabelText('Execution')).toHaveAccessibleDescription(error)
    const group = screen.getByRole('group', { name: translate('en', 'scheduledChat.newChat') })
    expect(group).toContainElement(picker)
    expect(group).toHaveAccessibleDescription(error)
    fireEvent.click(picker)
    fireEvent.click(await screen.findByRole('option', { name: /Selected project/ }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(group).not.toHaveAttribute('aria-describedby')
    expect(picker).not.toHaveAttribute('aria-describedby')
    expect(screen.getByLabelText('Execution')).not.toHaveAttribute('aria-describedby')
    expect(create).not.toHaveAttribute('aria-describedby')
    expect(create).toBeEnabled()
  })

  it('retains the independent execution mode of a legacy task and displays save errors', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useAdapterStore.setState({ fetchConfig: vi.fn(async () => {}), config: {} })
    const updateTask = vi.fn(async (_id: string, _updates: unknown) => { throw new Error('Task changed in another window') })
    useTaskStore.setState({ updateTask })
    render(<NewTaskModal open onClose={vi.fn()} editTask={{ id: 'legacy', name: 'Check', prompt: 'Check', cron: '0 9 * * *', enabled: true, createdAt: 1 }} />)
    expect(screen.getByLabelText('Execution')).toHaveValue('legacy')
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Task changed in another window'))
    expect(updateTask.mock.calls[0]![1]).not.toHaveProperty('execution')
  })
})
