import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsApi } from '@/api/settings'
import * as phone from '@/lib/phoneWorkspace'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { AgentAutomationSettings, type PhoneAutomation } from './AgentAutomationSettings'

describe('Agent automation automatic answers', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      locale: 'zh',
      workflowKeywordTriggerEnabled: true,
      agentTeamsEnabled: true,
      autoDreamEnabled: false,
      autoQuestion: { enabled: false, timeoutMinutes: 5 },
      fetchOutputStyles: async () => {},
      fetchAppMode: async () => {},
    })
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  })

  it('confirms local phone changes before saving the team and dream settings', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/app/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    useSettingsStore.setState({ agentTeamsEnabled: false, autoDreamEnabled: false })
    render(<AgentAutomationSettings inline />)
    fireEvent.click(screen.getByRole('switch', { name: '启用 智能体团队' }))
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '仍要开启' })) })
    fireEvent.click(screen.getByRole('switch', { name: '启用自动做梦' }))
    expect(settingsApi.updateUser).toHaveBeenCalledExactlyOnceWith({ agentTeamsEnabled: true })
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: '启用自动做梦' })
    await act(async () => { fireEvent.click(confirm) })
    expect(settingsApi.updateUser).toHaveBeenLastCalledWith({ autoDreamEnabled: true })
  })

  it('shows only reported team and dream values on a paired phone', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const invalid = { agentTeamsEnabled: false, autoDreamEnabled: 'true' } as unknown as PhoneAutomation
    render(<AgentAutomationSettings inline phoneAutomation={invalid} />)
    expect(screen.getByRole('status', { name: '智能体团队' })).toHaveTextContent('已禁用只读')
    expect(screen.queryByRole('status', { name: '自动做梦' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /智能体团队|自动做梦/ })).toBeNull()
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
  })

  it('requires the same cost confirmation when enabling teams from runtime', async () => {
    useSettingsStore.setState({ agentTeamsEnabled: false })
    render(<AgentAutomationSettings />)
    const toggle = screen.getByRole('switch', { name: '启用 智能体团队' })
    fireEvent.click(toggle)
    expect(settingsApi.updateUser).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '仍要开启' })) })
    expect(settingsApi.updateUser).toHaveBeenCalledExactlyOnceWith({ agentTeamsEnabled: true })
  })

  it('keeps the dream confirmation available after a failed save', async () => {
    vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    vi.mocked(settingsApi.updateUser).mockRejectedValueOnce(new Error('private detail'))
    render(<AgentAutomationSettings />)
    const toggle = screen.getByRole('switch', { name: '启用自动做梦' })
    fireEvent.click(toggle)
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: '启用自动做梦' })
    await act(async () => { fireEvent.click(confirm) })
    expect(toggle).not.toBeChecked()
    expect(confirm).toBeEnabled()
    expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: '操作失败，请重试。' })
    await act(async () => { fireEvent.click(confirm) })
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('starts disabled and saves the enabled wait duration', async () => {
    render(<AgentAutomationSettings />)

    const toggle = screen.getByRole('switch', { name: '等待超时后自动选择答案' })
    expect(toggle).not.toBeChecked()
    expect(screen.queryByLabelText('等待时长')).not.toBeInTheDocument()

    expect(toggle).toHaveAccessibleDescription(/优先选择明确标注的推荐项/)
    fireEvent.click(screen.getByText('等待超时后自动选择答案'))
    await waitFor(() => expect(settingsApi.updateUser).toHaveBeenCalledWith({
      autoQuestion: { enabled: true, timeoutMinutes: 5 },
    }))
    expect(toggle).toBeChecked()

    const timeout = screen.getByRole('combobox', { name: '等待时长' })
    expect(screen.getByText('等待时长')).toHaveAttribute('for', timeout.id)
    fireEvent.change(timeout, { target: { value: '10' } })
    await waitFor(() => expect(settingsApi.updateUser).toHaveBeenCalledWith({
      autoQuestion: { enabled: true, timeoutMinutes: 10 },
    }))
  })
})
