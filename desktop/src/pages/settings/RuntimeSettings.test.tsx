import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { settingsApi } from '@/api/settings'
import { modelsApi } from '@/api/models'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as phone from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { RuntimeSettings } from './RuntimeSettings'

const model = { id: 'test', name: 'Test', context: '', description: '' }

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  vi.spyOn(browserHost.runtimeDiscovery, 'list').mockResolvedValue({ installations: [] })
  vi.spyOn(browserHost.deepSeekHarness, 'getStatus').mockRejectedValue(new Error('unavailable'))
  vi.spyOn(browserHost.runtime, 'getClaudeCode').mockRejectedValue(new Error('unavailable'))
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  useSettingsStore.setState({
    locale: 'zh', permissionMode: 'default', outputStyle: 'Custom voice', fetchOutputStyles: vi.fn(),
    effortLevel: 'max', thinkingEnabled: true, workflowKeywordTriggerEnabled: true,
    autoQuestion: { enabled: false, timeoutMinutes: 5 },
    currentModel: { ...model, supportedReasoningEfforts: ['low', 'xhigh'], defaultReasoningEffort: 'xhigh' },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it.each(['local', 'lan', 'remote'])('offers only supported behavior and automation settings on %s', async host => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (host === 'local') workspace.projectRoot = '/app/project'
  workspace.remote = host === 'remote'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  await act(async () => { render(<RuntimeSettings />) })
  expect(browserHost.runtimeDiscovery.list).not.toHaveBeenCalled()
  expect(browserHost.runtime.getClaudeCode).not.toHaveBeenCalled()
  expect(browserHost.deepSeekHarness.getStatus).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().fetchOutputStyles).not.toHaveBeenCalled()
  expect(screen.queryByText(/已安装的运行时|DeepSeek Harness|启用自动做梦|启用 智能体团队/)).toBeNull()
  expect(screen.getByText('默认会话权限')).toBeVisible()
  expect(!!screen.queryByRole('button', { name: '询问权限' })).toBe(host !== 'remote')
  expect(screen.getByRole('button', { name: '默认推理强度：极高' })).toBeVisible()
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  const style = screen.getByRole('button', { name: '选择输出风格' })
  expect(style).toHaveTextContent('Custom voice')
  fireEvent.click(style)
  expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(3)
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: /学习型/ })) })
  for (const name of ['启用思考模式', '启用 Ultracode 关键词触发', '等待超时后自动选择答案']) {
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name })) })
  }
  expect(vi.mocked(settingsApi.updateUser).mock.calls).toEqual([
    [{ outputStyle: 'Learning' }], [{ alwaysThinkingEnabled: false }],
    [{ workflowKeywordTriggerEnabled: false }], [{ autoQuestion: { enabled: true, timeoutMinutes: 5 } }],
  ])
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('respects missing and empty effort profiles, reporting a rejected slider edit', async () => {
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  vi.spyOn(modelsApi, 'setEffort').mockRejectedValue(new Error('private detail'))
  useSettingsStore.setState({ currentModel: null })
  await act(async () => { render(<RuntimeSettings />) })
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ currentModel: { ...model, supportedReasoningEfforts: [] } }))
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ currentModel: model }))
  fireEvent.click(screen.getByRole('button', { name: '默认推理强度：最大' }))
  expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(4)
  const slider = screen.getByRole('slider', { name: '默认推理强度' })
  await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }) })
  expect(modelsApi.setEffort).toHaveBeenCalledExactlyOnceWith('high')
  expect(useSettingsStore.getState().effortLevel).toBe('max')
  expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: '操作失败，请重试。' })
})
