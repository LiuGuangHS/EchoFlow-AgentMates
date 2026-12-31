import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

const { settingsApiMock } = vi.hoisted(() => ({
  settingsApiMock: {
    getPermissionMode: vi.fn(),
    getUser: vi.fn(),
    updateUser: vi.fn(),
    getOutputStyles: vi.fn(),
    setOutputStyle: vi.fn(),
  },
}))

vi.mock('../api/settings', () => ({
  settingsApi: settingsApiMock,
}))

vi.mock('../api/models', () => ({
  modelsApi: {
    list: vi.fn(),
    getCurrent: vi.fn(),
    getEffort: vi.fn(),
    setCurrent: vi.fn(),
    setEffort: vi.fn(),
  },
}))

vi.mock('../api/h5Access', () => ({
  h5AccessApi: {
    get: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    regenerate: vi.fn(),
    update: vi.fn(),
  },
}))

vi.mock('../lib/desktopNotifications', () => ({
  getDesktopNotificationPermission: vi.fn().mockResolvedValue('unsupported'),
  getDesktopNotificationPlatform: () => 'unknown',
  notifyDesktop: vi.fn(),
  openDesktopNotificationSettings: vi.fn(),
  requestDesktopNotificationPermission: vi.fn().mockResolvedValue('unsupported'),
}))

vi.mock('../lib/desktopRuntime', () => ({
  isDesktopRuntime: () => false,
}))

import { GeneralSettings } from './settings/GeneralSettings'
import { RuntimeBehaviorSettings } from './settings/RuntimeBehaviorSettings'
import { endConnection } from '../api/connectionLifetime'
import { useOpenTargetStore } from '../stores/openTargetStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import type { OutputStylesResponse } from '../types/settings'

function styles(workDir: string | null, label: string): OutputStylesResponse {
  return {
    workDir,
    scope: workDir ? 'localSettings' : 'userSettings',
    outputStyle: 'default',
    styles: [
      { value: 'default', label: 'Default', description: 'Default style', source: 'built-in' },
      { value: 'shared', label, description: 'Custom', source: 'projectSettings' },
    ],
  }
}

function openPicker(name = 'Select output style') {
  fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' })
  const list = screen.getByRole('listbox')
  fireEvent.keyDown(list, { key: 'ArrowDown' })
  return list
}

function changeDirectory(workDir: string) {
  useSessionStore.setState(state => ({ sessions: state.sessions.map(session => ({ ...session, workDir })) }))
}

function reconnectToProject() {
  const { sessions, activeSessionId } = useSessionStore.getState()
  endConnection()
  // A browser connection resets its active session until the new host selects one.
  useSessionStore.setState({ sessions, activeSessionId })
}

describe('Settings output style', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    useSessionStore.setState(useSessionStore.getInitialState(), true)
    useSettingsStore.setState({ locale: 'en' })
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    useSessionStore.setState({
      activeSessionId: 'session-1',
      sessions: [
        {
          id: 'session-1',
          title: 'Project session',
          createdAt: '2026-06-09T00:00:00.000Z',
          modifiedAt: '2026-06-09T00:00:00.000Z',
          messageCount: 0,
          projectPath: '/repo',
          projectRoot: '/repo',
          workDir: '/repo',
          workDirExists: true,
        },
      ],
    })
    settingsApiMock.getOutputStyles.mockResolvedValue({
      outputStyle: 'Project Style',
      scope: 'localSettings',
      workDir: '/repo',
      styles: [
        {
          value: 'default',
          label: 'Default',
          description: 'Default style',
          source: 'built-in',
        },
        {
          value: 'Project Style',
          label: 'Project Style',
          description: 'Project custom voice',
          source: 'projectSettings',
        },
        {
          value: 'Learning',
          label: 'Learning',
          description: 'Hands-on practice',
          source: 'built-in',
        },
      ],
    })
    settingsApiMock.setOutputStyle.mockResolvedValue({
      ok: true,
      outputStyle: 'Learning',
      scope: 'localSettings',
      workDir: '/repo',
    })
  })

  afterEach(() => {
    cleanup()
    useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
    useSessionStore.setState(useSessionStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it('discards the old response language menu on connection replacement', async () => {
    render(<GeneralSettings />)
    await screen.findByText('Project Style')
    const list = openPicker('Response Language')
    await act(async () => {
      endConnection()
      fireEvent.keyDown(list, { key: 'Enter' })
    })
    expect(settingsApiMock.updateUser).not.toHaveBeenCalled()
    expect(list).not.toBeInTheDocument()

    const current = openPicker('Response Language')
    fireEvent.keyDown(current, { key: 'Enter' })
    expect(settingsApiMock.updateUser).toHaveBeenCalledTimes(1)
    expect(settingsApiMock.updateUser).toHaveBeenCalledWith({ language: 'english' })
    expect(screen.getByRole('button', { name: 'Response Language' })).toHaveFocus()
  })

  describe.each([
    ['GeneralSettings', GeneralSettings],
    ['RuntimeBehaviorSettings', RuntimeBehaviorSettings],
  ] as const)('%s', (_name, Panel) => {
    it('rejects an old style choice in the same turn as a directory change', async () => {
      settingsApiMock.getOutputStyles.mockImplementation(async dir => styles(dir, dir))
      render(<Panel />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Select output style' })).toBeEnabled())
      const list = openPicker()
      await act(async () => {
        changeDirectory('/next')
        fireEvent.keyDown(list, { key: 'Enter' })
      })
      expect(settingsApiMock.setOutputStyle).not.toHaveBeenCalled()
      expect(list).not.toBeInTheDocument()
    })

    it('waits for the new directory even if the previous directory responds first', async () => {
      const previous = Promise.withResolvers<OutputStylesResponse>()
      const current = Promise.withResolvers<OutputStylesResponse>()
      settingsApiMock.getOutputStyles.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
      settingsApiMock.setOutputStyle.mockResolvedValueOnce({ ok: true, outputStyle: 'shared', scope: 'localSettings', workDir: '/next' })
      render(<Panel />)
      act(() => changeDirectory('/next'))
      await act(async () => previous.resolve(styles('/repo', 'Old style')))
      expect(screen.getByRole('button', { name: 'Select output style' })).toBeDisabled()
      await act(async () => current.resolve(styles('/next', 'New style')))
      expect(openPicker()).toHaveTextContent('New style')
      await act(async () => { fireEvent.click(screen.getByText('New style')) })
      expect(settingsApiMock.setOutputStyle).toHaveBeenCalledTimes(1)
      expect(settingsApiMock.setOutputStyle).toHaveBeenCalledWith('shared', '/next')
    })

    it('rejects a late style list from the previous connection at the same path', async () => {
      const previous = Promise.withResolvers<OutputStylesResponse>()
      settingsApiMock.getOutputStyles.mockReturnValueOnce(previous.promise).mockResolvedValue(styles('/repo', 'New style'))
      render(<Panel />)
      await act(async () => reconnectToProject())
      expect(settingsApiMock.getOutputStyles).toHaveBeenNthCalledWith(2, '/repo')
      await act(async () => previous.resolve(styles('/repo', 'Old style')))
      const list = openPicker()
      expect(list).toHaveTextContent('New style')
      expect(list).not.toHaveTextContent('Old style')
      await act(async () => {
        endConnection()
        fireEvent.keyDown(list, { key: 'Enter' })
      })
      expect(settingsApiMock.setOutputStyle).not.toHaveBeenCalled()
      expect(list).not.toBeInTheDocument()
    })

    it('handles both host responses settling together in reverse order', async () => {
      const previous = Promise.withResolvers<OutputStylesResponse>()
      const current = Promise.withResolvers<OutputStylesResponse>()
      const next = styles('/repo', 'New style')
      settingsApiMock.getOutputStyles.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise).mockResolvedValue(next)
      render(<Panel />)
      act(reconnectToProject)
      expect(settingsApiMock.getOutputStyles).toHaveBeenNthCalledWith(2, '/repo')
      await act(async () => {
        current.resolve(next)
        previous.resolve(styles('/repo', 'Old style'))
      })
      expect(openPicker()).toHaveTextContent('New style')
      expect(settingsApiMock.setOutputStyle).not.toHaveBeenCalled()
    })

    it('uses user styles when the new connection has no active session', async () => {
      const previous = Promise.withResolvers<OutputStylesResponse>()
      settingsApiMock.getOutputStyles.mockReturnValueOnce(previous.promise).mockResolvedValue(styles(null, 'User style'))
      render(<Panel />)
      await act(async () => endConnection())
      expect(settingsApiMock.getOutputStyles).toHaveBeenNthCalledWith(2, null)
      await act(async () => previous.resolve(styles('/repo', 'Old style')))
      const list = openPicker()
      expect(list).toHaveTextContent('User style')
      expect(list).not.toHaveTextContent('Old style')
    })

    it('keeps previous styles unavailable on a failed load and recovers on directory change', async () => {
      render(<Panel />)
      await screen.findByText('Project Style')
      settingsApiMock.getOutputStyles.mockRejectedValueOnce(new Error('Fixture read failed'))
      await act(async () => changeDirectory('/next'))
      expect(screen.getByText('Fixture read failed')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Select output style' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Select output style' })).toHaveAccessibleDescription('Fixture read failed')
      expect(screen.queryByText('Loading output styles...')).not.toBeInTheDocument()
      expect(screen.queryByText('Project custom voice')).not.toBeInTheDocument()
      await act(async () => changeDirectory('/repo'))
      expect(screen.getByRole('button', { name: 'Select output style' })).not.toHaveAttribute('aria-describedby')
      expect(openPicker()).toHaveTextContent('Project Style')
    })
  })

  it('renders project output styles and saves the selected style', async () => {
    render(<GeneralSettings />)

    expect(await screen.findByText('Project Style')).toBeInTheDocument()
    expect(settingsApiMock.getOutputStyles).toHaveBeenCalledWith('/repo')
    expect(screen.getByText('Saved to .claude/settings.local.json for the active project.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Select output style' }))
    fireEvent.click(screen.getByText('Learning'))

    await waitFor(() => {
      expect(settingsApiMock.setOutputStyle).toHaveBeenCalledWith('Learning', '/repo')
    })

    await act(async () => {
      await Promise.resolve()
    })
    expect(useSettingsStore.getState().outputStyle).toBe('Learning')
  })

  it('localizes built-in output style descriptions in Chinese', async () => {
    useSettingsStore.setState({ locale: 'zh' })
    settingsApiMock.getOutputStyles.mockResolvedValueOnce({
      outputStyle: 'default',
      scope: 'localSettings',
      workDir: '/repo',
      styles: [
        {
          value: 'default',
          label: 'Default',
          description: 'Claude completes coding tasks efficiently and provides concise responses',
          source: 'built-in',
        },
        {
          value: 'Learning',
          label: 'Learning',
          description: 'Claude pauses and asks you to write small pieces of code for hands-on practice',
          source: 'built-in',
        },
        {
          value: 'Project Style',
          label: 'Project Style',
          description: 'Project custom voice',
          source: 'projectSettings',
        },
      ],
    })

    render(<GeneralSettings />)

    expect(await screen.findByText('EchoFlow AgentMates 会高效完成编码任务，并提供简洁回复')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '选择输出风格' }))

    expect(screen.getByText('EchoFlow AgentMates 会暂停并请你编写小段代码进行实战练习 · 内置')).toBeInTheDocument()
    expect(screen.getByText('Project custom voice · 项目风格')).toBeInTheDocument()
    expect(screen.queryByText(/Claude completes coding tasks efficiently/)).not.toBeInTheDocument()
  })
})
