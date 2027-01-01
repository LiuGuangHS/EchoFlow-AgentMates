import '@testing-library/jest-dom'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as notifications from '@/lib/desktopNotifications'
import * as recorder from '@/features/voiceInput/recorder'
import { useAgentStore } from '@/stores/agentStore'
import { useMemoryStore } from '@/stores/memoryStore'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useProviderStore } from '@/stores/providerStore'
import { usePluginStore } from '@/stores/pluginStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSkillStore } from '@/stores/skillStore'
import { useVoiceInputStore } from '@/stores/voiceInputStore'
import { useWorkbenchPreferences } from '@/stores/workbenchPreferences'
import * as phone from '@/lib/phoneWorkspace'
import { settingsApi } from '@/api/settings'
import { api } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { computerUseApi } from '@/api/computerUse'
import type { composerReferencesApi } from '@/api/composerReferences'
import type { VoiceCatalog } from '@/api/voice'
import { useUIStore } from '@/stores/uiStore'
import type { SavedProvider } from '@/types/provider'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'
import { Settings } from './Settings'
import { canChooseDefaultModel } from './settings/settingsNavigation'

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
  usePluginStore.setState(usePluginStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSkillStore.setState(useSkillStore.getInitialState(), true)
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
  expect(rail.queryByRole('button', { name: /手机功能|后台活动/ })).toBeNull()
})

it('locates the desktop prompt history switch by its title and description', async () => {
  render(<Settings />)
  const title = '用上下方向键翻阅输入历史'
  for (const query of [title, '用于移动光标']) {
    await search(query)
    expect(screen.getByRole('switch', { name: title })).toHaveFocus()
  }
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
  expect(directory.getByRole('button', { name: 'MCP' })).toBeVisible()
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

it.each(['lan', 'remote'])('uses the installed reference catalog for both extension tabs on %s', async host => {
  const { workspace } = connectSettings(host)
  const catalog: Awaited<ReturnType<typeof composerReferencesApi.list>> = {
    skills: [{ kind: 'skill', id: 'notes', name: 'notes', displayName: 'Notes', source: 'user', modelText: 'Notes', description: '' }],
    plugins: [{ kind: 'plugin', id: 'docs', name: 'docs', displayName: 'Docs', source: 'plugin', modelText: 'Docs', description: '' }],
  }
  const request = vi.spyOn(workspace, 'request').mockImplementation(async (method, path) => {
    if (method === 'GET' && path === '/api/settings/user') return Response.json({})
    if (method === 'GET' && path === '/api/skills/mentions') return Response.json(catalog)
    return new Response(null, { status: 403 })
  })
  useUIStore.setState({ activeSettingsTab: 'skills' })
  await act(async () => { render(<Settings />) })
  const frame = within(screen.getByTestId('settings-page-frame'))
  expect(frame.getByText('Notes')).toBeVisible()
  expect(frame.queryByText('Docs')).toBeNull()
  await search('插件')
  expect(frame.getByText('Docs')).toBeVisible()
  expect(frame.queryByText('Notes')).toBeNull()
  act(() => {
    workspace.connected = false
    endConnection()
  })
  expect(frame.queryByText('Docs')).toBeNull()
  expect(request.mock.calls.map(([method, path]) => `${method} ${path}`).sort()).toEqual([
    'GET /api/settings/user', 'GET /api/skills/mentions', 'GET /api/skills/mentions',
  ])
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

function connectSettings(host: string, connected = true) {
  Reflect.deleteProperty(window, 'desktopHost')
  const postMessage = vi.fn()
  const workspace = new phone.PhoneWorkspace({ postMessage })
  workspace.connected = connected
  if (host === 'local') workspace.projectRoot = '/app/project'
  workspace.remote = host === 'remote'
  workspace.voice = host !== 'local'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  useUIStore.setState({ activeSettingsTab: 'runtime' })
  return { workspace, postMessage }
}

const modelProvider: SavedProvider = {
  id: 'fixture', presetId: 'custom', name: 'Fixture', apiKey: '', hasApiKey: true,
  baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic',
  models: { main: 'offline', haiku: 'offline', opus: 'offline', sonnet: 'offline' },
}

it('checks the active catalog and desktop account binding before offering Default model', () => {
  const account: SavedProvider = {
    ...modelProvider, hasApiKey: false,
    credentialSource: {
      kind: 'echoflowsihub-app-oauth', subject: 'user', bindingId: 'binding',
      models: [{ id: 'offline', protocol: 'anthropic_messages' }],
    },
  }
  const state = { ...useProviderStore.getState(), hasLoadedProviders: true, providers: [account], activeId: account.id }
  const options = { hasModels: true, catalogName: account.name, workspace: null, restricted: false }
  const oauthAccount = { loggedIn: true, subject: 'user', bindingId: 'binding', expiresAt: 4_000_000_000 } as const
  expect(canChooseDefaultModel(state, options)).toBe(false)
  expect(canChooseDefaultModel(state, { ...options, oauthAccount: { ...oauthAccount, bindingId: 'old' } })).toBe(false)
  expect(canChooseDefaultModel(state, { ...options, oauthAccount })).toBe(true)
  expect(canChooseDefaultModel(state, { ...options, oauthAccount, catalogId: 'previous' })).toBe(false)
  expect(canChooseDefaultModel(state, { ...options, restricted: true })).toBe(true)
})

it.each(['local', 'lan', 'remote'])('waits for the current provider visit and focuses the Default model selector on %s', async host => {
  const { workspace } = connectSettings(host)
  const request = vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  let finish!: () => void
  const loading = new Promise<void>(resolve => { finish = resolve })
  const fetchProviders = vi.fn(() => loading)
  const model = { id: 'offline', name: 'Offline', description: '', context: '' }
  const activeId = host === 'local' ? modelProvider.id : null
  useProviderStore.setState({
    fetchProviders, activeId, hasLoadedProviders: true, providers: activeId ? [modelProvider] : [],
  })
  useSettingsStore.setState({
    availableModels: [model], currentModel: model, modelCatalogProviderId: activeId,
    activeProviderName: activeId ? modelProvider.name : null,
  })
  await act(async () => { render(<Settings />) })
  await search('默认模型', host === 'local')
  expect(useUIStore.getState().activeSettingsTab).toBe('providers')
  expect(screen.queryByRole('button', { name: '默认模型' })).toBeNull()
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  fireEvent.change(input, { target: { value: '默认模型' } })
  const results = within(screen.getByRole('listbox'))
  expect(results.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  await act(async () => finish())
  expect(results.getByRole('option')).toHaveTextContent('默认模型')
  act(() => useSettingsStore.setState({ modelCatalogProviderId: 'previous' }))
  expect(results.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(screen.queryByRole('button', { name: '默认模型' })).toBeNull()
  act(() => useSettingsStore.setState({ modelCatalogProviderId: activeId }))
  await search('默认模型')
  expect(screen.getByRole('button', { name: '默认模型' })).toHaveFocus()
  expect(fetchProviders).toHaveBeenCalledOnce()
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual(
    host === 'local' ? [] : [['GET', '/api/settings/user']],
  )
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('drops the pending Default model focus when the connection changes during provider refresh', async () => {
  const { workspace } = connectSettings('lan')
  vi.spyOn(workspace, 'request').mockImplementation(async () => Response.json({}))
  const catalog = {
    availableModels: [{ id: 'offline', name: 'Offline', description: '', context: '' }],
    activeProviderName: modelProvider.name, modelCatalogProviderId: modelProvider.id,
  }
  const providers = { activeId: modelProvider.id, providers: [modelProvider], hasLoadedProviders: true }
  let finish!: () => void
  const previous = new Promise<void>(resolve => { finish = resolve })
  useProviderStore.setState({ ...providers, fetchProviders: () => previous })
  useSettingsStore.setState(catalog)
  await act(async () => { render(<Settings />) })
  await search('默认模型')
  expect(useUIStore.getState().activeSettingsTab).toBe('providers')
  expect(screen.queryByRole('button', { name: '默认模型' })).toBeNull()

  // The new host can have the very same provider and model IDs.
  await act(async () => {
    endConnection()
    useProviderStore.setState({ ...providers, fetchProviders: async () => {} })
    useSettingsStore.setState(catalog)
  })
  await act(async () => finish())
  const selector = screen.getByRole('button', { name: '默认模型' })
  expect(selector).toBeVisible()
  expect(selector).not.toHaveFocus()
  expect(scrolled).toHaveLength(0)
  await search('默认模型')
  expect(selector).toHaveFocus()
})

it.each(['desktop', 'local', 'lan', 'remote'])('focuses Add Model itself without opening a dialog on %s', async host => {
  if (host !== 'desktop') {
    const { workspace } = connectSettings(host)
    vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  }
  useProviderStore.setState({ fetchProviders: async () => {} })
  await act(async () => { render(<Settings />) })
  await search('添加模型', host === 'local')
  const button = screen.getByRole('button', { name: '添加模型' })
  expect(button).toHaveFocus()
  expect(screen.queryByRole('dialog')).toBeNull()
  await search('模型配置 添加模型')
  expect(button).toHaveFocus()
  expect(useUIStore.getState().activeSettingsTab).toBe('providers')
})

it('withdraws provider search results while the desktop sign-in pane blocks the controls', async () => {
  let cancel!: () => void
  const login = new Promise<'cancelled'>(resolve => { cancel = () => resolve('cancelled') })
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
    echoFlow: { ...browserHost.echoFlow, openLogin: () => login, cancelLogin: async () => cancel() },
  }
  useUIStore.setState({ activeSettingsTab: 'providers' })
  useProviderStore.setState({ fetchProviders: async () => {}, hasLoadedProviders: true, activeId: null })
  useSettingsStore.setState({ availableModels: [{ id: 'offline', name: 'Offline', description: '', context: '' }] })
  await act(async () => { render(<Settings />) })
  expect(screen.getByRole('button', { name: '默认模型' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '登录主站' }))
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  for (const name of ['默认模型', '添加模型']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
    fireEvent.change(input, { target: { value: name } })
    expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  }
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消' })) })
  await search('默认模型')
  expect(screen.getByRole('button', { name: '默认模型' })).toHaveFocus()
  await search('添加模型')
  expect(screen.getByRole('button', { name: '添加模型' })).toHaveFocus()
})

it('locates the SiHub OAuth action and keeps settings usable while the system browser is open', async () => {
  let cancel!: () => void
  const login = new Promise<'cancelled'>(resolve => { cancel = () => resolve('cancelled') })
  const cancelLogin = vi.fn(async () => cancel())
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
    echoFlow: { ...browserHost.echoFlow, openLogin: () => login, cancelLogin },
  }
  useUIStore.setState({ activeSettingsTab: 'providers' })
  useProviderStore.setState({ fetchProviders: async () => {}, hasLoadedProviders: true, activeId: null })
  useSettingsStore.setState({ availableModels: [{ id: 'offline', name: 'Offline', description: '', context: '' }] })
  await act(async () => { render(<Settings />) })
  expect(screen.getByRole('button', { name: '默认模型' })).toBeVisible()
  await search('SiHub')
  const authorize = screen.getByRole('button', { name: '登录并使用' })
  expect(authorize).toHaveFocus()
  fireEvent.click(authorize)
  expect(screen.getByText('请在浏览器中完成授权。')).toBeVisible()
  for (const name of ['默认模型', '添加模型']) {
    await search(name)
    expect(screen.getByRole('button', { name })).toHaveFocus()
  }
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消' })) })
  expect(cancelLogin).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: '登录并使用' })).toHaveFocus()
  await search('默认模型')
  expect(screen.getByRole('button', { name: '默认模型' })).toHaveFocus()
  await search('添加模型')
  expect(screen.getByRole('button', { name: '添加模型' })).toHaveFocus()
})

const phoneSections = [
  ['系统通知', 'notifications'],
  ['系统权限', 'permissions'],
  ['关于', 'about'],
] as const

it.each(['local', 'lan', 'remote'])('opens native settings shortcuts without moving the current pane on %s', async host => {
  const { workspace, postMessage } = connectSettings(host)
  vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  useUIStore.getState().setActiveSettingsTab('runtime')
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: host === 'local' && query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  await act(async () => { render(<Settings />) })
  const scroller = screen.getByTestId('settings-page-frame').parentElement!
  scroller.scrollTop = 350
  const menu = screen.queryByRole('button', { name: '全部设置' })
  expect(!!menu).toBe(host === 'local')
  await search('手机设置', host === 'lan')
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'navigate', page: 'settings' }))
  postMessage.mockClear()
  for (const [name, section] of phoneSections) {
    if (menu) fireEvent.click(menu)
    const group = within(screen.getByRole('group', { name: '手机设置' }))
    const button = group.getByRole('button', { name })
    expect(button).not.toHaveAttribute('aria-current')
    fireEvent.click(button)
    expect(screen.queryByRole('dialog')).toBeNull()
    const message = JSON.stringify({ type: 'navigate', page: 'settings', section })
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(message)
    await search(name, host === 'lan')
    expect(postMessage.mock.calls).toEqual([[message], [message]])
    postMessage.mockClear()
    expect(scroller.scrollTop).toBe(350)
  }
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
  expect(localStorage.getItem('agentmates-active-settings-tab')).toBe('runtime')
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it.each(['local', 'lan', 'remote'])('keeps the active settings pane for phone directory and search actions on %s', async host => {
  const { workspace, postMessage } = connectSettings(host)
  workspace.name = 'Fixture'
  vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: host === 'local' && query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  await act(async () => { render(<Settings />) })
  const scroller = screen.getByTestId('settings-page-frame').parentElement!
  scroller.scrollTop = 350
  const menu = screen.queryByRole('button', { name: '全部设置' })
  expect(screen.queryByRole('button', { name: /切换设备/ })).toBeNull()
  for (const [name, page] of [['切换设备', 'hosts'], ['手机功能', 'dashboard'], ['后台活动', 'activity']] as const) {
    const message = JSON.stringify({ type: 'navigate', page })
    if (page !== 'hosts') {
      if (menu) fireEvent.click(menu)
      const group = within(screen.getByRole('group', { name: '手机设置' }))
      expect(group.queryByRole('button', { name: /切换设备/ })).toBeNull()
      const button = group.getByRole('button', { name: new RegExp(name) })
      expect(button).not.toHaveAttribute('aria-current')
      fireEvent.click(button)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(message)
      postMessage.mockClear()
      expect(scroller.scrollTop).toBe(350)
      expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
    }
    await search(name)
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(message)
    postMessage.mockClear()
    expect(scroller.scrollTop).toBe(350)
  }
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
  expect(localStorage.getItem('agentmates-active-settings-tab')).toBeNull()
})

it('ignores phone directory actions left over from a previous workspace', async () => {
  const { workspace, postMessage } = connectSettings('lan')
  vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  await act(async () => { render(<Settings />) })
  const group = within(screen.getByRole('group', { name: '手机设置' }))
  vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(group.getByRole('button', { name: '后台活动' }))
  expect(postMessage).not.toHaveBeenCalled()
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
})

it.each(['local', 'lan', 'remote'])('locates native settings controls in General before and after mount on %s', async host => {
  const { workspace } = connectSettings(host, false)
  const take = vi.spyOn(workspace, 'takeSettingsControl')
  const request = vi.spyOn(workspace, 'request').mockImplementation(async () => new Response(null, { status: 403 }))
  const receive = (event: WorkspaceEvent) => {
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  }
  const ready = workspace.start()
  receive({ type: 'welcome', name: 'Fixture', projectRoot: workspace.projectRoot, remote: workspace.remote })
  await ready
  const stop = await browserHost.window.onNativeMenuNavigate(target => {
    if (target === 'settings') useUIStore.getState().setPendingSettingsTab('general')
  })
  try {
    useSettingsStore.setState({
      permissionMode: 'default', currentModel: null, effortLevel: 'medium', autoQuestion: { enabled: false, timeoutMinutes: 5 },
    })
    receive({ type: 'settings', tab: 'general', control: 'permission' })
    await act(async () => { render(<StrictMode><Settings /></StrictMode>) })
    expect(take).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'general', pendingSettingsTab: null })
    const permission = host === 'remote'
      ? screen.getByRole('status', { name: '默认会话权限' })
      : screen.getByRole('button', { name: '询问权限' })
    expect(scrolled).toHaveLength(1)
    expect(scrolled.pop()).toContainElement(permission)
    expect(permission).toHaveFocus()
    if (host === 'remote') expect(permission).toHaveTextContent('只读')

    await act(async () => receive({ type: 'settings', tab: 'general', control: 'effort' }))
    const effort = screen.getByRole('button', { name: '不可调节' })
    expect(effort).toBeDisabled()
    expect(scrolled.pop()).toContainElement(effort)
    await act(async () => {
      useSettingsStore.setState({
        currentModel: {
          id: 'model', name: 'Model', description: '', context: '1m', supportedReasoningEfforts: ['low', 'medium'],
        },
      })
    })
    expect(screen.getByRole('button', { name: '默认推理强度：中' })).toHaveFocus()

    await act(async () => receive({ type: 'settings', tab: 'general', control: 'autoQuestion' }))
    const answer = screen.getByRole('switch', { name: '等待超时后自动选择答案' })
    expect(scrolled.pop()).toContainElement(answer)
    expect(answer).toHaveFocus()
    expect(answer).not.toBeChecked()
    await act(async () => receive({ type: 'settings', tab: 'general' }))
    expect(take).toHaveBeenCalledTimes(4)
    expect(scrolled).toHaveLength(0)
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  } finally {
    stop()
    window.dispatchEvent(new Event('pagehide'))
  }
})

it('drops a delayed native settings target when General reopens without a control', async () => {
  const { workspace } = connectSettings('local')
  vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  vi.spyOn(workspace, 'takeSettingsControl').mockReturnValueOnce('settings.general.effortDefaultLabel')
  useSettingsStore.setState({ currentModel: null })
  useUIStore.getState().setPendingSettingsTab('general')
  await act(async () => { render(<Settings />) })
  expect(scrolled).toHaveLength(1)
  expect(scrolled.pop()).toContainElement(screen.getByRole('button', { name: '不可调节' }))
  await act(async () => useUIStore.getState().setPendingSettingsTab('general'))
  expect(scrolled).toHaveLength(0)
})

it.each(['lan', 'remote'])('distinguishes the read-only voice section from its language row on %s', async host => {
  const { workspace } = connectSettings(host)
  const catalog: VoiceCatalog = {
    supported: true,
    providers: [{
      info: { id: 'sensevoice-local', name: 'SenseVoice', location: 'local', languages: ['auto'] },
      preparation: { phase: 'ready' },
    }],
    preferences: {
      enabled: true, providerId: 'sensevoice-local', language: 'auto', downloadSource: 'auto',
      correctionEnabled: false, correctionProviderId: null, correctionModelId: null,
    },
    limits: { maxAudioSeconds: 60, maxAudioBytes: 5_000_000 },
    correction: { defaultTarget: null, target: null },
  }
  vi.spyOn(recorder, 'isVoiceCaptureSupported').mockReturnValue(false)
  const request = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json(catalog))
  await act(async () => { render(<Settings />) })
  await search('语音输入')
  await search('语音输入 语言')
  const language = screen.getByRole('status', { name: '语言' })
  expect(language).toHaveFocus()
  expect(language).toHaveTextContent('只读')
  await search('识别模型')
  expect(screen.getByRole('heading', { name: '识别模型' })).toHaveFocus()
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/api/settings/user'], ['GET', '/api/voice/catalog'],
  ])
})

it.each(['local', 'lan', 'remote'])('opens phone MCP status and locates the selected session on %s', async host => {
  const { workspace } = connectSettings(host)
  const chat = {
    id: '11111111-1111-4111-8111-111111111111', title: 'Project', messageCount: 1,
    createdAt: '', modifiedAt: '', workDir: '/app/project', projectPath: '/app/project', workDirExists: true,
  }
  useSessionStore.setState({ sessions: [chat], activeSessionId: chat.id })
  const request = vi.spyOn(workspace, 'request')
  if (host !== 'local') request.mockResolvedValueOnce(Response.json({}))
  request.mockResolvedValueOnce(Response.json({
    active: true,
    status: {
      sessionId: chat.id, workDir: chat.workDir, permissionMode: 'default',
      mcpServers: [{ name: 'Project tools', status: 'connected' }],
    },
  }))
  await act(async () => { render(<Settings />) })
  const group = screen.getByRole('group', { name: '能力扩展' })
  await act(async () => { fireEvent.click(within(group).getByRole('button', { name: 'MCP' })) })
  expect(screen.getByText('Project tools')).toBeVisible()
  await search('MCP 连接')
  const picker = screen.getByRole('combobox', { name: '选择会话' })
  expect(picker).toHaveFocus()
  expect(picker).toHaveValue(chat.id)
  await search('MCP 服务', true)
  expect(picker).toHaveFocus()
  expect(useSessionStore.getState().activeSessionId).toBe(chat.id)
  expect(screen.queryByRole('button', { name: /添加服务|编辑|导入|重连/ })).toBeNull()
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ...(host === 'local' ? [] : [['GET', '/api/settings/user']]),
    ['GET', `/api/sessions/${chat.id}/inspection?statusOnly=1`],
  ])
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('locates local phone network and data settings without exposing desktop credentials or cleanup', async () => {
  const { workspace } = connectSettings('local')
  const request = vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  await act(async () => { render(<Settings />) })
  await search('AI 请求超时')
  expect(screen.getByRole('spinbutton', { name: 'AI 请求超时' })).toHaveFocus()
  expect(screen.queryByText('手动代理')).toBeNull()
  expect(document.querySelector('input[type="password"]')).toBeNull()
  await search('跳过 WebFetch 域名预检')
  expect(screen.getByRole('checkbox', { name: /跳过 WebFetch 域名预检/ })).toHaveFocus()
  expect(useUIStore.getState().activeSettingsTab).toBe('network')
  await search('本地请求脱敏')
  expect(screen.getByRole('switch', { name: '对服务商请求启用本地脱敏' })).toHaveFocus()
  expect(useUIStore.getState().activeSettingsTab).toBe('data')
  expect(screen.queryByText(/^(会话记录|数据迁移)$/)).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it.each(['lan', 'remote'])('discards pending local settings without changing the visible tab on %s', async host => {
  const { workspace } = connectSettings(host)
  const request = vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  useUIStore.getState().setActiveSettingsTab('runtime')
  useUIStore.getState().setPendingSettingsTab('network')
  await act(async () => { render(<Settings />) })
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
  await act(async () => useUIStore.getState().setPendingSettingsTab('data'))
  expect(useUIStore.getState()).toMatchObject({ activeSettingsTab: 'runtime', pendingSettingsTab: null })
  expect(localStorage.getItem('agentmates-active-settings-tab')).toBe('runtime')
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  for (const query of ['AI 请求超时', '本地请求脱敏', '启用精简模式', '跳过 WebFetch 域名预检', '浏览器操作']) {
    fireEvent.change(input, { target: { value: query } })
    expect(screen.getByRole('option'), query).toHaveAttribute('aria-disabled', 'true')
  }
  expect(request).toHaveBeenCalledExactlyOnceWith('GET', '/api/settings/user', expect.any(AbortSignal), undefined)
})

it('locates local phone automation controls from the editable store without refetching defaults', async () => {
  const { workspace } = connectSettings('local')
  const request = vi.spyOn(workspace, 'request').mockResolvedValue(Response.json({}))
  useSettingsStore.setState({ agentTeamsEnabled: false, autoDreamEnabled: true, leanModeEnabled: true })
  await act(async () => { render(<Settings />) })
  for (const tab of ['运行时管理', '通用']) {
    await search(tab)
    await search('智能体团队')
    const teams = screen.getByRole('switch', { name: '启用 智能体团队' })
    expect(teams).toHaveFocus()
    expect(teams).not.toBeChecked()
    await search('自动做梦')
    const dream = screen.getByRole('switch', { name: '启用自动做梦' })
    expect(dream).toHaveFocus()
    expect(dream).toBeChecked()
  }
  for (const title of ['自动压缩阈值（%）', '输出截断后重试', '普通 SubAgent 并发上限']) {
    await search(title)
    expect(screen.getByLabelText(title)).toHaveFocus()
  }
  await search('启用精简模式')
  expect(screen.getByRole('switch', { name: '启用精简模式' })).toHaveFocus()
  expect(request).not.toHaveBeenCalled()
})

it.each(['lan', 'remote'])('shows the same read-only automation settings on Runtime and General on %s', async host => {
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

it.each(['lan', 'remote'])('indexes paired Lean and preflight values only in General on %s', async host => {
  const { workspace } = connectSettings(host)
  const request = vi.spyOn(workspace, 'request').mockImplementation(async (_, path) =>
    path === '/api/settings/user'
      ? Response.json({ leanModeEnabled: true, skipWebFetchPreflight: false })
      : new Response(null, { status: 403 }))
  await act(async () => { render(<Settings />) })
  expect(screen.queryByRole('button', { name: /^(网络|数据与存储)$/ })).toBeNull()
  for (const [title, text] of [['启用精简模式', '已启用只读'], ['跳过 WebFetch 域名预检', '已禁用只读']] as const) {
    await search(title)
    expect(useUIStore.getState().activeSettingsTab).toBe('general')
    const value = screen.getByRole('status', { name: title })
    expect(value).toHaveTextContent(text)
    expect(value).toHaveFocus()
    expect(screen.queryByRole('switch', { name: title })).toBeNull()
  }
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/api/settings/user'],
    ...(host === 'remote' ? [['GET', '/api/browser-use']] : []),
  ])
})

it('clears paired search results on reconnect and ignores non-boolean flags', async () => {
  const { workspace } = connectSettings('lan')
  const request = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(Response.json({ leanModeEnabled: false, skipWebFetchPreflight: true }))
    .mockResolvedValueOnce(Response.json({ leanModeEnabled: 'true', skipWebFetchPreflight: 0 }))
  await act(async () => { render(<Settings />) })
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  fireEvent.change(input, { target: { value: '启用精简模式' } })
  expect(screen.getByRole('option')).toHaveTextContent('启用精简模式')
  await act(async () => endConnection())
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  fireEvent.change(input, { target: { value: '跳过 WebFetch 域名预检' } })
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(request).toHaveBeenCalledTimes(2)
})

it('indexes the remote browser switch only while General reports access', async () => {
  const { workspace } = connectSettings('remote')
  let grant!: (response: Response) => void
  const loading = new Promise<Response>(resolve => { grant = resolve })
  const request = vi.spyOn(workspace, 'request').mockImplementation(async (method, path) => {
    if (path === '/api/settings/user') return Response.json({})
    return method === 'GET' ? loading : new Response(null, { status: 403 })
  })
  await act(async () => { render(<Settings />) })
  await search('通用')
  const input = screen.getByRole('combobox', { name: '搜索设置' })
  fireEvent.change(input, { target: { value: '浏览器操作' } })
  expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  await act(async () => grant(Response.json({ enabled: true, driver: 'system', revision: 3 })))
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /浏览器操作/ }))
  const toggle = screen.getByRole('switch', { name: '允许操作浏览器' })
  expect(toggle).toHaveFocus()
  await search('允许操作浏览器')
  expect(toggle).toHaveFocus()
  await act(async () => { fireEvent.click(toggle) })
  expect(toggle).not.toBeInTheDocument()
  fireEvent.change(input, { target: { value: '浏览器操作' } })
  expect(within(screen.getByRole('listbox')).getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/api/settings/user'], ['GET', '/api/browser-use'], ['PUT', '/api/browser-use'],
  ])
})

it('indexes only boolean settings from the current phone and ignores a retired host response', async () => {
  const { workspace } = connectSettings('lan')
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

  const denied = connectSettings('lan').workspace
  vi.spyOn(denied, 'request').mockResolvedValue(new Response(null, { status: 403 }))
  await act(async () => { view.rerender(<Settings />) })
  expect(dream).not.toBeInTheDocument()
  expect(screen.queryByRole('status', { name: /智能体团队|自动做梦/ })).toBeNull()
  fireEvent.change(input, { target: { value: '自动做梦' } })
  expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  expect(screen.getByRole('switch', { name: '等待超时后自动选择答案' })).toBeEnabled()
})

it.each(['local', 'lan', 'remote'])('uses only supported reads when opening every settings tab on %s', async host => {
  const { workspace, postMessage } = connectSettings(host)
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), locale: 'zh' }, true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  const responses: Record<string, unknown> = {
    ...(host !== 'local' && { '/api/settings/user': { agentTeamsEnabled: true } }),
    '/api/providers': { providers: [], activeId: null },
    '/api/agents': { activeAgents: [], allAgents: [] },
    '/api/activity-stats': { stats: {
      totalSessions: 0, activeDays: 0, dailyActivity: [], dailyModelTokens: [], modelUsage: {},
      streaks: { currentStreak: 0, longestStreak: 0 },
    } },
    ...(host === 'local' ? {
      '/api/skills': { skills: [] },
      '/api/plugins': { plugins: [], marketplaces: [], summary: { total: 0, enabled: 0, errorCount: 0, marketplaceCount: 0 } },
      '/api/memory/projects': { projects: [] },
      '/api/activity-stats/rolling': { windowHours: 5, totalTokens: 0 },
    } : {
      '/api/skills/mentions': { skills: [], plugins: [] },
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
  if (host === 'local') {
    expect(screen.getByRole('switch', { name: '启用 智能体团队' })).toBeChecked()
    expect(screen.getByRole('switch', { name: '启用自动做梦' })).not.toBeChecked()
  } else {
    expect(screen.getByRole('status', { name: '智能体团队' })).toHaveTextContent('已启用只读')
  }
  expect(screen.queryByRole('status', { name: '自动做梦' })).toBeNull()
  const navigation = within(screen.getByRole('navigation'))
  const native = navigation.getByRole('group', { name: '手机设置' })
  for (const name of ['网络', '数据与存储', '记忆']) {
    expect(!!navigation.queryByRole('button', { name }), name).toBe(host === 'local')
  }
  for (const name of ['语音输入', 'Computer Use']) {
    expect(!!navigation.queryByRole('button', { name }), name).toBe(host !== 'local')
  }
  for (const group of navigation.getAllByRole('group')) {
    for (const tab of within(group).getAllByRole('button')) {
      await act(async () => { fireEvent.click(tab) })
      if (group === native) expect(tab).not.toHaveAttribute('aria-current')
      else expect(tab).toHaveAttribute('aria-current', 'page')
    }
  }
  expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
    { type: 'navigate', page: 'settings' },
    ...phoneSections.map(([, section]) => ({ type: 'navigate', page: 'settings', section })),
    { type: 'navigate', page: 'dashboard' },
    { type: 'navigate', page: 'activity' },
  ])
  const reads = request.mock.calls.map(([method, path]) => `${method} ${path.split('?')[0]}`)
  expect(new Set(reads)).toEqual(new Set(Object.keys(responses).map(path => 'GET ' + path)))
  if (host === 'local') {
    for (const path of ['/api/skills', '/api/plugins']) {
      expect(request.mock.calls.some(([, url]) => url === path + '?cwd=%2Fapp%2Fproject')).toBe(true)
    }
  }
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
  expect(screen.queryByRole('switch', { name: '用上下方向键翻阅输入历史' })).toBeNull()
  fireEvent.change(side, { target: { value: 'right' } })
  expect(useWorkbenchPreferences.getState().sidebarPosition).toBe('right')
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({
    type: 'preference', key: 'echoflow-sidebar-position', value: 'right',
  }))
  await search('运行时管理')
  await search('侧栏位置')
  expect(screen.getByRole('combobox', { name: '侧栏位置' })).toHaveValue('right')
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ...(host === 'local' ? [] : [['GET', '/api/settings/user']]),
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
