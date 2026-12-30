import { H5Settings } from './settings/H5Settings'
import { settingsApi } from '@/api/settings'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { getDesktopHost } from '@/lib/desktopHost'
import { cx } from '@/lib/cx'
import { getServerBaseUrl, isLoopbackServerUrl } from '@/lib/desktopRuntime'
import { useMobileShellLayout } from '@/components/mobile/mobileShellLayout'
import { useEffect, useRef, useState } from 'react'
import { List, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { useTranslation } from '../i18n'
import { InstalledReferences } from './ExtensionMarket'
import { phoneSettingsActions, settingsNavigation, type SettingsNavEntry } from './settings/settingsNavigation'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { AdapterSettings } from './AdapterSettings'
import { useSkillStore } from '../stores/skillStore'
import { SkillList } from '../components/skills/SkillList'
import { SkillDetail } from '../components/skills/SkillDetail'
import { usePluginStore } from '../stores/pluginStore'
import { PluginList } from '../components/plugins/PluginList'
import { PluginDetail } from '../components/plugins/PluginDetail'
import { ComputerUseSettings } from './ComputerUseSettings'
import { BrowserUseSettings } from './BrowserUseSettings'
import { McpSettings } from './McpSettings'
import { TerminalSettings } from './TerminalSettings'
import { DiagnosticsSettings } from './DiagnosticsSettings'
import { ActivitySettings } from './ActivitySettings'
import { MemorySettings } from './MemorySettings'
import { PetSettings } from '../features/pets/PetSettings'
import { useUIStore, type SettingsTab } from '../stores/uiStore'
import { AgentManager } from '../components/settings/AgentManager'
import { H5AccessSettings } from './settings/H5AccessSettings'
import { RemoteHostSettings } from './settings/RemoteHostSettings'
import { SettingsSearch } from './settings/SettingsSearch'
import { GeneralSettings } from './settings/GeneralSettings'
import { VoiceInputSettings } from './settings/VoiceInputSettings'
import { AboutSettings } from './settings/AboutSettings'
import { ProviderSettings } from './settings/ProviderSettings'
import { NetworkSettings } from './settings/NetworkSettings'
import { RuntimeSettings } from './settings/RuntimeSettings'
import { useSettingsConnection } from './settings/RuntimeBehaviorSettings'
import { DataSettings } from './settings/DataSettings'
import { TraceList } from './TraceList'

export function Settings() {
  const desktop = getDesktopHost().isDesktop
  const shellLayout = useMobileShellLayout(desktop)
  const localPreview = shellLayout === 'desktop' && isLoopbackServerUrl(getServerBaseUrl())
  return desktop || localPreview || getPhoneWorkspace()
    ? <DesktopSettings compact={shellLayout === 'phone'} />
    : <H5Settings />
}

function locateSetting(content: HTMLElement, title: string) {
  const row = Array.from(content.querySelectorAll<HTMLElement>('[data-setting-title]'))
    .find(element => element.dataset.settingTitle === title)
  const target = row ?? Array.from(content.querySelectorAll<HTMLElement>('[data-setting-section]'))
    .find(element => element.dataset.settingSection === title)
  if (!target) return

  target.scrollIntoView?.({ block: row ? 'center' : 'start' })
  return row?.querySelector<HTMLElement>('[data-setting-controls]') ?? target
}

const settingControl = ':is(input, button, select, textarea, [tabindex="0"]):not(:disabled, [type="hidden"], [tabindex="-1"], [aria-disabled="true"])'

function focusSettingControl(controls: HTMLElement) {
  // A read-only value belongs to its row, not to the whole section.
  const section = controls.hasAttribute('data-setting-section')
  const selector = section ? settingControl : 'output[tabindex="-1"], ' + settingControl
  const candidates = controls.matches(selector)
    ? [controls]
    : Array.from(controls.querySelectorAll<HTMLElement>(selector))
  // A switch can have a help dialog in its label, before the actual input.
  let control = candidates.find(element => !element.matches('[aria-haspopup="dialog"]')) ?? candidates[0]
  // Keep waiting for a disabled control. A read-only section can focus its heading.
  if (!control && section && !controls.querySelector(':disabled, [aria-disabled="true"]')) {
    control = controls.querySelector('h3') ?? undefined
    if (control) control.tabIndex = -1
  }
  if (!control) return false
  control.focus({ preventScroll: true })
  return controls.ownerDocument.activeElement === control
}

// Paired hosts can omit settings. Share only their explicit values across tabs.
function usePhoneAutomation(workspace: PhoneWorkspace | null, owner: AbortSignal) {
  const [result, setResult] = useState<{ host: PhoneWorkspace; owner: AbortSignal; values: PhoneAutomation }>()
  useEffect(() => {
    if (!workspace?.connected) return
    const controller = new AbortController()
    const { signal } = controller
    void settingsApi.getUser({ signal }).then(settings => {
      if (signal.aborted || owner.aborted || !workspace.connected) return
      const values: PhoneAutomation = {}
      for (const key of ['agentTeamsEnabled', 'autoDreamEnabled', 'leanModeEnabled', 'skipWebFetchPreflight'] as const) {
        if (typeof settings?.[key] === 'boolean') values[key] = settings[key]
      }
      setResult({ host: workspace, owner, values })
    }).catch(() => {
      if (!signal.aborted && !owner.aborted) setResult(undefined)
    })
    return () => controller.abort()
  }, [workspace, owner])
  return workspace?.connected && result?.host === workspace && result.owner === owner ? result.values : undefined
}

export function DesktopSettings({ compact = false }: { compact?: boolean }) {
  const workspace = getPhoneWorkspace()
  const { owner } = useSettingsConnection()
  const paired = !!workspace && (!workspace.projectRoot || workspace.remote)
  const phoneAutomation = usePhoneAutomation(paired ? workspace : null, owner)
  const selectedTab = useUIStore((s) => s.activeSettingsTab)
  const groups = settingsNavigation(workspace)
  const pages = groups.flatMap(group => group.entries)
  const about = pages.find(entry => entry.tab === 'about')
  const activeTab = pages.some(entry => entry.tab === selectedTab) ? selectedTab : 'general'
  const setActiveTab = useUIStore((s) => s.setActiveSettingsTab)
  const pendingSettingsTab = useUIStore((s) => s.pendingSettingsTab)
  const pendingVisible = pages.some(entry => entry.tab === pendingSettingsTab)
  const contentRef = useRef<HTMLDivElement>(null)
  const loginPaneHost = useRef<HTMLDivElement>(null)
  const [loginActive, setLoginActive] = useState(false)
  const providerLoginActive = activeTab === 'providers' && loginActive
  const [defaultModelVisible, setDefaultModelVisible] = useState(false)
  const [browserVisible, setBrowserVisible] = useState(false)
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const pendingTarget = useRef<{ tab: SettingsTab; title: string; owner: AbortSignal }>()
  const t = useTranslation()

  useEffect(() => {
    if (pendingSettingsTab) return
    // Consume once. While the control loads, only this visit's observer owns it.
    const target = pendingTarget.current
    pendingTarget.current = undefined
    const content = contentRef.current
    if (!target || target.owner !== owner || target.tab !== activeTab || !content) return

    // A row can mount before its control is enabled. Scroll once while waiting for it.
    let controls: HTMLElement | undefined
    const focusSetting = () => {
      if (owner.aborted) return false
      if (!controls?.isConnected) controls = locateSetting(content, target.title)
      return controls && focusSettingControl(controls)
    }
    if (focusSetting()) return

    const observer = new MutationObserver(() => {
      if (focusSetting()) cancel()
    })
    const cancel = () => {
      observer.disconnect()
      window.clearTimeout(timeout)
      document.removeEventListener('pointerdown', cancel, true)
      document.removeEventListener('keydown', cancel, true)
      document.removeEventListener('input', cancel, true)
    }
    observer.observe(content, { childList: true, subtree: true, attributeFilter: ['disabled', 'aria-disabled', 'tabindex'] })
    const timeout = window.setTimeout(cancel, 3000)
    document.addEventListener('pointerdown', cancel, true)
    document.addEventListener('keydown', cancel, true)
    document.addEventListener('input', cancel, true)
    return cancel
  }, [activeTab, pendingSettingsTab, owner])

  useEffect(() => {
    const ui = useUIStore.getState()
    if (!pendingSettingsTab || ui.pendingSettingsTab !== pendingSettingsTab) return
    const control = workspace?.takeSettingsControl()
    if (pendingVisible) {
      if (control && pendingSettingsTab === 'general') {
        setDirectoryOpen(false)
        pendingTarget.current = { tab: pendingSettingsTab, title: t(control), owner }
      }
      setActiveTab(pendingSettingsTab)
      if (contentRef.current) contentRef.current.scrollTop = 0
    }
    ui.setPendingSettingsTab(null)
  }, [pendingSettingsTab, pendingVisible, setActiveTab, workspace, owner, t])

  const selectTab = (tab: SettingsTab) => {
    setDirectoryOpen(false)
    if (tab !== activeTab && contentRef.current) contentRef.current.scrollTop = 0
    setActiveTab(tab)
  }
  const navItem = ({ tab, icon, label }: SettingsNavEntry) => (
    <TabButton key={tab} icon={icon} label={t(label)} active={activeTab === tab} onClick={() => selectTab(tab)} />
  )
  const directory = (
    <div className={cx('flex flex-col shrink-0', compact ? 'gap-3 p-3' : 'max-md:flex-row max-md:overflow-x-auto')}>
      {groups.map(({ label, entries }) => (
        <div key={label} role="group" aria-labelledby={label} className={cx(
          'flex shrink-0 gap-px',
          compact ? 'flex-wrap' : 'flex-col md:mt-3 md:first:mt-0 max-md:flex-row',
        )}>
          <h2 id={label} className={cx('px-2.5 pb-1 text-xs font-semibold text-[var(--color-text-tertiary)]',
            compact ? 'w-full' : 'max-md:sr-only')}>{t(label)}</h2>
          {entries.filter(entry => entry !== about).map(navItem)}
        </div>
      ))}
      <div aria-hidden="true" className={cx('mx-2.5 h-px shrink-0 bg-[var(--color-border)]',
        !compact && 'my-2 max-md:mx-1 max-md:h-auto max-md:w-px')} />
      {workspace ? (
        <div role="group" aria-label={t('mobile.workspace.phoneSettings')}
          className={cx('flex shrink-0 gap-px [&_button]:min-h-11', compact ? 'flex-wrap' : 'flex-col max-md:flex-row')}>
          {phoneSettingsActions(workspace).map(({ icon, label, open }) => (
            <TabButton key={label} icon={icon} label={t(label)} active={false} onClick={() => {
              if (owner.aborted || workspace !== getPhoneWorkspace()) return
              setDirectoryOpen(false)
              open()
            }} />
          ))}
        </div>
      ) : about && navItem(about)}
    </div>
  )

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[var(--color-surface)]">
      <div className="flex-1 flex overflow-hidden max-md:flex-col">
        {/* The rail sits on the page's own paper, separated by the rule, the
            way every other secondary panel in the app is (the workbench, the
            diff split). The Settings tab is filled with paper so its bottom
            edge runs unbroken into the view it opens onto; a grey rail here
            made it the one tab whose paper met a different colour. */}
        <nav
          data-testid="settings-navigation"
          aria-label={t('settings.title')}
          className="w-[216px] flex-shrink-0 flex flex-col overflow-y-auto border-r border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-[18px] max-md:w-full max-md:overflow-visible max-md:border-b max-md:border-r-0 max-md:py-2"
        >
          <div className="px-2.5 pb-2 text-xs font-semibold text-[var(--color-text-tertiary)] max-md:sr-only">{t('settings.title')}</div>
          <div className={compact ? 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2' : 'mb-3 shrink-0 max-md:mb-1'}>
            <SettingsSearch activeTab={activeTab} phoneAutomation={phoneAutomation}
              browserVisible={activeTab === 'general' && browserVisible}
              providerLoginActive={providerLoginActive}
              defaultModelVisible={activeTab === 'providers' ? defaultModelVisible : undefined}
              onSelect={tab => useUIStore.getState().setPendingSettingsTab(tab)}
              onLocate={(tab, title) => {
                pendingTarget.current = { tab, title, owner }
                useUIStore.getState().setPendingSettingsTab(tab)
              }} />
            {compact && (
              <Button variant="ghost" size="lg" className="min-h-11" icon={<List size={18} aria-hidden="true" />}
                aria-haspopup="dialog" aria-expanded={directoryOpen} onClick={() => setDirectoryOpen(true)}>
                {t('h5Settings.allSettings')}
              </Button>
            )}
          </div>
          {compact ? (
            <MobileBottomSheet open={directoryOpen} onClose={() => setDirectoryOpen(false)}
              title={t('h5Settings.allSettings')} closeLabel={t('common.close')}>
              {directory}
            </MobileBottomSheet>
          ) : directory}
        </nav>

        {/* The page frame every pane shares — one width, one set of gutters —
            so a pane never sets its own max-width. It is fluid up to 1120px:
            at the common 1440px window it fills the column, and on a large
            display it stops before rows stretch past reading distance. The old
            700px cap left explorer-style panes (memory, skills) cramped in the
            middle of an empty page. One width for every pane, so switching
            panes never moves the header. */}
        <div ref={loginPaneHost} className="relative min-w-0 flex-1">
          <div
            ref={contentRef}
            aria-hidden={providerLoginActive || undefined}
            {...(providerLoginActive ? { inert: '' } : {})}
            className="absolute inset-0 overflow-y-auto [scrollbar-gutter:stable]"
          >
            <div data-testid="settings-page-frame" className={cx(
              'mx-auto w-full max-w-[1120px] px-10 pt-9 pb-[72px] max-md:px-4 max-md:pt-4',
              workspace && '[overflow-wrap:anywhere] [&_[data-setting-controls]_:is(button,select,label,input[type=range])]:min-h-11 [&_[data-setting-controls]>label]:min-w-11',
            )}>
              {activeTab === 'providers' && (
                <ProviderSettings loginPaneHost={loginPaneHost} onLoginActive={setLoginActive}
                  onDefaultModelVisibilityChange={setDefaultModelVisible} />
              )}
              {activeTab === 'runtime' && <RuntimeSettings phoneAutomation={phoneAutomation} />}
              {activeTab === 'activity' && <ActivitySettings browserMode={!!workspace} />}
              {activeTab === 'general' && (
                <GeneralSettings phoneAutomation={phoneAutomation} onBrowserVisibilityChange={setBrowserVisible} />
              )}
              {activeTab === 'network' && <NetworkSettings />}
              {activeTab === 'data' && <DataSettings />}
              {activeTab === 'voice' && <VoiceInputSettings />}
              {activeTab === 'remoteHosts' && <RemoteHostSettings />}
              {activeTab === 'h5Access' && <H5AccessSettings />}
              {activeTab === 'adapters' && <AdapterSettings />}
              {activeTab === 'terminal' && <TerminalSettings showPreferences />}
              {activeTab === 'mcp' && <McpSettings />}
              {activeTab === 'agents' && <AgentManager />}
              {activeTab === 'skills' && (paired ? <InstalledReferences kind="skill" /> : <SkillSettings />)}
              {activeTab === 'memory' && <MemorySettings />}
              {activeTab === 'plugins' && (paired ? <InstalledReferences kind="plugin" /> : <PluginSettings />)}
              {activeTab === 'pets' && <PetSettings />}
              {activeTab === 'computerUse' && <ComputerUseSettings />}
              {activeTab === 'browserUse' && <BrowserUseSettings />}
              {activeTab === 'trace' && <TraceList />}
              {activeTab === 'diagnostics' && <DiagnosticsSettings />}
              {activeTab === 'about' && <AboutSettings />}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function TabButton({ icon: Icon, label, active, onClick }: { icon: LucideIcon; label: string; active: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)

  // The rail is taller than its viewport, and Settings remounts whenever the
  // tab is re-entered — from a trace tab's "back to list", say — with the
  // scroll position reset to the top. Without this the selected section can be
  // highlighted somewhere off-screen. `nearest` is a no-op when already visible.
  useEffect(() => {
    if (!active) return
    ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={`flex h-[30px] w-full shrink-0 items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 text-left text-[13px] transition-[background-color,color] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] max-md:h-11 max-md:w-auto ${
        active
          ? 'bg-[var(--color-surface-selected)] font-medium text-[var(--color-text-primary)]'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]'
      }`}
    >
      <Icon
        size={15}
        strokeWidth={1.75}
        aria-hidden="true"
        className={`shrink-0 ${active ? 'text-[var(--color-brand)]' : 'text-[var(--color-text-tertiary)]'}`}
      />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  )
}

// ─── Skill Settings ──────────────────────────────────────

function SkillSettings() {
  const selectedSkill = useSkillStore((s) => s.selectedSkill)
  const t = useTranslation()

  if (selectedSkill) {
    return (
      <div className="w-full min-w-0">
        <SkillDetail />
      </div>
    )
  }

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader
        title={t('settings.tab.skills')}
        description={getPhoneWorkspace() ? undefined : t('settings.skills.description')}
        className="mb-5"
      />
      <SkillList />
    </div>
  )
}

function PluginSettings() {
  const selectedPlugin = usePluginStore((s) => s.selectedPlugin)
  const t = useTranslation()

  if (selectedPlugin) {
    return (
      <div className="w-full min-w-0">
        <PluginDetail />
      </div>
    )
  }

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader
        title={t('settings.tab.plugins')}
        description={getPhoneWorkspace() ? undefined : t('settings.plugins.description')}
        className="mb-5"
      />
      <PluginList />
    </div>
  )
}
