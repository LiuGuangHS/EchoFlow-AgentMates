import { useId, useRef, useState, type MouseEvent } from 'react'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import { SearchField } from '@/components/ui/SearchField'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SettingsTab } from '@/stores/uiStore'
import { settingsNavigation } from './settingsNavigation'

export function SettingsSearch({ activeTab, phoneAutomation, onSelect, onLocate }: {
  activeTab?: SettingsTab
  phoneAutomation?: PhoneAutomation
  onSelect: (tab: SettingsTab) => void
  onLocate?: (tab: SettingsTab, title: string) => void
}) {
  const t = useTranslation()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const open = !!query.trim()
  useDismissable({ open, refs: [root], closeOnEscape: false, onDismiss: () => setQuery('') })
  const terms = query.toLocaleLowerCase().trim().split(/\s+/)
  const workspace = getPhoneWorkspace()
  const autoQuestionEnabled = useSettingsStore(state => state.autoQuestion.enabled)
  const results = open ? settingsNavigation(workspace, phoneAutomation).flatMap(group => {
    const heading = t(group.label)
    return group.entries.flatMap(({ tab, label, controls = [], desktopControls = [] }) => {
      const title = t(label)
      const keys = workspace ? controls : [...controls, ...desktopControls]
      const options = keys.map(key => typeof key === 'string'
        ? { text: t(key), target: key }
        : { text: t(key.label), target: key.target })
      const haystack = [heading, title, tab, ...options.map(item => item.text)].join(' ').toLocaleLowerCase()
      if (!terms.every(term => haystack.includes(term))) return []
      const match = options.find(({ text }) => terms.every(term => text.toLocaleLowerCase().includes(term)))
      const hint = match ?? options.find(({ text }) => terms.some(term => text.toLocaleLowerCase().includes(term)))
      const target = match?.target === 'settings.general.autoQuestionTimeout' && !autoQuestionEnabled
        ? 'settings.general.autoQuestionEnabled'
        : match?.target
      return [{ tab, heading, label: hint?.text ?? title, control: target && t(target) }]
    })
  }) : []
  // Shared controls stay on the current page, with General as their default destination.
  const preferred = activeTab === 'runtime' ? 'runtime' : 'general'
  const matches = results.filter(item => !item.control || item.tab === preferred ||
    !results.some(other => other.tab === preferred && other.control === item.control))
  const active = Math.max(0, Math.min(index, matches.length - 1))

  function focusSearch(event?: MouseEvent) {
    // Keyboard activation has zero clicks, even with a hardware keyboard on a phone.
    if (workspace && event?.detail) return
    input.current?.focus({ preventScroll: true })
  }

  function select(tab: SettingsTab, event?: MouseEvent) {
    const title = matches.find(match => match.tab === tab)?.control
    setQuery('')
    if (title && onLocate) {
      onLocate(tab, title)
      return
    }
    onSelect(tab)
    focusSearch(event)
  }

  return <div ref={root} className="relative min-w-0">
    <SearchField
      ref={input}
      size={workspace ? 'xl' : 'md'}
      label={t('settings.search')}
      placeholder={t('settings.search')}
      clearLabel={t('common.clearSearch')}
      value={query}
      onChange={text => { setQuery(text); setIndex(0) }}
      onClear={focusSearch}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={open ? listId : undefined}
      aria-activedescendant={matches[active] ? listId + '-' + active : undefined}
      onKeyDown={event => {
        if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setQuery('')
          return
        }
        if (event.key === 'Enter' && matches[active]) {
          event.preventDefault()
          select(matches[active].tab)
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        const next = Math.max(0, Math.min(matches.length - 1, active + (event.key === 'ArrowUp' ? -1 : 1)))
        setIndex(next)
        document.getElementById(listId + '-' + next)?.scrollIntoView?.({ block: 'nearest' })
      }}
    />
    {open && <div id={listId} role="listbox" aria-label={t('settings.search')}
      className="absolute inset-x-0 top-full z-[var(--z-dropdown)] mt-1 max-h-[55vh] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]">
      {matches.map(({ tab, heading, label }, i) => (
        <div key={tab} id={listId + '-' + i} role="option" aria-selected={active === i}
          className="min-h-11 cursor-pointer rounded-[var(--radius-sm)] px-2 py-1.5 text-[13px] [overflow-wrap:anywhere] aria-selected:bg-[var(--color-surface-selected)]"
          onPointerMove={() => setIndex(i)} onClick={event => select(tab, event)}>
          <div className="text-xs text-[var(--color-text-secondary)]">{heading}</div>
          {label}
        </div>
      ))}
      {!matches.length && <div role="option" aria-disabled="true" aria-selected="false" className="p-2 text-sm">{t('search.global.noResults')}</div>}
    </div>}
  </div>
}
