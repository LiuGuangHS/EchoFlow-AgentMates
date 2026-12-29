import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { translate } from '@/i18n'
import * as phone from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { SettingsSearch } from './SettingsSearch'
import { settingsNavigation } from './settingsNavigation'

beforeEach(() => { useSettingsStore.setState({ locale: 'en' }) })
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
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

  it.each(['local', 'lan', 'remote'])('keeps search and the rail aligned on %s', host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (host === 'local') workspace.projectRoot = '/app/project'
    workspace.remote = host === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const visible = settingsNavigation(workspace).flatMap(group => group.entries.map(entry => entry.tab))
    expect(visible).toContain('activity')
    expect(visible.includes('memory')).toBe(host === 'local')
    expect(visible.includes('voice')).toBe(host !== 'local')
    expect(visible.includes('computerUse')).toBe(host !== 'local')
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    for (const { tab, label } of settingsNavigation(null).flatMap(group => group.entries)) {
      fireEvent.change(input, { target: { value: translate('en', label) } })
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
    for (const query of ['Antigravity', 'DeepSeek Harness', 'Auto-dream', 'Agent Teams', 'file links', 'at login', 'Terminal', 'About']) {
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

  it('offers transcription tests only for paired phones and opens the matching section', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const locate = vi.fn()
    render(<SettingsSearch onSelect={vi.fn()} onLocate={locate} />)
    const input = screen.getByRole('combobox')
    const title = translate('en', 'voice.settings.test.title')
    fireEvent.change(input, { target: { value: title } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(locate).toHaveBeenCalledWith('voice', title)
    workspace.projectRoot = '/app/project'
    fireEvent.change(input, { target: { value: title } })
    expect(screen.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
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
