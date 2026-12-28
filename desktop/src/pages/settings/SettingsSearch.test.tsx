import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { translate } from '@/i18n'
import { useSettingsStore } from '@/stores/settingsStore'
import { SettingsSearch } from './SettingsSearch'

beforeEach(() => { useSettingsStore.setState({ locale: 'en' }) })
afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

describe('SettingsSearch', () => {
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
