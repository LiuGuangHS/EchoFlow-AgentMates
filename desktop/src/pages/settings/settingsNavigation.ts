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
  SquareTerminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import type { PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import type { TranslationKey } from '@/i18n'
import { canOpenPhoneSettingsTab, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import type { SettingsTab } from '@/stores/uiStore'

type Control = TranslationKey | { label: TranslationKey; target: TranslationKey }

export type SettingsNavEntry = {
  tab: SettingsTab
  icon: LucideIcon
  label: TranslationKey
  controls?: Control[]
  desktopControls?: Control[]
}

type SettingsNavGroup = { label: TranslationKey; entries: SettingsNavEntry[] }

const behaviorControls: Control[] = [
  'settings.general.defaultPermissionTitle', 'settings.general.effortDefaultLabel',
  'settings.general.thinkingEnabled', 'settings.general.outputStyleTitle',
  'settings.general.workflowKeywordEnabled', 'settings.general.autoQuestionEnabled',
  'settings.general.autoQuestionTimeout',
  { label: 'settings.general.defaultPermissionLabel', target: 'settings.general.defaultPermissionTitle' },
  { label: 'settings.general.autoQuestionTitle', target: 'settings.general.autoQuestionEnabled' },
]

const groups: SettingsNavGroup[] = [
  {
    label: 'settings.navGroup.models',
    entries: [
      { tab: 'providers', icon: Server, label: 'settings.tab.providers' },
      {
        tab: 'runtime', icon: Cpu, label: 'settings.tab.runtime',
        controls: behaviorControls,
        desktopControls: [
          'settings.runtime.discovery.title',
          { label: 'settings.runtime.antigravity.name', target: 'settings.runtime.discovery.title' },
          'settings.runtime.claude.title', 'settings.runtime.deepseek.title',
          'settings.general.agentTeamsTitle', 'settings.general.autoDreamTitle',
        ],
      },
    ],
  },
  {
    label: 'settings.navGroup.preferences',
    entries: [
      {
        tab: 'general', icon: SlidersHorizontal, label: 'settings.tab.general',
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
          'settings.general.autoCompactPercentTitle', 'settings.general.outputLimitRetryTitle',
          'settings.general.agentTeamsEnabled', 'settings.general.subagentConcurrencyTitle',
          'settings.general.autoDreamEnabled',
        ],
      },
      { tab: 'network', icon: Network, label: 'settings.tab.network' },
      { tab: 'data', icon: Database, label: 'settings.tab.data' },
      {
        tab: 'voice', icon: Mic, label: 'settings.tab.voice',
        controls: ['voice.settings.models.title', 'voice.settings.mic.title', 'voice.settings.test.title'],
      },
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
      { tab: 'about', icon: Info, label: 'settings.tab.about' },
    ],
  },
]

export function settingsNavigation(workspace: PhoneWorkspace | null, automation?: PhoneAutomation) {
  if (!workspace) return groups
  const statuses: Control[] = []
  if (automation?.agentTeamsEnabled !== undefined) statuses.push('settings.general.agentTeamsTitle')
  if (automation?.autoDreamEnabled !== undefined) statuses.push('settings.general.autoDreamTitle')
  return groups.map(group => ({
    ...group,
    entries: group.entries.filter(({ tab }) => canOpenPhoneSettingsTab(tab, workspace)).map(entry => {
      if (!statuses.length || (entry.tab !== 'general' && entry.tab !== 'runtime')) return entry
      return { ...entry, controls: [...(entry.controls ?? []), ...statuses] }
    }),
  })).filter(group => group.entries.length > 0)
}
