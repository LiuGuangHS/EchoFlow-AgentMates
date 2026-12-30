import {
  Activity,
  Bell,
  BookOpen,
  Bot,
  Box,
  ChartNoAxesColumn,
  Cpu,
  Database,
  Globe,
  HeartPulse,
  Info,
  LayoutGrid,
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
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  SquareTerminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import type { EchoFlowSiHubStatus } from '@/api/echoflow'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import type { TranslationKey } from '@/i18n'
import type { PhoneWorkspace } from '@/lib/phoneWorkspace'
import { hasPhoneProviderKey, needsSiHubLogin, usesPairedProviderApi } from '@/lib/providerModels'
import type { useProviderStore } from '@/stores/providerStore'
import { phoneSettingsSections, type PhoneSettingsSection } from '../../../../src/shared/phoneWorkspace'
import { canOpenPhoneSettingsTab, settingsCatalog, type SettingsTab } from '../SettingsCatalog'
import { providerTabOf } from './providerListSearch'

// Cross-page search only knows the loaded catalog. The provider panel can also
// confirm the current desktop account once its own refresh has settled.
export function canChooseDefaultModel(
  state: ReturnType<typeof useProviderStore.getState>,
  options: {
    hasModels: boolean
    catalogName: string | null
    catalogId?: string | null
    workspace: PhoneWorkspace | null
    restricted?: boolean
    oauthAccount?: EchoFlowSiHubStatus | null
  },
) {
  const { providers, activeId, hasLoadedProviders, error, isLoading, isActivating } = state
  if (!options.hasModels || !hasLoadedProviders || error || isLoading || isActivating) return false
  // Older catalogs omit the owner. A null owner identifies the official provider.
  if (options.catalogId !== undefined && options.catalogId !== activeId) return false
  const savedOnly = !!options.workspace?.projectRoot
  const active = providers.find(provider => provider.id === activeId)
  if (!active) return !savedOnly && providerTabOf(activeId) === 'official'
  if (active.name !== options.catalogName || (savedOnly && !hasPhoneProviderKey(active))) return false
  const restricted = options.restricted ?? (!!options.workspace || usesPairedProviderApi(providers))
  return restricted || !needsSiHubLogin(active.credentialSource, options.oauthAccount)
}

type Control = TranslationKey | { label: TranslationKey; target: TranslationKey }

export type SettingsNavEntry = {
  tab: SettingsTab
  icon: LucideIcon
  label: TranslationKey
  controls?: Control[]
  desktopControls?: Control[]
}

type SettingsNavGroup = { label: TranslationKey; entries: SettingsNavEntry[] }

const phoneSections: Record<PhoneSettingsSection, Pick<SettingsNavEntry, 'icon' | 'label'>> = {
  notifications: { icon: Bell, label: 'settings.general.notificationsTitle' },
  permissions: { icon: ShieldCheck, label: 'settings.computerUse.osPermTitle' },
  about: { icon: Info, label: 'settings.tab.about' },
}

// Native shortcuts leave the workspace without selecting a persisted settings tab.
export function phoneSettingsActions(workspace: PhoneWorkspace) {
  return [
    { icon: Smartphone, label: 'mobile.workspace.phoneSettings' as const, open: () => workspace.navigate('settings') },
    ...phoneSettingsSections.map(section => ({
      ...phoneSections[section],
      open: () => workspace.navigate('settings', section),
    })),
    { icon: LayoutGrid, label: 'mobile.workspace.phoneTools' as const, open: () => workspace.navigate('dashboard') },
    { icon: Activity, label: 'mobile.workspace.hostActivity' as const, open: () => workspace.navigate('activity') },
  ]
}

const behaviorControls: Control[] = [
  'settings.general.defaultPermissionTitle', 'settings.general.effortDefaultLabel',
  'settings.general.thinkingEnabled', 'settings.general.outputStyleTitle',
  'settings.general.workflowKeywordEnabled', 'settings.general.autoQuestionEnabled',
  'settings.general.autoQuestionTimeout',
  { label: 'settings.general.defaultPermissionLabel', target: 'settings.general.defaultPermissionTitle' },
  { label: 'settings.general.autoQuestionTitle', target: 'settings.general.autoQuestionEnabled' },
]

const icons = {
  BookOpen, Bot, Box, ChartNoAxesColumn, Cpu, Database, Globe, HeartPulse, Info, MessageSquare,
  Mic, Monitor, MousePointer2, Network, PawPrint, Plug, Puzzle, QrCode, Server, SlidersHorizontal,
  SquareTerminal, Workflow,
}

const localPreferences: Control[] = [
  'settings.general.autoCompactPercentTitle', 'settings.general.outputLimitRetryTitle',
  'settings.general.subagentConcurrencyTitle', 'settings.general.leanModeEnabled',
]

const pageControls: Partial<Record<SettingsTab, Pick<SettingsNavEntry, 'controls' | 'desktopControls'>>> = {
  runtime: {
    controls: behaviorControls,
    desktopControls: [
      'settings.runtime.discovery.title',
      { label: 'settings.runtime.antigravity.name', target: 'settings.runtime.discovery.title' },
      'settings.runtime.claude.title', 'settings.runtime.deepseek.title',
      'settings.general.agentTeamsTitle', 'settings.general.autoDreamTitle',
    ],
  },
  general: {
    controls: [
      'settings.general.appearanceTitle', 'settings.general.appearance.followSystem', 'settings.themes.title',
      'settings.general.languageTitle', 'settings.general.responseLangTitle',
      'settings.general.sidebarPosition', 'settings.general.activityDisplay', 'settings.general.completionSound',
      'settings.chatAppearance.title', 'settings.chatAppearance.font', 'settings.chatAppearance.fontSize',
      'settings.chatAppearance.width', 'settings.chatAppearance.selectionMenuPlacement',
      'settings.tabs.title', 'settings.tabs.limit', 'settings.tabs.restoreOnLaunch',
      'settings.general.chatSendBehaviorTitle', ...behaviorControls,
    ],
    desktopControls: [
      'settings.general.notificationsTitle',
      'settings.general.launchAtLogin', 'settings.general.startHidden', 'settings.general.fileLinkAction',
      'settings.general.promptHistoryArrows',
      { label: 'settings.general.promptHistoryArrowsDescription', target: 'settings.general.promptHistoryArrows' },
      ...localPreferences, 'settings.general.agentTeamsEnabled', 'settings.general.autoDreamEnabled',
    ],
  },
  network: { controls: ['settings.general.networkTimeout', 'settings.general.webFetchPreflightEnabled'] },
  data: {
    controls: [
      'settings.general.localRedactionEnabled',
      { label: 'settings.general.localRedactionTitle', target: 'settings.general.localRedactionEnabled' },
    ],
  },
  voice: { controls: ['voice.settings.models.title', 'voice.settings.mic.title', 'voice.settings.test.title'] },
}

const groups: SettingsNavGroup[] = settingsCatalog.map(group => ({
  label: group.label,
  entries: group.entries.map(({ tab, label, icon }) => ({ tab, label, icon: icons[icon], ...pageControls[tab] })),
}))

export function settingsNavigation(workspace: PhoneWorkspace | null, automation?: PhoneAutomation, browserVisible = false) {
  if (!workspace) return groups
  const runtime: Control[] = []
  const general: Control[] = []
  if (workspace.projectRoot && !workspace.remote) {
    runtime.push(
      { label: 'settings.general.agentTeamsTitle', target: 'settings.general.agentTeamsEnabled' },
      { label: 'settings.general.autoDreamTitle', target: 'settings.general.autoDreamEnabled' },
      'settings.general.agentTeamsEnabled', 'settings.general.autoDreamEnabled',
    )
    general.push(...localPreferences)
  } else {
    if (typeof automation?.agentTeamsEnabled === 'boolean') runtime.push('settings.general.agentTeamsTitle')
    if (typeof automation?.autoDreamEnabled === 'boolean') runtime.push('settings.general.autoDreamTitle')
    if (typeof automation?.leanModeEnabled === 'boolean') general.push('settings.general.leanModeEnabled')
    if (typeof automation?.skipWebFetchPreflight === 'boolean') general.push('settings.general.webFetchPreflightEnabled')
    if (workspace.remote && browserVisible) {
      general.push({ label: 'settings.browserUse.title', target: 'settings.browserUse.enable' }, 'settings.browserUse.enable')
    }
  }
  const phoneControls: Partial<Record<SettingsTab, Control[]>> = {
    general: [...runtime, ...general],
    runtime,
    mcp: [
      'slash.inspector.status.mcpConnections',
      { label: 'settings.mcp.title', target: 'slash.inspector.status.mcpConnections' },
    ],
  }
  return groups.map(group => ({
    ...group,
    entries: group.entries.filter(({ tab }) => canOpenPhoneSettingsTab(tab, workspace)).map(entry => {
      const extra = phoneControls[entry.tab]
      return extra?.length ? { ...entry, controls: [...(entry.controls ?? []), ...extra] } : entry
    }),
  })).filter(group => group.entries.length > 0)
}
