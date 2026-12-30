import { expect, it, vi } from 'vitest'
import { canOpenPhoneSettingsTab, isSettingsTab, settingsCatalog } from './SettingsCatalog'

// The bridge checks the saved tab before installing the device's preferences.
vi.mock('zustand', () => { throw new Error('Settings loaded a store during phone startup') })
vi.mock('lucide-react', () => { throw new Error('Settings loaded icons during phone startup') })

it('recognizes every desktop tab exactly once and ignores unknown saved values', () => {
  const tabs = settingsCatalog.flatMap(group => group.entries.map(entry => entry.tab))
  expect(tabs).toHaveLength(22)
  expect(new Set(tabs).size).toBe(tabs.length)
  for (const tab of tabs) expect(isSettingsTab(tab)).toBe(true)
  for (const value of ['unavailable', 'constructor', null, 0, ['general']]) expect(isSettingsTab(value)).toBe(false)
})

it.each([
  ['local', { projectRoot: '/app/project' }, true],
  ['LAN', {}, false],
  ['remote', { remote: true }, false],
] as const)('checks each settings page before opening it on %s', (_name, host, local) => {
  for (const tab of ['runtime', 'general', 'providers', 'activity', 'agents', 'skills', 'plugins', 'mcp'] as const) {
    expect(canOpenPhoneSettingsTab(tab, host), tab).toBe(true)
  }
  for (const tab of ['network', 'data', 'memory'] as const) {
    expect(canOpenPhoneSettingsTab(tab, host), tab).toBe(local)
  }
  for (const tab of ['voice', 'computerUse'] as const) {
    expect(canOpenPhoneSettingsTab(tab, host), tab).toBe(!local)
  }
  for (const tab of ['pets', 'remoteHosts', 'h5Access', 'adapters', 'terminal', 'browserUse', 'trace', 'diagnostics', 'about'] as const) {
    expect(canOpenPhoneSettingsTab(tab, host), tab).toBe(false)
  }
})

it('never grants local settings to a remote host reporting a project path', () => {
  const host = { projectRoot: '/app/project', remote: true }
  expect(canOpenPhoneSettingsTab('data', host)).toBe(false)
  expect(canOpenPhoneSettingsTab('network', host)).toBe(false)
})
