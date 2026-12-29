import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { marketApi } from '../../api/market'
import { translate } from '../../i18n'
import { useSettingsStore } from '../../stores/settingsStore'
import { useMarketStore } from '../../stores/marketStore'
import { FilterBar } from './FilterBar'

const initialLocale = useSettingsStore.getState().locale

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(marketApi, 'list').mockResolvedValue({
    items: [], nextCursor: null, sources: { clawhub: { status: 'ok' }, skillhub: { status: 'ok' } },
  })
  useSettingsStore.setState({ locale: 'en' })
  useMarketStore.setState({ filters: { source: 'all', security: 'all', installed: 'all' } })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState({ locale: initialLocale })
  useMarketStore.setState(useMarketStore.getInitialState(), true)
})

describe('FilterBar', () => {
  describe.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('%s', locale => {
    it.each([
      ['source', 'clawhub', 'market.source.all', 'market.source.clawhub'],
      ['security', 'verified', 'market.security.all', 'market.security.verified'],
      ['installed', 'installed', 'market.installedFilter.all', 'market.installedFilter.installed'],
    ] as const)('names the %s list and applies only an explicit choice', (filter, value, allKey, optionKey) => {
      useSettingsStore.setState({ locale })
      render(<FilterBar />)
      const name = translate(locale, `market.filter.${filter}`)
      const option = translate(locale, optionKey)
      const trigger = screen.getByRole('button', { name: `${name} ${translate(locale, allKey)}` })
      fireEvent.click(trigger)
      const list = screen.getByRole('listbox', { name })
      expect(list).toHaveFocus()
      expect(trigger).toHaveAttribute('aria-controls', list.id)
      fireEvent.keyDown(list, { key: 'ArrowDown' })
      fireEvent.keyDown(list, { key: 'Escape' })
      expect(trigger).toHaveFocus()
      expect(useMarketStore.getState().filters[filter]).toBe('all')
      expect(marketApi.list).not.toHaveBeenCalled()

      fireEvent.click(trigger)
      fireEvent.click(within(screen.getByRole('listbox', { name })).getByRole('option', { name: option }))
      expect(trigger).toHaveAccessibleName(`${name} ${option}`)
      expect(trigger).toHaveFocus()
      expect(useMarketStore.getState().filters[filter]).toBe(value)
      expect(marketApi.list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ [filter]: value }))
    })
  })

  it.each(['Source', 'Security', 'Install status'])('keeps %s inside the viewport without scrolling the catalog', name => {
    const { container } = render(<FilterBar />)
    const trigger = screen.getByRole('button', { name: text => text.startsWith(name) })
    const anchor = new DOMRect(window.innerWidth - 160, window.innerHeight - 48, 136, 32)
    const menu = new DOMRect(0, 0, 220, 180)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this === trigger ? anchor : menu
    })
    fireEvent.click(trigger)
    const list = screen.getByRole('listbox', { name })
    expect(container).not.toContainElement(list)
    expect(parseFloat(list.style.left) + menu.width).toBeLessThanOrEqual(window.innerWidth)
    expect(parseFloat(list.style.top) + menu.height).toBeLessThanOrEqual(anchor.top)
    fireEvent.scroll(container)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(trigger).toHaveFocus()
    expect(marketApi.list).not.toHaveBeenCalled()
  })

  it('renders one chip per filter', () => {
    render(<FilterBar />)

    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(screen.getByText('All sources')).toBeInTheDocument()
  })

  // Regression: `Dropdown` clones its trigger to attach the ref, the aria state
  // and its own click handler. `FilterTrigger` used to be a plain function
  // component that neither forwarded the ref nor spread the rest of its props,
  // so every one of those was dropped on the floor — the chips rendered and
  // looked interactive, but no menu ever opened.
  it('opens the source menu when its chip is clicked', () => {
    render(<FilterBar />)

    const chip = screen.getAllByRole('button')[0]!
    expect(chip).toHaveAttribute('aria-haspopup', 'listbox')
    expect(chip).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(chip)

    const listbox = screen.getByRole('listbox')
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    expect(within(listbox).getAllByRole('option')).toHaveLength(3)
  })

  it('writes the chosen option back to the store', () => {
    render(<FilterBar />)

    fireEvent.click(screen.getAllByRole('button')[0]!)
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /ClawHub/i }))

    expect(useMarketStore.getState().filters.source).toBe('clawhub')
  })
})
