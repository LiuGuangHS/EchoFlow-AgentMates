import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { settingsApi } from '@/api/settings'
import { modelsApi } from '@/api/models'
import { sessionsApi } from '@/api/sessions'
import { endConnection } from '@/api/connectionLifetime'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as phone from '@/lib/phoneWorkspace'
import { useSessionStore } from '@/stores/sessionStore'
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
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

const chat = {
  id: '11111111-1111-4111-8111-111111111111', title: 'First chat', messageCount: 1,
  createdAt: '', modifiedAt: '', workDir: '/repo', projectPath: '/repo', workDirExists: true,
}
const other = { ...chat, id: '22222222-2222-4222-8222-222222222222', title: 'Other chat' }

function runtimeHost(host = 'lan') {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  if (host === 'local') workspace.projectRoot = '/app/project'
  workspace.remote = host === 'remote'
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  useSessionStore.setState({ sessions: [other, chat], activeSessionId: chat.id })
  return workspace
}

function statusResponse(sessionId: string, model: string) {
  return Response.json({
    active: true,
    status: {
      sessionId, model, workDir: '/repo', permissionMode: 'acceptEdits', version: '1.2.3',
      contextWindow: 200000, outputStyle: 'Learning', tools: ['Read'], slashCommandCount: 4,
      mcpServers: [{ name: 'Docs', status: 'connected' }],
    },
  })
}

it.each(['local', 'lan', 'remote'])('opens the current session inspector on demand and refreshes only status on %s', async host => {
  const workspace = runtimeHost(host)
  const request = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(statusResponse(chat.id, 'Live model'))
    .mockResolvedValueOnce(Response.json({
      active: false, status: { sessionId: chat.id, workDir: '/previous', permissionMode: 'default' },
    }))
  const open = vi.spyOn(useSessionStore.getState(), 'openHistoricalSession').mockImplementation(() => {})
  render(<RuntimeSettings />)
  const section = within(screen.getByRole('heading', { name: '会话检查器' }).closest('section')!)
  expect(section.getByText(chat.title)).toBeVisible()
  const toggle = section.getByRole('button', { name: '查看详情' })
  expect(toggle).toHaveClass('min-h-11')
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  expect(await section.findByText('Live model')).toBeVisible()
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toHaveTextContent(chat.id)
  for (const text of ['运行中', '上下文窗口: 200,000', '1 / 4 条命令', '会话元数据', '1.2.3', '/repo', 'acceptEdits', 'Learning']) {
    expect(section.getByText(text)).toBeVisible()
  }
  expect(section.queryByRole('tab')).toBeNull()
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'GET', `/api/sessions/${chat.id}/inspection?statusOnly=1`, expect.any(AbortSignal), undefined,
  )
  const refresh = section.getByRole('button', { name: '刷新' })
  expect(refresh).toHaveClass('min-h-11')
  fireEvent.click(refresh)
  expect(await section.findByText('未运行')).toBeVisible()
  expect(section.getByText('/previous')).toBeVisible()
  expect(section.queryByText('Live model')).toBeNull()
  expect(section.queryByText('已连接')).toBeNull()
  expect(section.getByRole('button', { name: '刷新' })).toBeEnabled()
  fireEvent.click(toggle)
  expect(section.queryByText('会话元数据')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.slice(0, 2)).toEqual(['GET', `/api/sessions/${chat.id}/inspection?statusOnly=1`])
  expect(useSessionStore.getState().activeSessionId).toBe(chat.id)
  expect(open).not.toHaveBeenCalled()
  expect(settingsApi.updateUser).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('follows a restored chat including Lean and retires pending checks on change or collapse', async () => {
  const workspace = runtimeHost()
  const pending = Promise.withResolvers<Response>()
  const refreshing = Promise.withResolvers<Response>()
  const request = vi.spyOn(workspace, 'request')
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(statusResponse(other.id, 'New model'))
    .mockReturnValueOnce(refreshing.promise)
  useSessionStore.setState({ activeSessionId: null, sessions: [chat, { ...other, agentProfile: 'lean' }] })
  render(<RuntimeSettings />)
  expect(screen.getByText('当前没有选中的活跃会话。')).toBeVisible()
  expect(request).not.toHaveBeenCalled()
  act(() => useSessionStore.setState({ activeSessionId: chat.id }))
  fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
  expect(screen.getByText('正在加载会话数据')).toBeVisible()
  act(() => useSessionStore.setState({ activeSessionId: other.id }))
  expect(request.mock.calls[0]![2].aborted).toBe(true)
  expect(await screen.findByText('New model')).toBeVisible()
  await act(async () => pending.resolve(statusResponse(chat.id, 'Stale model')))
  expect(screen.queryByText('Stale model')).toBeNull()
  expect(request.mock.calls[1]?.[1]).toBe(`/api/sessions/${other.id}/inspection?statusOnly=1`)
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  fireEvent.click(screen.getByRole('button', { name: '收起' }))
  expect(request.mock.calls[2]![2].aborted).toBe(true)
  await act(async () => refreshing.resolve(statusResponse(other.id, 'Collapsed model')))
  expect(screen.queryByText('Collapsed model')).toBeNull()
  expect(request).toHaveBeenCalledTimes(3)
})

it('closes the runtime inspector when the phone connection ends before a reply', async () => {
  const workspace = runtimeHost()
  const pending = Promise.withResolvers<Response>()
  const request = vi.spyOn(workspace, 'request').mockReturnValueOnce(pending.promise)
  render(<RuntimeSettings />)
  fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
  workspace.connected = false
  act(() => endConnection())
  await act(async () => pending.resolve(statusResponse(chat.id, 'Stale model')))
  expect(request.mock.calls[0]![2].aborted).toBe(true)
  expect(screen.queryByText('Stale model')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('工作区数据加载失败。')
  expect(request).toHaveBeenCalledOnce()
  const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  next.connected = true
  const nextRequest = vi.spyOn(next, 'request').mockResolvedValueOnce(statusResponse(chat.id, 'Other host'))
  vi.mocked(phone.getPhoneWorkspace).mockReturnValue(next)
  vi.mocked(phone.getPhoneTransport).mockReturnValue(next)
  await act(async () => useSessionStore.setState({ activeSessionId: chat.id, sessions: [chat] }))
  expect(nextRequest).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '查看详情' })).toHaveAttribute('aria-expanded', 'false')
})

it('requires a fresh request to reopen status after reconnecting to the same host', async () => {
  const workspace = runtimeHost()
  const request = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(statusResponse(chat.id, 'First connection'))
    .mockResolvedValueOnce(statusResponse(chat.id, 'New connection'))
  render(<RuntimeSettings />)
  fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
  expect(await screen.findByText('First connection')).toBeVisible()

  act(() => endConnection())
  expect(screen.queryByText('First connection')).toBeNull()
  act(() => useSessionStore.setState({ activeSessionId: chat.id, sessions: [chat] }))
  expect(request).toHaveBeenCalledOnce()
  const toggle = screen.getByRole('button', { name: '查看详情' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  expect(await screen.findByText('New connection')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps stale, archived, synthetic and offline chats out of the runtime inspector', () => {
  const workspace = runtimeHost()
  const inspect = vi.spyOn(sessionsApi, 'getInspection')
  const synthetic = { ...other, id: 'team-member:fixture' }
  useSessionStore.setState({ sessions: [{ ...chat, archived: true }, synthetic] })
  const view = render(<RuntimeSettings />)
  for (const activeSessionId of [chat.id, synthetic.id, other.id, null]) {
    act(() => useSessionStore.setState({ activeSessionId }))
    expect(screen.getByText('当前没有选中的活跃会话。')).toBeVisible()
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
  }
  workspace.connected = false
  act(() => useSessionStore.setState({ activeSessionId: chat.id, sessions: [chat] }))
  expect(screen.getByText('工作区数据加载失败。')).toBeVisible()
  vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
  view.rerender(<RuntimeSettings />)
  expect(screen.getByText('工作区数据加载失败。')).toBeVisible()
  expect(browserHost.runtimeDiscovery.list).not.toHaveBeenCalled()
  expect(inspect).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('retries only a status read for a mismatched session or unavailable older host', async () => {
  const workspace = runtimeHost('remote')
  const request = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(statusResponse(other.id, 'Wrong model'))
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockResolvedValueOnce(statusResponse(chat.id, 'Restored model'))
  render(<RuntimeSettings />)
  fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await screen.findByRole('alert')).toHaveTextContent('工作区数据加载失败。')
    expect(document.body.textContent).not.toMatch(/Wrong model|private host detail/)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
  }
  expect(await screen.findByText('Restored model')).toBeVisible()
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual(
    Array(3).fill(['GET', `/api/sessions/${chat.id}/inspection?statusOnly=1`]),
  )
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
  expect(screen.queryByText(/已安装的运行时|DeepSeek Harness/)).toBeNull()
  expect(!!screen.queryByRole('switch', { name: '启用自动做梦' })).toBe(host === 'local')
  expect(!!screen.queryByRole('switch', { name: '启用 智能体团队' })).toBe(host === 'local')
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
