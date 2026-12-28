import { H5Settings } from './settings/H5Settings'
import { canOpenPhoneSettingsTab, getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { getDesktopHost } from '@/lib/desktopHost'
import { getServerBaseUrl, isLoopbackServerUrl } from '@/lib/desktopRuntime'
import { useMobileShellLayout } from '@/components/mobile/mobileShellLayout'
import { useEffect, useRef, useState } from 'react'
import {
  BookOpen,
  Bot,
  Box,
  ChartNoAxesColumn,
  Cpu,
  Database,
  Globe,
  HeartPulse,
  Info,
  MessageSquare,
  Mic,
  Monitor,
  MousePointer2,
  Network,
  PawPrint,
  Plug,
  Puzzle,
  QrCode,
  Server,
  SlidersHorizontal,
  Smartphone,
  SquareTerminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import { useTranslation, type TranslationKey } from '../i18n'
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
import { DataSettings } from './settings/DataSettings'
import { TraceList } from './TraceList'

export function Settings() {
  const desktop = getDesktopHost().isDesktop
  const shellLayout = useMobileShellLayout(desktop)
  const localPreview = shellLayout === 'desktop' && isLoopbackServerUrl(getServerBaseUrl())
  return desktop || localPreview || getPhoneWorkspace() ? <DesktopSettings /> : <H5Settings />
}

type SettingsNavEntry = { tab: SettingsTab; icon: LucideIcon; label: TranslationKey }

const SETTINGS_NAV_GROUPS: { label: TranslationKey; entries: SettingsNavEntry[] }[] = [
  {
    label: 'settings.navGroup.models',
    entries: [
      { tab: 'providers', icon: Server, label: 'settings.tab.providers' },
      { tab: 'runtime', icon: Cpu, label: 'settings.tab.runtime' },
    ],
  },
  {
    label: 'settings.navGroup.preferences',
    entries: [
      { tab: 'general', icon: SlidersHorizontal, label: 'settings.tab.general' },
      { tab: 'network', icon: Network, label: 'settings.tab.network' },
      { tab: 'data', icon: Database, label: 'settings.tab.data' },
      { tab: 'voice', icon: Mic, label: 'settings.tab.voice' },
      { tab: 'pets', icon: PawPrint, label: 'settings.tab.pets' },
    ],
  },
  {
    label: 'settings.navGroup.capabilities',
    entries: [
      { tab: 'agents', icon: Bot, label: 'settings.tab.agents' },
      { tab: 'skills', icon: Box, label: 'settings.tab.skills' },
      { tab: 'plugins', icon: Puzzle, label: 'settings.tab.plugins' },
      { tab: 'mcp', icon: Plug, label: 'settings.tab.mcp' },
      { tab: 'memory', icon: BookOpen, label: 'settings.tab.memory' },
      { tab: 'computerUse', icon: MousePointer2, label: 'settings.tab.computerUse' },
      { tab: 'browserUse', icon: Globe, label: 'settings.browserUse.title' },
    ],
  },
  {
    label: 'settings.navGroup.access',
    entries: [
      { tab: 'remoteHosts', icon: Monitor, label: 'remoteHost.title' },
      { tab: 'h5Access', icon: QrCode, label: 'settings.tab.h5Access' },
      { tab: 'adapters', icon: MessageSquare, label: 'settings.tab.adapters' },
    ],
  },
  {
    label: 'settings.navGroup.tools',
    entries: [
      { tab: 'terminal', icon: SquareTerminal, label: 'settings.tab.terminal' },
      { tab: 'activity', icon: ChartNoAxesColumn, label: 'settings.tab.activity' },
      { tab: 'trace', icon: Workflow, label: 'settings.tab.trace' },
      { tab: 'diagnostics', icon: HeartPulse, label: 'settings.tab.diagnostics' },
    ],
  },
]

/** Set apart below a rule, the way the reference rail ends. */
const SETTINGS_NAV_ABOUT: SettingsNavEntry = { tab: 'about', icon: Info, label: 'settings.tab.about' }

function locateSetting(content: HTMLElement, title: string) {
  const row = Array.from(content.querySelectorAll<HTMLElement>('[data-setting-title]'))
    .find(element => element.dataset.settingTitle === title)
  const target = row ?? Array.from(content.querySelectorAll<HTMLElement>('[data-setting-section]'))
    .find(element => element.dataset.settingSection === title)
  if (!target) return

  target.scrollIntoView?.({ block: row ? 'center' : 'start' })
  return row?.querySelector('[data-setting-controls]') ?? target
}

export function DesktopSettings() {
  const workspace = getPhoneWorkspace()
  const selectedTab = useUIStore((s) => s.activeSettingsTab)
  const groups = workspace ? SETTINGS_NAV_GROUPS.map(group => ({
    ...group,
    entries: group.entries.filter(({ tab }) => canOpenPhoneSettingsTab(tab, workspace)),
  })).filter(group => group.entries.length) : SETTINGS_NAV_GROUPS
  const activeTab = workspace && !canOpenPhoneSettingsTab(selectedTab, workspace) ? 'general' : selectedTab
  const setActiveTab = useUIStore((s) => s.setActiveSettingsTab)
  const pendingSettingsTab = useUIStore((s) => s.pendingSettingsTab)
  const contentRef = useRef<HTMLDivElement>(null)
  const loginPaneHost = useRef<HTMLDivElement>(null)
  const [loginActive, setLoginActive] = useState(false)
  const [target, setTarget] = useState<{ tab: SettingsTab; title: string }>()
  const t = useTranslation()

  useEffect(() => {
    if (!target || pendingSettingsTab) return
    const content = contentRef.current
    if (target.tab !== activeTab || !content) {
      setTarget(undefined)
      return
    }

    // A row can mount before its control is enabled. Scroll once while waiting for it.
    let controls: Element | undefined
    const focusSetting = () => {
      if (!controls?.isConnected) controls = locateSetting(content, target.title)
      const control = controls?.querySelector<HTMLElement>(
        ':is(input, button, select, textarea, [tabindex="0"]):not(:disabled, [type="hidden"], [tabindex="-1"], [aria-disabled="true"])',
      )
      if (!control) return false
      control.focus({ preventScroll: true })
      return content.ownerDocument.activeElement === control
    }
    if (focusSetting()) {
      setTarget(undefined)
      return
    }

    const cancel = () => {
      observer.disconnect()
      setTarget(current => current === target ? undefined : current)
    }
    const observer = new MutationObserver(() => {
      if (focusSetting()) cancel()
    })
    observer.observe(content, { childList: true, subtree: true, attributeFilter: ['disabled', 'aria-disabled', 'tabindex'] })
    const timeout = window.setTimeout(cancel, 3000)
    document.addEventListener('pointerdown', cancel, true)
    document.addEventListener('keydown', cancel, true)
    document.addEventListener('input', cancel, true)
    return () => {
      observer.disconnect()
      window.clearTimeout(timeout)
      document.removeEventListener('pointerdown', cancel, true)
      document.removeEventListener('keydown', cancel, true)
      document.removeEventListener('input', cancel, true)
    }
  }, [activeTab, pendingSettingsTab, target])

  useEffect(() => {
    if (!pendingSettingsTab) return
    setActiveTab(pendingSettingsTab)
    if (contentRef.current) contentRef.current.scrollTop = 0
    useUIStore.getState().setPendingSettingsTab(null)
  }, [pendingSettingsTab, setActiveTab])

  const navItem = ({ tab, icon, label }: SettingsNavEntry) => (
    <TabButton key={tab} icon={icon} label={t(label)} active={activeTab === tab} onClick={() => setActiveTab(tab)} />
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
          <div className="mb-3 shrink-0 max-md:mb-1">
            <SettingsSearch onSelect={tab => useUIStore.getState().setPendingSettingsTab(tab)}
              onLocate={(tab, title) => {
                setTarget({ tab, title })
                useUIStore.getState().setPendingSettingsTab(tab)
              }} />
          </div>
          <div className="flex flex-col shrink-0 max-md:flex-row max-md:overflow-x-auto">
            {groups.map(({ label, entries }) => (
              <div key={label} role="group" aria-labelledby={label} className="flex shrink-0 flex-col gap-px md:mt-3 md:first:mt-0 max-md:flex-row">
                <h2 id={label} className="px-2.5 pb-1 text-xs font-semibold text-[var(--color-text-tertiary)] max-md:sr-only">{t(label)}</h2>
                {entries.map(navItem)}
              </div>
            ))}
            <div aria-hidden="true" className="mx-2.5 my-2 h-px shrink-0 bg-[var(--color-border)] max-md:mx-1 max-md:h-auto max-md:w-px" />
            {workspace
              ? <TabButton icon={Smartphone} label={t('mobile.workspace.phoneSettings')} active={false} onClick={() => workspace.navigate('settings')} />
              : navItem(SETTINGS_NAV_ABOUT)}
          </div>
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
            aria-hidden={activeTab === 'providers' && loginActive ? true : undefined}
            {...(activeTab === 'providers' && loginActive ? { inert: '' } : {})}
            className="absolute inset-0 overflow-y-auto [scrollbar-gutter:stable]"
          >
            <div data-testid="settings-page-frame" className="mx-auto w-full max-w-[1120px] px-10 pt-9 pb-[72px] max-md:px-4 max-md:pt-4">
              {activeTab === 'providers' && <ProviderSettings loginPaneHost={loginPaneHost} onLoginActive={setLoginActive} />}
              {activeTab === 'runtime' && <RuntimeSettings />}
              {activeTab === 'activity' && <ActivitySettings browserMode={!!workspace} />}
              {activeTab === 'general' && <GeneralSettings />}
              {activeTab === 'network' && <NetworkSettings />}
              {activeTab === 'data' && <DataSettings />}
              {activeTab === 'voice' && <VoiceInputSettings />}
              {activeTab === 'remoteHosts' && <RemoteHostSettings />}
              {activeTab === 'h5Access' && <H5AccessSettings />}
              {activeTab === 'adapters' && <AdapterSettings />}
              {activeTab === 'terminal' && <TerminalSettings showPreferences />}
              {activeTab === 'mcp' && <McpSettings />}
              {activeTab === 'agents' && <AgentManager />}
              {activeTab === 'skills' && <SkillSettings />}
              {activeTab === 'memory' && <MemorySettings />}
              {activeTab === 'plugins' && <PluginSettings />}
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
        description={t('settings.skills.description')}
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
        description={t('settings.plugins.description')}
        className="mb-5"
      />
      <PluginList />
    </div>
  )
}
