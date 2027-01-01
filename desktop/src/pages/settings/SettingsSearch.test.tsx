import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import type { VoiceCatalog } from '@/api/voice'
import * as recorder from '@/features/voiceInput/recorder'
import { translate } from '@/i18n'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as phone from '@/lib/phoneWorkspace'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useVoiceInputStore } from '@/stores/voiceInputStore'
import type { SavedProvider } from '@/types/provider'
import { SettingsSearch } from './SettingsSearch'
import { settingsNavigation } from './settingsNavigation'

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  vi.stubGlobal('desktopHost', {
    ...browserHost, isDesktop: true, kind: 'electron',
    runtime: { ...browserHost.runtime, getLaunchAtLogin: vi.fn(), setLaunchAtLogin: vi.fn() },
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useVoiceInputStore.setState(useVoiceInputStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

describe('SettingsSearch', () => {
  it('exposes all 22 desktop pages once in the same five groups as the rail', () => {
    const groups = settingsNavigation(null)
    expect(groups).toHaveLength(5)
    const entries = groups.flatMap(group => group.entries)
    expect(entries).toHaveLength(22)
    expect(new Set(entries.map(entry => entry.tab)).size).toBe(22)
    const select = vi.fn()
    render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox')
    for (const { tab, label } of entries) {
      fireEvent.change(input, { target: { value: translate('en', label) } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(select).toHaveBeenLastCalledWith(tab)
    }
  })

  const relay: SavedProvider = {
    id: 'relay', presetId: 'custom', name: 'Fixture', apiKey: '', hasApiKey: true,
    baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic',
    models: { main: 'offline', haiku: 'offline', opus: 'offline', sonnet: 'offline' },
  }
  const models = [{ id: 'offline', name: 'Offline', description: '', context: '' }]

  it('locates Default model only after the selected phone has a model catalog and a usable provider', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/app/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const locate = vi.fn()
    const props = { onSelect: vi.fn(), onLocate: locate }
    const view = render(<SettingsSearch {...props} />)
    const input = screen.getByRole('combobox')
    const label = translate('en', 'settings.providers.defaultModel')
    fireEvent.change(input, { target: { value: label } })
    expect(screen.queryByText(label)).not.toBeInTheDocument()
    act(() => useSettingsStore.setState({ availableModels: models, activeProviderName: relay.name }))
    expect(screen.queryByText(label)).not.toBeInTheDocument()
    act(() => useProviderStore.setState({
      hasLoadedProviders: true, activeId: relay.id, providers: [{ ...relay, hasApiKey: false }],
    }))
    expect(screen.queryByText(label)).not.toBeInTheDocument()
    act(() => useProviderStore.setState({ providers: [{ ...relay, hasModelCatalog: true }] }))
    expect(screen.queryByText(label)).not.toBeInTheDocument()
    act(() => useProviderStore.setState({ providers: [relay] }))
    expect(screen.getByText(label)).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledExactlyOnceWith('providers', label)
    view.rerender(<SettingsSearch {...props} />)
    fireEvent.change(input, { target: { value: 'SiHub' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it.each(['desktop', 'local', 'lan', 'remote'])('withdraws Default model for a stale or changing source on %s', host => {
    if (host !== 'desktop') {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (host === 'local') workspace.projectRoot = '/app/project'
      workspace.remote = host === 'remote'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    }
    const provider = host === 'lan' || host === 'remote'
      ? { ...relay, hasApiKey: false, hasModelCatalog: true }
      : relay
    const fetchProviders = vi.fn()
    const ready = {
      hasLoadedProviders: true, activeId: relay.id, providers: [provider],
      isLoading: false, isActivating: false, error: null, fetchProviders,
    }
    useProviderStore.setState(ready)
    useSettingsStore.setState({ availableModels: models, activeProviderName: relay.name })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    const label = translate('en', 'settings.providers.defaultModel')
    fireEvent.change(input, { target: { value: label } })
    expect(screen.getByText(label)).toBeVisible()
    for (const patch of [
      { isLoading: true }, { isActivating: true }, { error: 'offline' }, { hasLoadedProviders: false },
      { activeId: 'removed' }, { providers: [{ ...provider, name: 'Different catalog' }] },
    ]) {
      act(() => useProviderStore.setState({ ...ready, ...patch }))
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).not.toHaveBeenCalled()
    }
    act(() => useProviderStore.setState(ready))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledExactlyOnceWith('providers', label)
    expect(fetchProviders).not.toHaveBeenCalled()
  })

  it('accepts an older LAN account catalog but waits for desktop login confirmation', () => {
    const account: SavedProvider = {
      ...relay, hasApiKey: false,
      credentialSource: {
        kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
        models: [{ id: 'offline', protocol: 'anthropic_messages' }],
      },
    }
    useSettingsStore.setState({ availableModels: models, activeProviderName: account.name })
    useProviderStore.setState({ activeId: account.id, hasLoadedProviders: true, providers: [account] })
    const select = vi.fn()
    const view = render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'Default  model' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    view.rerender(<SettingsSearch onSelect={select} />)
    expect(screen.getByRole('option')).toHaveTextContent('Default model')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledExactlyOnceWith('providers')
  })

  it('locates the account only where a local OAuth flow is supported', () => {
    const props = { onSelect: vi.fn(), onLocate: vi.fn() }
    const view = render(<SettingsSearch {...props} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'SiHub' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    window.desktopHost = {
      ...browserHost, isDesktop: true, kind: 'electron',
      capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
    }
    view.rerender(<SettingsSearch {...props} />)
    expect(screen.getByRole('option')).toHaveTextContent('EchoFlow SiHub')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(props.onLocate).toHaveBeenCalledExactlyOnceWith('providers', 'EchoFlow SiHub')
    act(() => useProviderStore.setState({ providers: [{ ...relay, hasModelCatalog: true }] }))
    fireEvent.change(input, { target: { value: 'SiHub' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it.each([
    ['main', 'echoflowsihub.main'], ['dedicated', 'echoflowsihub.expressName'],
    ['free', 'echoflowsihub.main'], ['OAuth', 'echoflowsihub.expressName'],
  ] as const)('locates the corresponding local account for %s', (query, target) => {
    window.desktopHost = {
      ...browserHost, isDesktop: true, kind: 'electron',
      capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
    }
    const props = { onSelect: vi.fn(), onLocate: vi.fn() }
    const view = render(<SettingsSearch {...props} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: query } })
    const name = query === 'free' ? translate('en', 'settings.echoflowAPIOfficialLogin.freeTier')
      : query === 'OAuth' ? 'OAuth' : translate('en', target)
    const match = screen.getAllByRole('option').find(row => row.textContent?.includes(name))
    expect(match).toBeDefined()
    fireEvent.click(match!)
    expect(props.onLocate).toHaveBeenCalledWith('providers', translate('en', target))
    view.rerender(<SettingsSearch {...props} providerLoginActive />)
    fireEvent.change(input, { target: { value: query } })
    expect(screen.queryByRole('option', { name: new RegExp('EchoFlow SiHub') })).toBeNull()
  })

  it('uses the provider panel’s confirmed model visibility and keeps Add Model available', () => {
    const props = { onSelect: vi.fn(), onLocate: vi.fn(), activeTab: 'providers' as const }
    const view = render(<SettingsSearch {...props} defaultModelVisible />)
    const input = screen.getByRole('combobox')
    const model = translate('en', 'settings.providers.defaultModel')
    const add = translate('en', 'settings.providers.addProvider')
    fireEvent.change(input, { target: { value: model } })
    expect(screen.getByRole('option')).toHaveTextContent(model)
    view.rerender(<SettingsSearch {...props} defaultModelVisible providerLoginActive />)
    for (const value of [model, add]) {
      fireEvent.change(input, { target: { value } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
    fireEvent.change(input, { target: { value: model } })
    view.rerender(<SettingsSearch {...props} defaultModelVisible={false} />)
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: add } })
    expect(screen.getByRole('option')).toHaveTextContent(add)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(props.onLocate).toHaveBeenCalledExactlyOnceWith('providers', add)
    act(() => {
      useSettingsStore.setState({ availableModels: models, activeProviderName: relay.name, modelCatalogProviderId: 'other' })
      useProviderStore.setState({ activeId: relay.id, providers: [relay], hasLoadedProviders: true })
    })
    fireEvent.change(input, { target: { value: model } })
    view.rerender(<SettingsSearch {...props} />)
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    act(() => useSettingsStore.setState({ modelCatalogProviderId: relay.id }))
    expect(screen.getByRole('option')).toHaveTextContent(model)
    view.rerender(<SettingsSearch {...props} defaultModelVisible providerLoginActive />)
    for (const value of [model, add]) {
      fireEvent.change(input, { target: { value } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
    fireEvent.change(input, { target: { value: model } })
    view.rerender(<SettingsSearch {...props} defaultModelVisible={false} />)
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it.each(['local', 'lan', 'remote'])('routes MCP connections to the session inspector only on %s', host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    if (host === 'local') workspace.projectRoot = '/app/project'
    workspace.remote = host === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const select = vi.fn()
    const locate = vi.fn()
    render(<SettingsSearch onSelect={select} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'MCP' } })
    expect(screen.getByRole('option')).toHaveAccessibleName('Capabilities MCP')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledExactlyOnceWith('mcp')
    for (const value of ['MCP Connections', 'MCP servers']) {
      fireEvent.change(input, { target: { value } })
      fireEvent.click(screen.getByRole('option', { name: 'Capabilities ' + value }))
      expect(locate).toHaveBeenLastCalledWith('mcp', 'MCP Connections')
    }
    expect(locate).toHaveBeenCalledTimes(2)
    for (const value of ['MCP Add server', 'Connect to a custom MCP', 'MCP Edit', 'MCP Import', 'MCP Reconnect', 'Remote hosts']) {
      fireEvent.change(input, { target: { value } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
  })

  it('keeps the session connection result out of desktop MCP management', () => {
    const select = vi.fn()
    render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'MCP Connections' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: 'MCP' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledExactlyOnceWith('mcp')
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('resolves qualified phone controls and the native action in %s', locale => {
    useSettingsStore.setState({ locale })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.name = 'Fixture'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const navigate = vi.spyOn(workspace, 'navigate')
    const locate = vi.fn()
    render(<SettingsSearch activeTab="runtime" onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const [tab, key] of [['general', 'settings.general.sidebarPosition'], ['providers', 'settings.providers.addProvider']] as const) {
      const title = translate(locale, key)
      const page = translate(locale, `settings.tab.${tab}`)
      fireEvent.change(input, { target: { value: `${page}  ${title}` } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith(tab, title)
    }
    fireEvent.change(input, { target: { value: translate(locale, 'mobile.workspace.phoneSettings') } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('settings')
    const device = translate(locale, 'mobile.workspace.switchDevice', { device: workspace.name })
    fireEvent.change(input, { target: { value: device } })
    fireEvent.click(screen.getByRole('option', { name: translate(locale, 'mobile.workspace.phoneSettings') + ' ' + device }))
    expect(navigate).toHaveBeenLastCalledWith('hosts')
    fireEvent.change(input, { target: { value: translate(locale, 'settings.mcp.title') } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenLastCalledWith('mcp', translate(locale, 'slash.inspector.status.mcpConnections'))
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('distinguishes phone settings from workspace controls in %s', locale => {
    useSettingsStore.setState({ locale })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const navigate = vi.spyOn(workspace, 'navigate')
    const select = vi.fn()
    const locate = vi.fn()
    render(<SettingsSearch activeTab="runtime" onSelect={select} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    const heading = translate(locale, 'mobile.workspace.phoneSettings')
    for (const [section, key] of [
      ['notifications', 'settings.general.notificationsTitle'],
      ['permissions', 'settings.computerUse.osPermTitle'],
      ['about', 'settings.tab.about'],
    ] as const) {
      const label = translate(locale, key)
      fireEvent.change(input, { target: { value: `${heading} ${label}` } })
      expect(screen.getByRole('option')).toHaveAccessibleName(`${heading} ${label}`)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(navigate).toHaveBeenLastCalledWith('settings', section)
      expect(input).toHaveValue('')
    }
    const activity = translate(locale, 'mobile.workspace.hostActivity')
    for (const query of [activity, translate(locale, 'session.activity.section.backgroundTasks')]) {
      fireEvent.change(input, { target: { value: `${heading} ${query}` } })
      fireEvent.click(screen.getByRole('option', { name: `${heading} ${activity}` }))
      expect(navigate).toHaveBeenLastCalledWith('activity')
    }
    expect(select).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: translate(locale, 'settings.tab.activity') } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledExactlyOnceWith('activity')
    expect(navigate).toHaveBeenCalledTimes(5)
    expect(locate).not.toHaveBeenCalled()
    const permission = translate(locale, 'settings.general.defaultPermissionTitle')
    fireEvent.change(input, { target: { value: permission } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledExactlyOnceWith('runtime', permission)
  })

  it('keeps system permissions and session permissions individually selectable', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const navigate = vi.spyOn(workspace, 'navigate')
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: '权限' } })
    expect(screen.getByRole('option', { name: '手机设置 系统权限' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(navigate).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('settings', 'permissions')
    fireEvent.change(input, { target: { value: '权限' } })
    fireEvent.click(screen.getByRole('option', { name: /默认会话权限/ }))
    expect(locate).toHaveBeenCalledWith('general', '默认会话权限')
    fireEvent.change(input, { target: { value: '系统' } })
    fireEvent.click(screen.getByRole('option', { name: '手机设置 系统通知' }))
    expect(navigate).toHaveBeenLastCalledWith('settings', 'notifications')
    fireEvent.change(input, { target: { value: '手机设置 默认会话权限' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it('matches phone section aliases without suggesting unsupported actions', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const navigate = vi.spyOn(workspace, 'navigate')
    render(<SettingsSearch onSelect={vi.fn()} />)
    const input = screen.getByRole('combobox')
    for (const [query, label, section] of [
      ['手机通知', '系统通知', 'notifications'],
      ['手机系统通知', '系统通知', 'notifications'],
      ['手机权限', '系统权限', 'permissions'],
      ['手机设置关于', '关于', 'about'],
      ['版本', '关于', 'about'],
      ['反馈问题', '关于', 'about'],
      ['应用更新', '关于', 'about'],
    ] as const) {
      fireEvent.change(input, { target: { value: query } })
      fireEvent.click(screen.getByRole('option', { name: '手机设置 ' + label }))
      expect(navigate).toHaveBeenLastCalledWith('settings', section)
    }
    for (const value of ['手机设置 更新日志', '系统通知 权限', '通用 系统通知']) {
      fireEvent.change(input, { target: { value } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
  })

  it('keeps desktop About and notifications in their original panes', () => {
    const select = vi.fn()
    const locate = vi.fn()
    render(<SettingsSearch onSelect={select} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'About' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledExactlyOnceWith('about')
    fireEvent.change(input, { target: { value: 'System Notifications' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledExactlyOnceWith('general', 'System Notifications')
    fireEvent.change(input, { target: { value: 'Phone settings About' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: 'Background activity' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: 'Switch device' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it('opens the phone dashboard only for the connection that supplied the search result', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const navigate = vi.spyOn(workspace, 'navigate')
    render(<SettingsSearch onSelect={vi.fn()} />)
    const input = screen.getByRole('combobox')
    const tools = translate('en', 'mobile.workspace.phoneTools')
    fireEvent.change(input, { target: { value: tools } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('dashboard')
    fireEvent.change(input, { target: { value: tools } })
    const result = screen.getByRole('option', { name: 'Phone settings ' + tools })
    act(() => {
      endConnection()
      fireEvent.click(result)
    })
    expect(navigate).toHaveBeenCalledOnce()
  })

  it.each(['general', 'runtime'] as const)('keeps a single desktop automation result on %s', tab => {
    const locate = vi.fn()
    render(<SettingsSearch activeTab={tab} onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const title of ['Agent Teams', 'Auto-dream']) {
      fireEvent.change(input, { target: { value: title } })
      expect(screen.getByRole('option')).toHaveTextContent(title)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith(tab, `Enable ${title}`)
      fireEvent.change(input, { target: { value: `Enable ${title}` } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith(tab, `Enable ${title}`)
    }
  })

  it('locates the desktop network controls in either pane when the query names it', () => {
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const tab of ['general', 'network']) {
      for (const label of ['AI request timeout', 'Skip WebFetch domain preflight']) {
        fireEvent.change(input, { target: { value: tab + ' ' + label } })
        expect(screen.getByRole('option')).toHaveTextContent(label)
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(locate).toHaveBeenLastCalledWith(tab, label)
      }
    }
  })

  it('resolves the named Runtime section and the General control to the matching shared row', () => {
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'Runtime Effort Level' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledWith('runtime', 'Default reasoning effort')
    fireEvent.change(input, { target: { value: 'General Select output style' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenLastCalledWith('general', 'Output Style')
  })

  it('offers each matching control once and navigates to the selected one on the same page', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: '通用 默认' } })
    expect(screen.getByRole('option', { name: /默认会话权限/ })).toBeVisible()
    fireEvent.click(screen.getByRole('option', { name: /默认推理强度/ }))
    expect(locate).toHaveBeenCalledWith('general', '默认推理强度')
    fireEvent.change(input, { target: { value: '侧栏位置 回复语言' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: '手机设置' } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it.each(['local', 'lan', 'remote'])('keeps search and the rail aligned on %s', host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (host === 'local') workspace.projectRoot = '/app/project'
    workspace.remote = host === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const visible = settingsNavigation(workspace).flatMap(group => group.entries.map(entry => entry.tab))
    expect(visible).toContain('activity')
    expect(visible).toContain('mcp')
    expect(visible.includes('network')).toBe(host === 'local')
    expect(visible.includes('data')).toBe(host === 'local')
    expect(visible.includes('memory')).toBe(host === 'local')
    expect(visible.includes('voice')).toBe(host !== 'local')
    expect(visible.includes('computerUse')).toBe(host !== 'local')
    const navigate = vi.spyOn(workspace, 'navigate')
    const select = vi.fn()
    const locate = vi.fn()
    render(<SettingsSearch onSelect={select} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const { tab, label } of settingsNavigation(null).flatMap(group => group.entries)) {
      fireEvent.change(input, { target: { value: translate('en', label) } })
      if (tab === 'about') {
        expect(visible).not.toContain('about')
        expect(screen.getByRole('option')).toHaveAccessibleName('Phone settings About')
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(navigate).toHaveBeenCalledExactlyOnceWith('settings', 'about')
        expect(select).not.toHaveBeenCalled()
        continue
      }
      const available = screen.getAllByRole('option').some(option => option.getAttribute('aria-disabled') !== 'true')
      expect(available, tab).toBe(visible.includes(tab))
    }
    fireEvent.change(input, { target: { value: 'sidebar' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledExactlyOnceWith('general', 'Sidebar position')
  })

  it('filters phone tabs and desktop-only operations even when runtime is available', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    render(<SettingsSearch onSelect={vi.fn()} />)
    const input = screen.getByRole('combobox')
    for (const query of ['Antigravity', 'DeepSeek Harness', 'Auto-dream', 'Agent Teams', 'file links', 'at login', 'Terminal', 'Tools & Activity About', 'Release Notes']) {
      fireEvent.change(input, { target: { value: query } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('finds each available phone status once in %s', locale => {
    useSettingsStore.setState({ locale })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const locate = vi.fn()
    const props = { onSelect: vi.fn(), onLocate: locate, phoneAutomation: { agentTeamsEnabled: false, autoDreamEnabled: true } }
    const view = render(<SettingsSearch {...props} activeTab="providers" />)
    const input = screen.getByRole('combobox')
    for (const [tab, key] of [['general', 'settings.general.agentTeamsTitle'], ['runtime', 'settings.general.autoDreamTitle']] as const) {
      if (tab === 'runtime') view.rerender(<SettingsSearch {...props} activeTab="runtime" />)
      const title = translate(locale, key)
      fireEvent.change(input, { target: { value: title } })
      expect(screen.getByRole('option')).toHaveTextContent(title)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith(tab, title)
    }
  })

  const voiceCatalog: VoiceCatalog = {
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

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('offers voice controls only with the current paired phone’s capability and catalog in %s', locale => {
    useSettingsStore.setState({ locale })
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    workspace.voice = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    const title = translate(locale, 'voice.settings.test.title')
    fireEvent.change(input, { target: { value: title } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    act(() => useVoiceInputStore.setState({ catalog: voiceCatalog }))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledWith('voice', title)
    const language = translate(locale, 'voice.settings.language.label')
    const qualified = translate(locale, 'settings.tab.voice') + ' ' + language
    fireEvent.change(input, { target: { value: qualified } })
    fireEvent.click(screen.getByRole('option', { name: qualified }))
    expect(locate).toHaveBeenLastCalledWith('voice', language)
    fireEvent.change(input, { target: { value: qualified } })
    act(() => useVoiceInputStore.setState({ error: 'offline' }))
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    act(() => useVoiceInputStore.setState({ error: null, loading: true }))
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    act(() => useVoiceInputStore.setState({ loading: false }))
    expect(screen.getByRole('option', { name: qualified })).toBeVisible()
    workspace.voice = false
    fireEvent.change(input, { target: { value: title } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    workspace.voice = true
    workspace.projectRoot = '/app/project'
    fireEvent.change(input, { target: { value: qualified } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.change(input, { target: { value: title } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
  })

  it.each([false, true])('matches desktop voice settings when capture support is %s', capture => {
    vi.spyOn(recorder, 'isVoiceCaptureSupported').mockReturnValue(capture)
    useVoiceInputStore.setState({ catalog: voiceCatalog })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const [label, target, available] of [
      ['voice.settings.correction.enable.label', 'voice.settings.correction.title', true],
      ['voice.settings.shortcut.enable.label', 'voice.settings.shortcut.title', capture],
      ['voice.settings.mic.label', 'voice.settings.mic.label', capture],
    ] as const) {
      fireEvent.change(input, { target: { value: translate('en', label) } })
      if (!available) {
        expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
        continue
      }
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith('voice', translate('en', target))
    }
  })

  it('hides desktop login controls when the host does not supply launch operations', () => {
    vi.stubGlobal('desktopHost', browserHost)
    render(<SettingsSearch onSelect={vi.fn()} />)
    const input = screen.getByRole('combobox')
    for (const value of ['start hidden', 'at login']) {
      fireEvent.change(input, { target: { value } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    }
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('locates shared preferences in %s', locale => {
    useSettingsStore.setState({ locale })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const key of ['settings.general.sidebarPosition', 'settings.tabs.restoreOnLaunch', 'settings.chatAppearance.width',
      'settings.general.chatSendBehaviorTitle', 'settings.general.effortDefaultLabel',
      'settings.general.autoQuestionEnabled', 'settings.general.defaultPermissionTitle'] as const) {
      const title = translate(locale, key)
      fireEvent.change(input, { target: { value: title } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenLastCalledWith('general', title)
    }
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('locates the desktop prompt history arrows switch by title or description in %s', locale => {
    useSettingsStore.setState({ locale })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const title = translate(locale, 'settings.general.promptHistoryArrows')
    if (locale === 'zh') expect(title).toBe('用上下方向键翻阅输入历史')
    const input = screen.getByRole('combobox')
    for (const query of [title, translate(locale, 'settings.general.promptHistoryArrowsDescription')]) {
      fireEvent.change(input, { target: { value: query } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(locate).toHaveBeenCalledExactlyOnceWith('general', title)
      locate.mockClear()
    }
  })

  it.each(['local', 'lan', 'remote'])('keeps prompt history arrows out of phone workspace search on %s', host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (host === 'local') workspace.projectRoot = '/app/project'
    workspace.remote = host === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const key of ['settings.general.promptHistoryArrows', 'settings.general.promptHistoryArrowsDescription'] as const) {
      fireEvent.change(input, { target: { value: translate('en', key) } })
      expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    expect(locate).not.toHaveBeenCalled()
  })

  it.each(['{Enter}', '[Space]'])('returns to the same search after clearing with %s', async key => {
    const user = userEvent.setup()
    const select = vi.fn()
    const locate = vi.fn()
    render(<>
      <SettingsSearch onSelect={select} onLocate={locate} />
      <SettingsSearch onSelect={select} onLocate={locate} />
    </>)
    const [other, input] = screen.getAllByRole('combobox')
    input!.focus()
    await user.keyboard('preferences{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1]!.id)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Clear search' })).toHaveFocus()
    await user.keyboard(key)
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(input).not.toHaveAttribute('aria-activedescendant')
    expect(input).not.toHaveAttribute('aria-controls')
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard('language')
    expect(input).toHaveValue('language')
    expect(other).toHaveValue('')
    expect(select).not.toHaveBeenCalled()
    expect(locate).not.toHaveBeenCalled()
  })

  it('keeps phone typing active when clearing by pointer or keyboard', async () => {
    const user = userEvent.setup()
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const select = vi.fn()
    render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox')
    await user.type(input, 'general')
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(input).toHaveFocus()
    await user.keyboard('general')
    await user.tab()
    await user.keyboard('{Enter}')
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(select).not.toHaveBeenCalled()
  })

  it('leaves a blurred phone search closed after a pointer clears or selects a page', async () => {
    const user = userEvent.setup()
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const select = vi.fn()
    render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox')
    await user.type(input, 'general')
    input.blur()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(input).toHaveValue('')
    expect(input).not.toHaveFocus()
    expect(select).not.toHaveBeenCalled()
    await user.type(input, 'general')
    input.blur()
    await user.click(screen.getByRole('option'))
    expect(select).toHaveBeenCalledExactlyOnceWith('general')
    expect(input).not.toHaveFocus()
  })

  it('keeps the search field active when the terms span the group and its options', () => {
    const select = vi.fn()
    const locate = vi.fn()
    render(<SettingsSearch onSelect={select} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'preferences sidebar' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledWith('general')
    expect(locate).not.toHaveBeenCalled()
    expect(input).toHaveFocus()
  })

  it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('names Antigravity and locates its runtime section in %s', locale => {
    useSettingsStore.setState({ locale })
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'Antigravity' } })
    expect(screen.getByRole('option')).toHaveAccessibleName(`${translate(locale, 'settings.navGroup.models')} Antigravity CLI`)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledWith('runtime', translate(locale, 'settings.runtime.discovery.title'))
  })

  it('provides the exact setting title for keyboard navigation', () => {
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'start hidden' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledWith('general', 'Start with the window hidden')
  })

  it.each([
    ['Model Settings', 'providers'], ['start hidden', 'general'], ['Capabilities Memory', 'memory'],
    ['Remote Access IM', 'adapters'], ['Tools Terminal', 'terminal'],
  ])('navigates from %s by keyboard without consuming IME Enter', (query, key) => {
    const select = vi.fn()
    render(<SettingsSearch onSelect={select} />)
    const input = screen.getByRole('combobox', { name: 'Search settings' })
    fireEvent.change(input, { target: { value: query } })
    expect(input).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(select).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(select).toHaveBeenCalledWith(key)
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
  })

  it('owns Escape only while searching and moves the accessible selection', () => {
    const parent = vi.fn()
    render(<div onKeyDown={parent}><SettingsSearch onSelect={vi.fn()} /></div>)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'Preferences' } })
    const options = screen.getAllByRole('option')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', options[1]!.id)
    expect(options[1]).toHaveAttribute('aria-selected', 'true')
    parent.mockClear()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(parent).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(parent).toHaveBeenCalledOnce()
  })
})
