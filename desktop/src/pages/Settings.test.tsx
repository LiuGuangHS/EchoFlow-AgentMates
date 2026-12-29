import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as notifications from '@/lib/desktopNotifications'
import { useAgentStore } from '@/stores/agentStore'
import { useMemoryStore } from '@/stores/memoryStore'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useProviderStore } from '@/stores/providerStore'
import { useVoiceInputStore } from '@/stores/voiceInputStore'
import { useWorkbenchPreferences } from '@/stores/workbenchPreferences'
import * as phone from '@/lib/phoneWorkspace'
import { settingsApi } from '@/api/settings'
import { api } from '@/api/client'
import { computerUseApi } from '@/api/computerUse'
import { composerReferencesApi } from '@/api/composerReferences'
import { useUIStore } from '@/stores/uiStore'
import { Settings } from './Settings'

const scrolled: HTMLElement[] = []
const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  window.desktopHost = { ...browserHost, isDesktop: true, kind: 'electron' }
  useUIStore.setState({ activeSettingsTab: 'network', pendingSettingsTab: null, followSystemTheme: false })
  useSettingsStore.setState({ locale: 'zh', fetchOutputStyles: async () => {}, fetchAppMode: async () => {} })
  useOpenTargetStore.setState({ ensureTargets: async () => {} })
  vi.spyOn(notifications, 'getDesktopNotificationPermission').mockResolvedValue('default')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value(this: HTMLElement) {
      if (screen.getByTestId('settings-page-frame').contains(this)) scrolled.push(this)
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  scrolled.length = 0
  if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  Reflect.deleteProperty(window, 'desktopHost')
  vi.restoreAllMocks()
  useAgentStore.setState(useAgentStore.getInitialState(), true)
  useMemoryStore.setState(useMemoryStore.getInitialState(), true)
  useVoiceInputStore.setState(useVoiceInputStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useWorkbenchPreferences.setState(useWorkbenchPreferences.getInitialState(), true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  localStorage.removeItem('agentmates-active-settings-tab')
  localStorage.removeItem('echoflow-sidebar-position')
})

it('keeps About outside the five desktop groups', () => {
  render(<Settings />)
  const rail = within(screen.getByRole('navigation'))
  expect(rail.getAllByRole('group')).toHaveLength(5)
  expect(rail.getByRole('button', { name: '关于' }).closest('[role="group"]')).toBeNull()
  expect(rail.getAllByRole('button')).toHaveLength(22)
})

it.each([true, false])('opens model configuration inside the desktop settings tab on Android (local=%s)', async local => {
  Reflect.deleteProperty(window, 'desktopHost')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = local ? '/phone/projects' : undefined
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const navigate = vi.spyOn(workspace, 'navigate')
  useUIStore.setState({ pendingSettingsTab: 'providers' })
  useProviderStore.setState({ fetchProviders: async () => {} })
  await act(async () => { render(<Settings />) })
  const frame = screen.getByTestId('settings-page-frame')
  expect(within(frame).getByRole('button', { name: '添加模型' })).toBeVisible()
  expect(!!within(frame).queryByRole('tab', { name: /官方登录/ })).toBe(!local)
  expect(navigate).not.toHaveBeenCalled()
  const navigation = within(screen.getByRole('navigation', { name: '设置' }))
  expect(navigation.getByRole('combobox', { name: '搜索设置' })).toHaveClass('h-11')
  expect(within(frame).getByRole('button', { name: '添加模型' })).toHaveClass('min-h-11')
  const models = navigation.getByRole('group', { name: '模型与运行' })
  expect(within(models).getByRole('button', { name: '模型配置' })).toHaveAttribute('aria-current', 'page')
  const preferences = navigation.getByRole('group', { name: '偏好' })
  fireEvent.click(within(preferences).getByRole('button', { name: '通用' }))
  expect(useUIStore.getState().activeSettingsTab).toBe('general')
  await search('模型配置')
  expect(within(frame).getByRole('button', { name: '添加模型' })).toBeVisible()
  expect(navigate).not.toHaveBeenCalled()
  const input = navigation.getByRole('combobox', { name: '搜索设置' })
  fireEvent.change(input, { target: { value: '终端' } })
  expect(navigation.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  fireEvent.keyDown(input, { key: 'Escape' })
  fireEvent.click(navigation.getByRole('button', { name: '手机设置' }))
  expect(navigate).toHaveBeenCalledWith('settings')
})

it('opens the same grouped settings directory on a narrow phone and starts each new page at the top', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = '/app/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  useUIStore.setState({ activeSettingsTab: 'general' })
  useProviderStore.setState({ fetchProviders: async () => {} })
  await act(async () => { render(<Settings />) })
  const frame = screen.getByTestId('settings-page-frame')
  const scroller = frame.parentElement!
  scroller.scrollTop = 430
  const menu = screen.getByRole('button', { name: '全部设置' })
  fireEvent.click(menu)
  const directory = within(screen.getByRole('dialog', { name: '全部设置' }))
  expect(directory.getByRole('button', { name: '通用' })).toHaveAttribute('aria-current', 'page')
  expect(directory.getByRole('group', { name: '能力扩展' })).toHaveTextContent('记忆')
  expect(directory.queryByRole('button', { name: '语音输入' })).toBeNull()
  await act(async () => { fireEvent.click(directory.getByRole('button', { name: '模型配置' })) })
  expect(screen.queryByRole('dialog', { name: '全部设置' })).toBeNull()
  expect(within(frame).getByRole('button', { name: '添加模型' })).toBeVisible()
  expect(scroller.scrollTop).toBe(0)
  fireEvent.click(menu)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '全部设置' })).toBeNull()
  expect(useUIStore.getState().activeSettingsTab).toBe('providers')
})

it.each([true, false])('saves automatic answer timing through the desktop settings controls on Android (local=%s)', async local => {
  Reflect.deleteProperty(window, 'desktopHost')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (local) workspace.projectRoot = '/app/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const save = vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  useUIStore.setState({ activeSettingsTab: 'general' })
  useSettingsStore.setState({ autoQuestion: { enabled: false, timeoutMinutes: 10 } })
  await act(async () => { render(<Settings />) })
  const toggle = screen.getByRole('switch', { name: '等待超时后自动选择答案' })
  expect(!!screen.queryByText(/这些默认设置与桌面共享/)).toBe(!local)
  fireEvent.click(toggle)
  expect(screen.getByLabelText('等待时长')).toHaveValue('10')
  fireEvent.change(screen.getByLabelText('等待时长'), { target: { value: '30' } })
  fireEvent.click(toggle)
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
  expect(save.mock.calls.map(([patch]) => patch.autoQuestion)).toEqual([
    { enabled: true, timeoutMinutes: 10 },
    { enabled: true, timeoutMinutes: 30 },
    { enabled: false, timeoutMinutes: 30 },
  ])
  expect(!!screen.queryByRole('button', { name: 'Computer Use' })).toBe(!local)
})

it('uses the installed reference catalog for each phone extension tab', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  vi.spyOn(composerReferencesApi, 'list').mockResolvedValue({
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', modelText: 'Notes', description: '' }],
    plugins: [{ kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', source: 'plugin', modelText: 'Docs', description: '' }],
  })
  useUIStore.setState({ activeSettingsTab: 'skills' })
  await act(async () => { render(<Settings />) })
  const frame = within(screen.getByTestId('settings-page-frame'))
  expect(frame.getByText('Notes')).toBeVisible()
  expect(frame.queryByText('Docs')).toBeNull()
  await search('插件')
  expect(frame.getByText('Docs')).toBeVisible()
  expect(frame.queryByText('Notes')).toBeNull()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('opens the desktop Computer Use panel on a paired phone without granting access on entry', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  const status = vi.spyOn(computerUseApi, 'getStatus').mockRejectedValue(new Error('offline'))
  const consent = vi.spyOn(computerUseApi, 'getAuthorizedApps').mockRejectedValue(new Error('offline'))
  const save = vi.spyOn(computerUseApi, 'setAuthorizedApps')
  useUIStore.setState({ pendingSettingsTab: 'computerUse' })
  await act(async () => { render(<Settings />) })
  const navigation = within(screen.getByRole('navigation', { name: '设置' }))
  expect(navigation.getByRole('button', { name: 'Computer Use' })).toHaveAttribute('aria-current', 'page')
  expect(status).toHaveBeenCalledTimes(1)
  expect(consent).toHaveBeenCalledTimes(1)
  expect(save).not.toHaveBeenCalled()
})

it.each([true, false])('locates the original appearance and language controls on Android (local=%s)', async local => {
  Reflect.deleteProperty(window, 'desktopHost')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  if (local) workspace.projectRoot = '/app/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  useUIStore.setState({ activeSettingsTab: 'providers' })
  useProviderStore.setState({ fetchProviders: async () => {} })
  await act(async () => { render(<Settings />) })
  await search('配色主题')
  expect(screen.getByRole('button', { name: '纯白' })).toHaveFocus()
  await search('语言')
  expect(screen.getByRole('radio', { name: '简体中文' })).toHaveFocus()
})

function connectSettings(host: string) {
  Reflect.deleteProperty(window, 'desktopHost')
  const postMessage = vi.fn()
  const workspace = new phone.PhoneWorkspace({ postMessage })
  workspace.connected = true
  if (host === 'local') workspace.projectRoot = '/app/project'
  workspace.remote = host === 'remote'
  workspace.voice = host !== 'local'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  useUIStore.setState({ activeSettingsTab: 'runtime' })
  return { workspace, postMessage }
}

it.each(['local', 'lan', 'remote'])('shows the same read-only automation settings on Runtime and General on %s', async host => {
  const { workspace } = connectSettings(host)
  const request = vi.spyOn(workspace, 'request').mockImplementation(async (_, path) =>
    path === '/api/settings/user'
      ? Response.json({ agentTeamsEnabled: false, autoDreamEnabled: true })
      : new Response(null, { status: 403 }))
  await act(async () => { render(<Settings />) })

  for (const tab of ['运行时管理', '通用', '运行时管理']) {
    await search(tab)
    for (const [title, value] of [['智能体团队', '已禁用只读'], ['自动做梦', '已启用只读']] as const) {
      const status = screen.getByRole('status', { name: title })
      expect(status).toHaveTextContent(value)
      await search(title, tab === '通用')
      expect(status).toHaveFocus()
    }
    expect(screen.queryByRole('switch', { name: /智能体团队|自动做梦/ })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/api/settings/user'],
    ...(host === 'remote' ? [['GET', '/api/browser-use']] : []),
  ])
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('indexes only boolean settings from the current phone and ignores a retired host response', async () => {
  const { workspace } = connectSettings('local')
  let finish!: (reply: Response) => void
  const first = vi.spyOn(workspace, 'request').mockReturnValue(new Promise(resolve => { finish = resolve }))
  const view = render(<Settings />)
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  fireEvent.change(input, { target: { value: '自动做梦' } })
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(screen.queryByRole('status', { name: '智能体团队' })).toBeNull()

  const next = connectSettings('lan').workspace
  vi.spyOn(next, 'request').mockResolvedValue(Response.json({ autoDreamEnabled: false, agentTeamsEnabled: 'true' }))
  await act(async () => { view.rerender(<Settings />) })
  expect(first.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => finish(Response.json({ agentTeamsEnabled: true, autoDreamEnabled: true })))
  expect(screen.getByRole('option')).toHaveTextContent('自动做梦')
  fireEvent.keyDown(input, { key: 'Enter' })
  const dream = screen.getByRole('status', { name: '自动做梦' })
  expect(dream).toHaveFocus()
  expect(dream).toHaveTextContent('已禁用只读')
  expect(screen.queryByRole('status', { name: '智能体团队' })).toBeNull()
  fireEvent.change(input, { target: { value: '智能体团队' } })
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')

  const denied = connectSettings('local').workspace
  vi.spyOn(denied, 'request').mockResolvedValue(new Response(null, { status: 403 }))
  await act(async () => { view.rerender(<Settings />) })
  expect(dream).not.toBeInTheDocument()
  expect(screen.queryByRole('status', { name: /智能体团队|自动做梦/ })).toBeNull()
  fireEvent.change(input, { target: { value: '自动做梦' } })
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(screen.getByRole('switch', { name: '等待超时后自动选择答案' })).toBeEnabled()
})

it.each(['local', 'lan', 'remote'])('uses only supported reads when opening every settings tab on %s', async host => {
  const { workspace } = connectSettings(host)
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), locale: 'zh' }, true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  const responses: Record<string, unknown> = {
    '/api/settings/user': { agentTeamsEnabled: true },
    '/api/providers': { providers: [], activeId: null },
    '/api/agents': { activeAgents: [], allAgents: [] },
    '/api/skills/mentions': { skills: [], plugins: [] },
    '/api/activity-stats': { stats: {
      totalSessions: 0, activeDays: 0, dailyActivity: [], dailyModelTokens: [], modelUsage: {},
      streaks: { currentStreak: 0, longestStreak: 0 },
    } },
    ...(host === 'local' ? {
      '/api/memory/projects': { projects: [] },
      '/api/activity-stats/rolling': { windowHours: 5, totalTokens: 0 },
    } : {
      '/api/desktop-ui/preferences/profile': { profile: {} },
      '/api/voice/catalog': { supported: false },
      '/api/computer-use/status': { engine: 'unsupported', cuHelper: {} },
      '/api/computer-use/authorized-apps': { enabled: false },
    }),
    ...(host === 'remote' && { '/api/browser-use': { enabled: false, revision: 2, driver: 'builtin' } }),
  }
  const request = vi.spyOn(workspace, 'request').mockImplementation(async (_, path) => {
    const body = responses[path.split('?')[0]!]
    return body ? Response.json(body) : new Response(null, { status: 404 })
  })
  await act(async () => { render(<Settings />) })
  expect(screen.getByRole('status', { name: '智能体团队' })).toHaveTextContent('已启用只读')
  expect(screen.queryByRole('status', { name: '自动做梦' })).toBeNull()
  const groups = within(screen.getByRole('navigation')).getAllByRole('group')
  for (const group of groups) {
    for (const tab of within(group).getAllByRole('button')) {
      await act(async () => { fireEvent.click(tab) })
      expect(tab).toHaveAttribute('aria-current', 'page')
    }
  }
  const reads = request.mock.calls.map(([method, path]) => `${method} ${path.split('?')[0]}`)
  expect(new Set(reads)).toEqual(new Set(Object.keys(responses).map(path => 'GET ' + path)))
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it.each(['local', 'lan', 'remote'])('locates and mirrors sidebar position from Runtime on %s', async host => {
  const { workspace, postMessage } = connectSettings(host)
  vi.stubGlobal('localStorage', workspace.preferenceStorage(localStorage))
  const request = vi.spyOn(workspace, 'request').mockImplementation(async () => new Response(null, { status: 403 }))
  await act(async () => { render(<Settings />) })

  await search('侧栏位置', host === 'lan')
  const side = screen.getByRole('combobox', { name: '侧栏位置' })
  expect(side).toHaveFocus()
  expect(useUIStore.getState().activeSettingsTab).toBe('general')
  expect(screen.queryByRole('combobox', { name: '文件链接默认操作' })).toBeNull()
  fireEvent.change(side, { target: { value: 'right' } })
  expect(useWorkbenchPreferences.getState().sidebarPosition).toBe('right')
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({
    type: 'preference', key: 'echoflow-sidebar-position', value: 'right',
  }))
  await search('运行时管理')
  await search('侧栏位置')
  expect(screen.getByRole('combobox', { name: '侧栏位置' })).toHaveValue('right')
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/api/settings/user'],
    ...(host === 'remote' ? [['GET', '/api/browser-use'], ['GET', '/api/browser-use']] : []),
  ])
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('locates phone preferences and shared runtime controls from the filtered rail', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  useSettingsStore.setState({ autoQuestion: { enabled: false, timeoutMinutes: 5 } })
  await act(async () => { render(<Settings />) })
  await search('最多保留的会话标签')
  expect(screen.getByLabelText('最多保留的会话标签')).toHaveFocus()
  await search('启动时恢复上次打开的标签')
  expect(screen.getByRole('switch', { name: '启动时恢复上次打开的标签' })).toHaveFocus()
  await search('聊天字号')
  expect(screen.getByRole('slider', { name: '聊天字号' })).toHaveFocus()
  await search('默认会话权限')
  expect(screen.getByRole('button', { name: '询问权限' })).toHaveFocus()
  await search('运行时管理')
  expect(useUIStore.getState().activeSettingsTab).toBe('runtime')
  await search('等待时长')
  expect(screen.getByRole('switch', { name: '等待超时后自动选择答案' })).toHaveFocus()
  expect(useUIStore.getState().activeSettingsTab).toBe('runtime')
  await search('关键词触发')
  expect(screen.getByRole('switch', { name: '启用 Ultracode 关键词触发' })).toHaveFocus()
})

it('keeps a pending default permission locked when moving from General to Runtime', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  useSettingsStore.setState({ permissionMode: 'default' })
  let finish!: (result: { ok: true; mode: 'plan' }) => void
  const save = vi.spyOn(settingsApi, 'setPermissionMode').mockReturnValue(new Promise(resolve => { finish = resolve }))
  await act(async () => { render(<Settings />) })
  fireEvent.click(screen.getByRole('button', { name: '询问权限' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /计划模式/ }))
  await search('运行时管理')
  expect(screen.getByRole('button', { name: '询问权限' })).toBeDisabled()
  await act(async () => finish({ ok: true, mode: 'plan' }))
  expect(screen.getByRole('button', { name: '计划模式' })).toBeEnabled()
  expect(save).toHaveBeenCalledExactlyOnceWith('plan')
})

it('focuses the public default as read-only on both pages', async () => {
  Reflect.deleteProperty(window, 'desktopHost')
  const read = vi.spyOn(api, 'get').mockResolvedValue({ enabled: false, revision: 3, driver: 'builtin' })
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  useSettingsStore.setState({ permissionMode: 'dontAsk' })
  await act(async () => { render(<Settings />) })
  for (const tab of ['通用', '运行时管理']) {
    await search(tab)
    await search('默认会话权限')
    const value = screen.getByRole('status', { name: '默认会话权限' })
    expect(value).toHaveFocus()
    expect(value).toHaveTextContent('不询问只读')
    expect(screen.queryByRole('button', { name: '不询问' })).toBeNull()
  }
  expect(read).toHaveBeenCalledExactlyOnceWith('/api/browser-use', { signal: expect.any(AbortSignal) })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

async function search(query: string, click = false) {
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  input.focus()
  fireEvent.change(input, { target: { value: query } })
  await act(async () => {
    if (click) fireEvent.click(within(screen.getByRole('listbox')).getByText(query))
    else fireEvent.keyDown(input, { key: 'Enter' })
  })
  expect(input).toHaveValue('')
}

it.each([
  ['系统通知', 'switch', '启用系统通知'],
  ['配色主题', 'button', '纯白'],
])('locates the %s group across pages and again on the same page', async (title, role, name) => {
  render(<Settings />)
  expect(within(screen.getByRole('navigation')).getByRole('button', { name: '网络' })).toHaveAttribute('aria-current', 'page')
  for (const click of [false, true]) {
    await search(title, click)
    const section = screen.getByRole('heading', { name: title, level: 3 }).closest('section')!
    expect(scrolled).toHaveLength(1)
    expect(scrolled.pop()).toBe(section)
    expect(within(section).getByRole(role, { name })).toHaveFocus()
  }
})

it('prefers a precise row over the identically named group after switching pages', async () => {
  render(<Settings />)
  await search('语言')
  const language = screen.getByRole('radio', { name: '简体中文' })
  expect(scrolled).toHaveLength(1)
  expect(scrolled[0]).toContainElement(language)
  expect(scrolled[0]).not.toContainElement(screen.getByRole('heading', { name: '语言', level: 3 }))
  expect(language).toHaveFocus()
})

it('focuses the setting rather than its adjacent help button', async () => {
  render(<Settings />)
  await search('启用思考模式')
  expect(screen.getByRole('switch', { name: '启用思考模式' })).toHaveFocus()
})

it.each([false, true])('waits for the output style on the current page unless interrupted (interrupted=%s)', async interrupted => {
  useUIStore.setState({ activeSettingsTab: 'general' })
  useSettingsStore.setState({ outputStylesLoading: true })
  render(<Settings />)
  await search('输出风格')
  const trigger = screen.getByRole('button', { name: '选择输出风格' })
  expect(trigger).toBeDisabled()
  expect(scrolled[0]).toContainElement(trigger)
  const other = screen.getByRole('switch', { name: '启用系统通知' })
  if (interrupted) {
    fireEvent.pointerDown(other)
    other.focus()
  }
  await act(async () => { useSettingsStore.setState({ outputStylesLoading: false }) })
  expect(trigger).toBeEnabled()
  expect(interrupted ? other : trigger).toHaveFocus()
  expect(scrolled).toHaveLength(1)
})

function renderWithDelayedStartup() {
  let finish!: (value: { enabled: boolean; hidden: boolean }) => void
  const loading = new Promise<{ enabled: boolean; hidden: boolean }>(resolve => { finish = resolve })
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    runtime: { ...browserHost.runtime, getLaunchAtLogin: () => loading, setLaunchAtLogin: async value => value },
  }
  render(<Settings />)
  return () => act(async () => finish({ enabled: true, hidden: false }))
}

it('locates the startup switch when the desktop preferences arrive after navigation', async () => {
  const finish = renderWithDelayedStartup()
  await search('启动时隐藏窗口')
  expect(scrolled).toHaveLength(0)
  await finish()
  const toggle = screen.getByRole('switch', { name: '启动时隐藏窗口' })
  expect(scrolled[0]).toContainElement(toggle)
  expect(toggle).toHaveFocus()
})

it('does not steal focus back when a previous search finishes late', async () => {
  const finish = renderWithDelayedStartup()
  await search('启动时隐藏窗口')
  await search('系统通知')
  const toggle = screen.getByRole('switch', { name: '启用系统通知' })
  expect(toggle).toHaveFocus()
  await finish()
  expect(screen.getByRole('switch', { name: '启动时隐藏窗口' })).toBeVisible()
  expect(scrolled).toHaveLength(1)
  expect(toggle).toHaveFocus()
})
