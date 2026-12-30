import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import * as notifications from '@/lib/desktopNotifications'
import * as phone from '@/lib/phoneWorkspace'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { GeneralSettings } from './GeneralSettings'

describe('General settings automatic answers', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      locale: 'zh',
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

  it('starts disabled and saves the enabled wait duration', async () => {
    render(<GeneralSettings />)

    const toggle = screen.getByRole('switch', { name: '等待超时后自动选择答案' })
    expect(toggle).not.toBeChecked()
    expect(screen.queryByLabelText('等待时长')).not.toBeInTheDocument()

    fireEvent.click(toggle)
    await waitFor(() => expect(settingsApi.updateUser).toHaveBeenCalledWith({
      autoQuestion: { enabled: true, timeoutMinutes: 5 },
    }))
    expect(toggle).toBeChecked()

    fireEvent.change(screen.getByLabelText('等待时长'), { target: { value: '10' } })
    await waitFor(() => expect(settingsApi.updateUser).toHaveBeenCalledWith({
      autoQuestion: { enabled: true, timeoutMinutes: 10 },
    }))
  })
})

describe('General settings in the phone workspace', () => {
  function connect(local: boolean, remote = false) {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    if (local) workspace.projectRoot = '/phone/projects'
    workspace.remote = remote
    vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
    const responses: Record<string, unknown> = {
      '/api/permissions/mode': { mode: 'default' },
      '/api/models': { models: [] },
      '/api/models/current': { model: { id: 'fixture', supportedReasoningEfforts: ['low', 'high'] } },
      '/api/effort': { level: 'low' },
      '/api/settings/user': { language: 'zh-CN', outputStyle: 'Custom voice' },
    }
    return vi.spyOn(workspace, 'request').mockImplementation(async (method, path, _, body) => {
      if (method === 'GET') return Response.json(responses[path] ?? {})
      if (path === '/api/permissions/mode') return Response.json({ ok: true, ...(body as object) })
      return Response.json({ ok: true })
    })
  }

  beforeEach(() => {
    useSettingsStore.setState({ locale: 'zh' })
    vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    vi.spyOn(notifications, 'getDesktopNotificationPermission').mockResolvedValue('default')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  })

  it.each([true, false])('uses desktop controls and only supported host requests (local=%s)', async local => {
    vi.stubGlobal('__AGENTMATES_MEMORY_STORAGE__', ['localStorage', 'sessionStorage'])
    const request = connect(local)
    await useSettingsStore.getState().fetchAll()
    await act(async () => { render(<GeneralSettings />) })

    expect(request.mock.calls.map(([, path]) => path).sort()).toEqual([
      '/api/effort', '/api/models', '/api/models/current', '/api/permissions/mode', '/api/settings/user',
    ])
    expect(notifications.getDesktopNotificationPermission).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '纯白' })).toBeVisible()
    expect(screen.getByRole('radio', { name: '简体中文' })).toBeChecked()
    expect(screen.getByRole('switch', { name: '跟随系统' })).toBeVisible()
    expect(screen.queryByText(/保存在当前设备/)).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '启动时恢复上次打开的标签' })).toBeVisible()
    expect(screen.getByLabelText('最多保留的会话标签')).toBeVisible()
    expect(!!screen.queryByText(/这些默认设置与桌面共享/)).toBe(!local)
    expect(screen.getByText('默认会话权限')).toBeVisible()
    expect(screen.queryAllByText(/^(系统通知|网络|AI 请求超时|跳过 WebFetch 域名预检|WebSearch|输入建议)$/)).toHaveLength(0)
    if (local) {
      expect(screen.getByTestId('auto-compact-percent')).toBeVisible()
      expect(screen.getByTestId('subagent-concurrency-setting')).toBeVisible()
      expect(screen.getByRole('combobox', { name: '输出截断后重试' })).toBeEnabled()
      expect(screen.getByRole('switch', { name: '启用精简模式' })).toBeEnabled()
      expect(screen.getByRole('switch', { name: '启用自动做梦' })).toBeEnabled()
      expect(screen.getByRole('switch', { name: '启用 智能体团队' })).toBeEnabled()
    } else {
      expect(screen.queryAllByText(/^(输出截断后重试|启用精简模式|启用自动做梦|启用 智能体团队)$/)).toHaveLength(0)
      expect(screen.queryByTestId('auto-compact-percent')).toBeNull()
      expect(screen.queryByTestId('subagent-concurrency-setting')).toBeNull()
    }
    request.mockClear()

    const language = screen.getByRole('button', { name: '回复语言' })
    expect(language).toHaveTextContent('zh-CN')
    fireEvent.click(language)
    fireEvent.click(screen.getByRole('option', { name: '默认（英语）' }))
    const style = screen.getByRole('button', { name: '选择输出风格' })
    expect(style).toHaveTextContent('Custom voice')
    fireEvent.click(style)
    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(options[0]).toHaveTextContent('默认')
    expect(options[1]).toHaveTextContent('解释型')
    expect(options[2]).toHaveTextContent('学习型')
    fireEvent.click(options[2]!)
    await waitFor(() => expect(style).toHaveTextContent('学习型'))
    fireEvent.click(screen.getByRole('button', { name: '默认推理强度：低' }))
    const slider = screen.getByRole('slider', { name: '默认推理强度' })
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    fireEvent.keyDown(slider, { key: 'Escape' })
    fireEvent.click(screen.getByRole('radio', { name: 'Ctrl/Cmd+Enter 发送' }))
    fireEvent.click(screen.getByRole('switch', { name: '启用思考模式' }))
    fireEvent.click(screen.getByRole('switch', { name: '启用 Ultracode 关键词触发' }))
    fireEvent.click(screen.getByRole('switch', { name: '等待超时后自动选择答案' }))
    fireEvent.change(screen.getByLabelText('等待时长'), { target: { value: '10' } })
    await waitFor(() => expect(request.mock.calls.map(([method, path, , body]) => [method, path, body])).toEqual([
      ['PUT', '/api/settings/user', { language: '' }],
      ['PUT', '/api/settings/user', { outputStyle: 'Learning' }],
      ['PUT', '/api/effort', { level: 'high' }],
      ['PUT', '/api/settings/user', { chatSendBehavior: 'modifierEnter' }],
      ['PUT', '/api/settings/user', { alwaysThinkingEnabled: false }],
      ['PUT', '/api/settings/user', { workflowKeywordTriggerEnabled: false }],
      ['PUT', '/api/settings/user', { autoQuestion: { enabled: true, timeoutMinutes: 5 } }],
      ['PUT', '/api/settings/user', { autoQuestion: { enabled: true, timeoutMinutes: 10 } }],
    ]))
  })

  it('saves the local runtime controls through the user settings transport', async () => {
    const request = connect(true)
    useSettingsStore.setState({ leanModeEnabled: false, outputLimitRetry: 'auto' })
    render(<GeneralSettings />)
    for (const [id, value] of [['auto-compact-percent', '72'], ['subagent-concurrency-setting', '3']] as const) {
      const row = within(screen.getByTestId(id))
      const field = row.getByRole('textbox')
      expect(field).toHaveClass('h-11')
      fireEvent.change(field, { target: { value } })
      await act(async () => { fireEvent.click(row.getByRole('button', { name: '保存' })) })
    }
    const retry = screen.getByRole('combobox', { name: '输出截断后重试' })
    expect(retry).toHaveClass('h-11')
    await act(async () => { fireEvent.change(retry, { target: { value: 'off' } }) })
    const lean = screen.getByRole('switch', { name: '启用精简模式' })
    expect(lean.closest('label')).toHaveClass('min-h-11')
    expect(lean.closest('[data-setting-title]')).toHaveAttribute('data-setting-title', '启用精简模式')
    await act(async () => { fireEvent.click(lean) })
    expect(lean).toBeChecked()
    expect(request.mock.calls.map(([method, path, , body]) => [method, path, body])).toEqual([
      ['PUT', '/api/settings/user', { autoCompactPercent: 72 }],
      ['PUT', '/api/settings/user', { maxConcurrentSubagents: 3 }],
      ['PUT', '/api/settings/user', { outputLimitRetry: 'off' }],
      ['PUT', '/api/settings/user', { leanModeEnabled: true }],
    ])
  })

  it.each([
    ['启用 智能体团队', '仍要开启', 'agentTeamsEnabled'],
    ['启用自动做梦', '启用自动做梦', 'autoDreamEnabled'],
  ] as const)('confirms %s before enabling it on the local phone', async (label, confirm, setting) => {
    const request = connect(true)
    useSettingsStore.setState({ agentTeamsEnabled: false, autoDreamEnabled: false })
    render(<GeneralSettings />)
    const toggle = screen.getByRole('switch', { name: label })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    const dialog = screen.getByRole('dialog')
    if (setting === 'autoDreamEnabled') expect(dialog).toHaveTextContent('请保持应用运行')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(request).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: confirm })) })
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { fireEvent.click(toggle) })
    expect(toggle).not.toBeChecked()
    expect(request.mock.calls.map(([method, path, , body]) => [method, path, body])).toEqual([
      ['PUT', '/api/settings/user', { [setting]: true }],
      ['PUT', '/api/settings/user', { [setting]: false }],
    ])
  })

  it.each([false, true])('only shows explicit paired flags as read-only values (remote=%s)', async remote => {
    const request = connect(false, remote)
    useSettingsStore.setState({ leanModeEnabled: false, skipWebFetchPreflight: true })
    const flags = { agentTeamsEnabled: false, autoDreamEnabled: true, leanModeEnabled: true, skipWebFetchPreflight: false }
    const view = render(<GeneralSettings phoneAutomation={flags} />)
    expect(screen.getByRole('status', { name: '智能体团队' })).toHaveTextContent('已禁用只读')
    expect(screen.getByRole('status', { name: '自动做梦' })).toHaveTextContent('已启用只读')
    expect(screen.getByRole('status', { name: '启用精简模式' })).toHaveTextContent('已启用只读')
    expect(screen.getByRole('status', { name: '跳过 WebFetch 域名预检' })).toHaveTextContent('已禁用只读')
    expect(screen.queryByRole('switch', { name: /智能体团队|自动做梦|精简模式|WebFetch/ })).toBeNull()
    expect(screen.queryAllByText(/^(输出截断后重试|网络|WebSearch|AI 请求超时)$/)).toHaveLength(0)
    expect(screen.queryByTestId('auto-compact-percent')).toBeNull()
    expect(screen.queryByTestId('subagent-concurrency-setting')).toBeNull()

    const partial = { leanModeEnabled: false, skipWebFetchPreflight: 'true' } as unknown as PhoneAutomation
    await act(async () => { view.rerender(<GeneralSettings phoneAutomation={partial} />) })
    expect(screen.getByRole('status', { name: '启用精简模式' })).toHaveTextContent('已禁用只读')
    expect(screen.queryByRole('status', { name: /智能体团队|自动做梦|WebFetch/ })).toBeNull()
    expect(request.mock.calls.filter(([method]) => method !== 'GET')).toHaveLength(0)
  })

  it('keeps local editors hidden if a remote workspace also reports a project root', async () => {
    const request = connect(true, true)
    await act(async () => { render(<GeneralSettings phoneAutomation={{ leanModeEnabled: false }} />) })
    expect(screen.queryByTestId('auto-compact-percent')).toBeNull()
    expect(screen.queryByTestId('subagent-concurrency-setting')).toBeNull()
    expect(screen.queryByRole('combobox', { name: '输出截断后重试' })).toBeNull()
    expect(screen.queryByRole('switch', { name: '启用精简模式' })).toBeNull()
    expect(screen.getByRole('status', { name: '启用精简模式' })).toHaveTextContent('已禁用只读')
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([['GET', '/api/browser-use']])
  })

  it('dismisses the previous host confirmation when another local phone connects', async () => {
    const previous = connect(true)
    useSettingsStore.setState({ autoDreamEnabled: false })
    render(<GeneralSettings />)
    fireEvent.click(screen.getByRole('switch', { name: '启用自动做梦' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    const current = connect(true)
    await act(async () => endConnection())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(previous).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
  })

  it('keeps the new phone concurrency limit after a previous host rejects a save', async () => {
    const reply = Promise.withResolvers<Response>()
    const previous = connect(true).mockReturnValueOnce(reply.promise)
    useSettingsStore.setState({ maxConcurrentSubagents: 2 })
    render(<GeneralSettings />)
    const row = within(screen.getByTestId('subagent-concurrency-setting'))
    fireEvent.change(row.getByRole('textbox'), { target: { value: '3' } })
    await act(async () => { fireEvent.click(row.getByRole('button', { name: '保存' })) })
    expect(previous).toHaveBeenCalledExactlyOnceWith('PUT', '/api/settings/user', expect.any(AbortSignal), { maxConcurrentSubagents: 3 })
    const current = connect(true)
    await act(async () => {
      endConnection()
      useSettingsStore.setState({ maxConcurrentSubagents: 8 })
    })
    await act(async () => { reply.resolve(Response.json({ ok: false }, { status: 403 })) })
    expect(useSettingsStore.getState().maxConcurrentSubagents).toBe(8)
    expect(screen.getByRole('textbox', { name: '普通 SubAgent 并发上限' })).toHaveValue('8')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(current).not.toHaveBeenCalled()
  })

  it('discards local drafts and pending feedback on phone host replacement', async () => {
    const reply = Promise.withResolvers<Response>()
    const previous = connect(true).mockReturnValueOnce(reply.promise)
    useSettingsStore.setState({ leanModeEnabled: false, autoCompactPercent: 60 })
    render(<GeneralSettings />)
    const compact = () => within(screen.getByTestId('auto-compact-percent')).getByRole('textbox')
    const lean = () => screen.getByRole('switch', { name: '启用精简模式' })
    fireEvent.change(compact(), { target: { value: '72' } })
    await act(async () => { fireEvent.click(lean()) })
    expect(lean()).toBeDisabled()
    expect(previous).toHaveBeenCalledExactlyOnceWith('PUT', '/api/settings/user', expect.any(AbortSignal), { leanModeEnabled: true })
    const current = connect(true)
    await act(async () => {
      endConnection()
      useSettingsStore.setState({ leanModeEnabled: false, autoCompactPercent: 40 })
    })
    await act(async () => { reply.resolve(Response.json({ ok: true })) })
    expect(compact()).toHaveValue('40')
    expect(lean()).toBeEnabled()
    expect(lean()).not.toBeChecked()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(current).not.toHaveBeenCalled()
  })

  it.each([true, false])('confirms elevated defaults without writing desktop consent (local=%s)', async local => {
    const request = connect(local)
    useSettingsStore.setState({ permissionMode: 'default', autoModeOptInAccepted: false })
    render(<GeneralSettings />)
    for (const [current, option, confirm, mode] of [
      ['询问权限', /自动模式/, '启用自动模式', 'auto'],
      ['自动模式', /跳过权限/, '启用跳过', 'bypassPermissions'],
    ] as const) {
      request.mockClear()
      for (const action of ['取消', confirm]) {
        fireEvent.click(screen.getByRole('button', { name: current }))
        fireEvent.click(screen.getByRole('menuitem', { name: option }))
        expect(request).not.toHaveBeenCalled()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: action }))
        if (action === '取消') expect(request).not.toHaveBeenCalled()
      }
      await waitFor(() => expect(useSettingsStore.getState().permissionMode).toBe(mode))
      expect(request.mock.calls.map(([method, path, , body]) => [method, path, body])).toEqual([
        ['PUT', '/api/permissions/mode', { mode }],
      ])
      expect(useSettingsStore.getState().autoModeOptInAccepted).toBe(false)
    }
  })

  it('keeps the last acknowledged mode on denial or a mismatched reply and permits retry', async () => {
    const request = connect(false)
    useSettingsStore.setState({ permissionMode: 'dontAsk' })
    render(<GeneralSettings />)
    const trigger = screen.getByRole('button', { name: '不询问' })
    const choose = () => {
      fireEvent.click(trigger)
      expect(screen.queryByRole('menuitem', { name: /不询问/ })).toBeNull()
      fireEvent.click(screen.getByRole('menuitem', { name: /询问权限/ }))
    }
    let finish!: (response: Response) => void
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    choose()
    expect(trigger).toBeDisabled()
    expect(useSettingsStore.getState().permissionMode).toBe('dontAsk')
    await act(async () => finish(Response.json({ message: 'private detail' }, { status: 403 })))
    expect(screen.getByRole('alert')).toHaveTextContent('操作失败，请重试。')
    expect(trigger).toBeEnabled()
    request.mockResolvedValueOnce(Response.json({ ok: true, mode: 'plan' }))
    choose()
    await waitFor(() => expect(trigger).toBeEnabled())
    expect(screen.getByRole('alert')).toBeVisible()
    expect(useSettingsStore.getState().permissionMode).toBe('dontAsk')
    choose()
    await waitFor(() => expect(trigger).toHaveAccessibleName('询问权限'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(useSettingsStore.getState().permissionMode).toBe('default')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it.each([200, 403])('ignores a late permission reply from the previous phone host (%s)', async status => {
    const reply = Promise.withResolvers<Response>()
    const previous = connect(false).mockReturnValueOnce(reply.promise)
    useSettingsStore.setState({ permissionMode: 'dontAsk' })
    render(<GeneralSettings />)
    fireEvent.click(screen.getByRole('button', { name: '不询问' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /询问权限/ }))
    expect(previous).toHaveBeenCalledExactlyOnceWith('PUT', '/api/permissions/mode', expect.any(AbortSignal), { mode: 'default' })

    const current = connect(true)
    act(() => {
      endConnection()
      useSettingsStore.setState({ permissionMode: 'plan' })
    })
    expect(screen.getByRole('button', { name: '计划模式' })).toBeEnabled()
    await act(async () => {
      reply.resolve(Response.json({ ok: status === 200, mode: 'default' }, { status }))
    })
    expect(useSettingsStore.getState().permissionMode).toBe('plan')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(current).not.toHaveBeenCalled()
  })

  it('keeps public preferences and the read-only legacy mode visible when browser access is denied', async () => {
    const request = connect(false, true)
    request.mockResolvedValueOnce(new Response(null, { status: 403 }))
    useSettingsStore.setState({ permissionMode: 'dontAsk' })
    await act(async () => { render(<GeneralSettings />) })
    expect(screen.getByText('只读')).toBeVisible()
    expect(screen.getByText('不询问')).toBeVisible()
    expect(screen.queryByRole('button', { name: '不询问' })).toBeNull()
    expect(screen.queryByText('浏览器操作')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([['GET', '/api/browser-use']])
  })

  it('ignores a late browser grant after the replacement host denies access', async () => {
    const reply = Promise.withResolvers<Response>()
    const previous = connect(false, true).mockReturnValueOnce(reply.promise)
    const onVisibility = vi.fn()
    render(<GeneralSettings onBrowserVisibilityChange={onVisibility} />)
    const current = connect(false, true).mockResolvedValueOnce(new Response(null, { status: 403 }))
    await act(async () => endConnection())
    await act(async () => {
      reply.resolve(Response.json({ enabled: true, driver: 'system', revision: 3 }))
    })
    expect(onVisibility).not.toHaveBeenCalledWith(true)
    expect(screen.queryByRole('switch', { name: '允许操作浏览器' })).toBeNull()
    for (const request of [previous, current]) {
      expect(request).toHaveBeenCalledExactlyOnceWith('GET', '/api/browser-use', expect.any(AbortSignal), undefined)
    }
  })

  it('confirms the granted public browser switch and removes it on revocation without losing preferences', async () => {
    const path = '/api/browser-use'
    const status = { enabled: true, driver: 'system', revision: 3 }
    const request = connect(false, true)
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json({ ...status, enabled: false, revision: 4 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    const onVisibility = vi.fn()
    render(<GeneralSettings onBrowserVisibilityChange={onVisibility} />)
    const toggle = await screen.findByRole('switch', { name: '允许操作浏览器' })
    expect(onVisibility).toHaveBeenLastCalledWith(true)
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('radio', { name: '系统浏览器' })).toBeNull()
    expect(screen.queryByPlaceholderText(/devtools\/browser/)).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    fireEvent.click(toggle)
    expect(screen.getByRole('dialog')).toHaveTextContent('允许操作系统浏览器？')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(request).toHaveBeenCalledTimes(2)
    fireEvent.click(toggle)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '启用' }))
    await waitFor(() => expect(toggle).not.toBeInTheDocument())
    expect(onVisibility).toHaveBeenLastCalledWith(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('默认会话权限')).toBeVisible()
    expect(request.mock.calls.map(([method, url, , body]) => [method, url, body])).toEqual([
      ['GET', path, undefined],
      ['PUT', path, { enabled: false, revision: 3, confirmed: false }],
      ['PUT', path, { enabled: true, revision: 4, confirmed: true }],
    ])
  })

  it('reports a rejected response-language edit and restores the host value', async () => {
    const request = connect(true)
    await useSettingsStore.getState().fetchAll()
    request.mockResolvedValueOnce(Response.json({ message: 'private detail' }, { status: 403 }))
    render(<GeneralSettings />)
    const trigger = screen.getByRole('button', { name: '回复语言' })
    fireEvent.click(trigger)
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: '默认（英语）' })) })
    expect(trigger).toHaveTextContent('zh-CN')
    expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: '操作失败，请重试。' })
  })

  it('locks the style picker until the phone host replies and restores the last style on failure', async () => {
    const request = connect(false)
    await useSettingsStore.getState().fetchAll()
    render(<GeneralSettings />)
    let finish!: (result: Response) => void
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const style = screen.getByRole('button', { name: '选择输出风格' })
    fireEvent.click(style)
    fireEvent.click(screen.getByRole('option', { name: /解释型/ }))
    expect(style).toBeDisabled()
    await act(async () => finish(Response.json({ message: 'private host detail' }, { status: 403 })))
    expect(style).toBeEnabled()
    expect(style).toHaveTextContent('Custom voice')
    expect(screen.getByRole('alert')).toHaveTextContent('操作失败，请重试。')
  })
})
