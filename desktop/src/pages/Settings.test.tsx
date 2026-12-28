import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as notifications from '@/lib/desktopNotifications'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useProviderStore } from '@/stores/providerStore'
import * as phone from '@/lib/phoneWorkspace'
import { settingsApi } from '@/api/settings'
import { computerUseApi } from '@/api/computerUse'
import { useUIStore } from '@/stores/uiStore'
import { Settings } from './Settings'

const scrolled: HTMLElement[] = []
const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

beforeEach(() => {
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
  scrolled.length = 0
  if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  Reflect.deleteProperty(window, 'desktopHost')
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  localStorage.removeItem('agentmates-active-settings-tab')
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
