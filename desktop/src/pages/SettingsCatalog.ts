import type { TranslationKey } from '../i18n'

// The bridge reads this catalog before the renderer can load icons or hydrate stores.
// All pages are available on desktop. Each page declares which phone hosts it supports.
type PhoneAccess = 'both' | 'local' | 'paired' | 'none'
type CatalogGroup = {
  label: TranslationKey
  entries: readonly { tab: string; phone: PhoneAccess; label: TranslationKey; icon: string }[]
}

export const settingsCatalog = [
  {
    label: 'settings.navGroup.models',
    entries: [
      { tab: 'providers', phone: 'both', label: 'settings.tab.providers', icon: 'Server' },
      { tab: 'runtime', phone: 'both', label: 'settings.tab.runtime', icon: 'Cpu' },
    ],
  },
  {
    label: 'settings.navGroup.preferences',
    entries: [
      { tab: 'general', phone: 'both', label: 'settings.tab.general', icon: 'SlidersHorizontal' },
      { tab: 'network', phone: 'local', label: 'settings.tab.network', icon: 'Network' },
      { tab: 'data', phone: 'local', label: 'settings.tab.data', icon: 'Database' },
      { tab: 'voice', phone: 'paired', label: 'settings.tab.voice', icon: 'Mic' },
      { tab: 'pets', phone: 'none', label: 'settings.tab.pets', icon: 'PawPrint' },
    ],
  },
  {
    label: 'settings.navGroup.capabilities',
    entries: [
      { tab: 'agents', phone: 'both', label: 'settings.tab.agents', icon: 'Bot' },
      { tab: 'skills', phone: 'both', label: 'settings.tab.skills', icon: 'Box' },
      { tab: 'plugins', phone: 'both', label: 'settings.tab.plugins', icon: 'Puzzle' },
      { tab: 'mcp', phone: 'both', label: 'settings.tab.mcp', icon: 'Plug' },
      { tab: 'memory', phone: 'local', label: 'settings.tab.memory', icon: 'BookOpen' },
      { tab: 'computerUse', phone: 'paired', label: 'settings.tab.computerUse', icon: 'MousePointer2' },
      { tab: 'browserUse', phone: 'none', label: 'settings.browserUse.title', icon: 'Globe' },
    ],
  },
  {
    label: 'settings.navGroup.access',
    entries: [
      { tab: 'remoteHosts', phone: 'none', label: 'remoteHost.title', icon: 'Monitor' },
      { tab: 'h5Access', phone: 'none', label: 'settings.tab.h5Access', icon: 'QrCode' },
      { tab: 'adapters', phone: 'none', label: 'settings.tab.adapters', icon: 'MessageSquare' },
    ],
  },
  {
    label: 'settings.navGroup.tools',
    entries: [
      { tab: 'terminal', phone: 'none', label: 'settings.tab.terminal', icon: 'SquareTerminal' },
      { tab: 'activity', phone: 'both', label: 'settings.tab.activity', icon: 'ChartNoAxesColumn' },
      { tab: 'trace', phone: 'none', label: 'settings.tab.trace', icon: 'Workflow' },
      { tab: 'diagnostics', phone: 'none', label: 'settings.tab.diagnostics', icon: 'HeartPulse' },
      { tab: 'about', phone: 'none', label: 'settings.tab.about', icon: 'Info' },
    ],
  },
] as const satisfies readonly CatalogGroup[]

export type SettingsTab = (typeof settingsCatalog)[number]['entries'][number]['tab']

const phoneAccess = new Map<string, PhoneAccess>()
for (const group of settingsCatalog) {
  for (const entry of group.entries) phoneAccess.set(entry.tab, entry.phone)
}

export function isSettingsTab(value: unknown): value is SettingsTab {
  return typeof value === 'string' && phoneAccess.has(value)
}

export function canOpenPhoneSettingsTab(tab: SettingsTab, host: { projectRoot?: string; remote?: boolean }): boolean {
  const access = phoneAccess.get(tab)
  if (access === 'local') return !!host.projectRoot && !host.remote
  if (access === 'paired') return !host.projectRoot
  return access === 'both'
}
