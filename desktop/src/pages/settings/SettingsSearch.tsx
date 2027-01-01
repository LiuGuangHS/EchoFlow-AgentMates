import { useId, useRef, useState, type MouseEvent } from 'react'
import { connectionSignal } from '@/api/connectionLifetime'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import { SearchField } from '@/components/ui/SearchField'
import { isVoiceCaptureSupported } from '@/features/voiceInput/recorder'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { supportsSiHubSignIn, usesPairedProviderApi } from '@/lib/providerModels'
import { isTouchH5Document } from '@/lib/touchH5'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { selectActiveVoiceProvider, useVoiceInputStore } from '@/stores/voiceInputStore'
import { canOpenPhoneSettingsTab, type SettingsTab } from '../SettingsCatalog'
import { canChooseDefaultModel, phoneSettingsActions, settingsNavigation, type SettingsNavEntry } from './settingsNavigation'

type Translate = ReturnType<typeof useTranslation>
type SearchResult = { heading: string; label: string } & (
  | { tab: SettingsTab; control?: TranslationKey }
  | { tab: null; open: () => void }
)

type Capabilities = {
  workspace: PhoneWorkspace | null
  loginActive?: boolean
  siHub: boolean
  defaultModel: boolean
  voice: boolean
  voiceLanguage: boolean
}

function searchControls(entry: SettingsNavEntry, capabilities: Capabilities) {
  const { workspace, voice, voiceLanguage } = capabilities
  const keys = [...(entry.controls ?? []), ...(!workspace ? entry.desktopControls ?? [] : [])]
  if (entry.tab === 'providers') {
    if (capabilities.loginActive) return keys
    keys.push('settings.providers.addProvider')
    if (capabilities.siHub) keys.push(
      'echoflowsihub.sihubName', 'echoflowsihub.main', 'echoflowsihub.expressName',
      { label: 'settings.echoflowAPIOfficialLogin.freeTier', target: 'echoflowsihub.main' },
      { label: 'echoflowsihub.authGroup', target: 'echoflowsihub.expressName' },
    )
    if (capabilities.defaultModel) keys.push('settings.providers.defaultModel')
  }
  if (entry.tab === 'voice') {
    if (!voice) return []
    const capture = isVoiceCaptureSupported()
    if (capture) keys.push('voice.settings.mic.label')
    if (workspace && voiceLanguage) keys.push('voice.settings.language.label')
    if (!workspace) {
      keys.push('voice.settings.enable.label', 'voice.settings.correction.title', 'voice.settings.vocabulary.title',
        { label: 'voice.settings.correction.enable.label', target: 'voice.settings.correction.title' })
      if (capture) keys.push('voice.settings.shortcut.title',
        { label: 'voice.settings.shortcut.enable.label', target: 'voice.settings.shortcut.title' })
    }
  }
  if (entry.tab === 'general' || entry.tab === 'runtime') {
    keys.push(
      { label: 'settings.general.effortTitle', target: 'settings.general.effortDefaultLabel' },
      { label: 'settings.general.outputStyleSelectLabel', target: 'settings.general.outputStyleTitle' },
    )
    if (!workspace) {
      keys.unshift(
        { label: 'settings.general.agentTeamsTitle', target: 'settings.general.agentTeamsEnabled' },
        { label: 'settings.general.autoDreamTitle', target: 'settings.general.autoDreamEnabled' },
      )
      if (entry.tab === 'runtime') {
        // Runtime lists the section titles. Both names should focus the same switch.
        keys.push('settings.general.agentTeamsEnabled', 'settings.general.autoDreamEnabled')
        return keys.filter(key => key !== 'settings.general.agentTeamsTitle' && key !== 'settings.general.autoDreamTitle')
      }
    }
  }
  if (!workspace && entry.tab === 'general') {
    const host = getDesktopHost()
    const launch = host.isDesktop && host.runtime?.getLaunchAtLogin && host.runtime.setLaunchAtLogin
    keys.push('settings.general.uiZoom', 'settings.general.networkTimeout', 'settings.general.webFetchPreflightEnabled',
      'settings.general.webSearchTitle', 'settings.general.traceEnabled',
      { label: 'settings.general.notificationsEnabled', target: 'settings.general.notificationsTitle' })
    return keys.filter(key => {
      if (typeof key !== 'string') return true
      if (key === 'settings.general.launchAtLogin' || key === 'settings.general.startHidden') return !!launch
      return !key.startsWith('settings.tabs.') || !isTouchH5Document()
    })
  }
  return keys
}

const phoneAliases: Partial<Record<TranslationKey, TranslationKey[]>> = {
  'settings.general.notificationsTitle': ['newTask.notification'],
  'settings.computerUse.osPermTitle': ['settings.tab.permissions'],
  'settings.tab.about': ['settings.about.version', 'settings.about.feedback', 'settings.about.updates'],
  'mobile.workspace.hostActivity': ['session.activity.section.backgroundTasks'],
}

function nativeResults(workspace: PhoneWorkspace, terms: string[], t: Translate): SearchResult[] {
  const heading = t('mobile.workspace.phoneSettings')
  const group = heading.toLocaleLowerCase()
  const detail = terms.filter(term => !group.includes(term))
  const actions = phoneSettingsActions(workspace)
  if (!detail.length) {
    return [{ tab: null, heading: t('settings.title'), label: heading, open: actions[0]!.open }]
  }
  const device = group.replace(t('settings.title').toLocaleLowerCase(), '').trim()
  const shortcuts = [
    ...actions.slice(1),
    { label: 'mobile.workspace.switchDevice' as const, open: () => workspace.navigate('hosts') },
  ]
  return shortcuts.flatMap(({ label, open }) => {
    const params = { device: workspace.name }
    const matches = [label, ...(phoneAliases[label] ?? [])].some(key => {
      const text = t(key, params).toLocaleLowerCase()
      return detail.every(term => text.includes(term) || term === device + text || term === group + text)
    })
    return matches ? [{ tab: null, heading, label: t(label, params), open }] : []
  })
}

function searchResults(
  query: string,
  t: Translate,
  groups: ReturnType<typeof settingsNavigation>,
  capabilities: Capabilities,
  activeTab?: SettingsTab,
) {
  const normalized = query.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
  // Otherwise the Models group and Default Session Permissions can appear to offer a missing model picker.
  const terms = normalized === t('settings.providers.defaultModel').toLocaleLowerCase() ? [normalized] : normalized.split(' ')
  const results: SearchResult[] = []
  const controls = new Map<TranslationKey, SearchResult>()
  for (const group of groups) {
    const heading = t(group.label)
    const groupName = heading.toLocaleLowerCase()
    for (const entry of group.entries) {
      const { tab } = entry
      const title = t(entry.label)
      const page = (title + ' ' + tab).toLocaleLowerCase()
      const detail = terms.filter(term => !page.includes(term))
      if (detail.every(term => groupName.includes(term))) {
        results.push({ tab, heading, label: title })
        continue
      }
      // A page qualifier narrows the search to one row. Different rows must not pool their words.
      const options = searchControls(entry, capabilities).map(key => {
        const label = t(typeof key === 'string' ? key : key.label)
        return { label, text: label.toLocaleLowerCase(), target: typeof key === 'string' ? key : key.target }
      })
      const matches = options.filter(item => detail.every(term => item.text.includes(term)))
      if (!matches.length) {
        const hint = options.find(item => detail.every(term => groupName.includes(term) || item.text.includes(term)))
        if (hint) results.push({ tab, heading, label: hint.label })
      }
      const matchesSiHub = matches.some(item => item.target === 'echoflowsihub.sihubName')
      for (const { target, label } of matches) {
        if (matchesSiHub && (target === 'echoflowsihub.main' || target === 'echoflowsihub.expressName')) continue
        const previous = controls.get(target)
        // Shared rows prefer the current pane, then General.
        if (previous && (previous.tab === tab || previous.tab === activeTab || (tab !== activeTab && tab !== 'general'))) continue
        const context = target === 'voice.settings.language.label' ? title : heading
        controls.set(target, { tab, heading: context, label, control: target })
      }
    }
  }
  if (capabilities.workspace) results.push(...nativeResults(capabilities.workspace, terms, t))
  results.push(...controls.values())
  const exact = (item: SearchResult) => item.label.toLocaleLowerCase() === normalized
  return results.sort((a, b) => Number(exact(b)) - Number(exact(a)))
}

export function SettingsSearch({ activeTab, phoneAutomation, browserVisible, providerLoginActive, defaultModelVisible, onSelect, onLocate }: {
  activeTab?: SettingsTab
  phoneAutomation?: PhoneAutomation
  browserVisible?: boolean
  providerLoginActive?: boolean
  defaultModelVisible?: boolean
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
  const owner = connectionSignal()
  const workspace = getPhoneWorkspace()
  const autoQuestionEnabled = useSettingsStore(state => state.autoQuestion.enabled)
  const hasModels = useSettingsStore(state => state.availableModels.length > 0)
  const catalogName = useSettingsStore(state => state.activeProviderName)
  const catalogId = useSettingsStore(state => state.modelCatalogProviderId)
  const siHub = useProviderStore(state => !workspace && !usesPairedProviderApi(state.providers) && supportsSiHubSignIn())
  const defaultModel = useProviderStore(state => defaultModelVisible ?? canChooseDefaultModel(state, {
    hasModels, catalogName, catalogId, workspace,
  }))
  const voice = useVoiceInputStore(state => state.catalog?.supported === true &&
    (!workspace || (workspace.connected && workspace.voice && !state.error && !state.loading)))
  const voiceLanguage = useVoiceInputStore(state => voice && !!workspace && !!selectActiveVoiceProvider(state))
  const matches = open ? searchResults(query, t, settingsNavigation(workspace, phoneAutomation, browserVisible), {
    workspace,
    siHub,
    loginActive: providerLoginActive,
    defaultModel,
    voice,
    voiceLanguage,
  }, activeTab) : []
  const active = Math.max(0, Math.min(index, matches.length - 1))

  function focusSearch(event?: MouseEvent) {
    // Keyboard activation has zero clicks, even with a hardware keyboard on a phone.
    if (workspace && event?.detail) return
    input.current?.focus({ preventScroll: true })
  }

  function select(result: SearchResult, event?: MouseEvent) {
    setQuery('')
    if (owner.aborted || workspace !== getPhoneWorkspace()) return
    if (result.tab === null) {
      result.open()
      return
    }
    const { tab, control } = result
    if (workspace && !canOpenPhoneSettingsTab(tab, workspace)) return
    if (control && onLocate) {
      const target = control === 'settings.general.autoQuestionTimeout' && !autoQuestionEnabled
        ? 'settings.general.autoQuestionEnabled'
        : control
      onLocate(tab, t(target))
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
        const selected = matches[active]
        if (event.key === 'Enter' && selected) {
          event.preventDefault()
          select(selected)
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
      {matches.map((match, i) => (
        <div key={match.tab === null ? match.label : match.control ?? match.tab}
          id={listId + '-' + i} role="option" aria-selected={active === i}
          className="min-h-11 cursor-pointer rounded-[var(--radius-sm)] px-2 py-1.5 text-[13px] [overflow-wrap:anywhere] aria-selected:bg-[var(--color-surface-selected)]"
          onPointerMove={() => setIndex(i)} onClick={event => select(match, event)}>
          <div className="text-xs text-[var(--color-text-secondary)]">{match.heading}</div>
          {match.label}
        </div>
      ))}
      {!matches.length && <div role="option" aria-disabled="true" aria-selected="false" className="p-2 text-sm">{t('search.global.noResults')}</div>}
    </div>}
  </div>
}
