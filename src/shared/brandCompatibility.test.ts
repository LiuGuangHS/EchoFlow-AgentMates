import { expect, test } from 'bun:test'
import {
  getLegacyDesktopStorageKeys,
  INTERMEDIATE_DESKTOP_STORAGE_KEYS,
  LEGACY_STORAGE_KEY_MAP,
} from './brandCompatibility'

test.each([
  ['agentmates-open-tabs', 'openTabs'],
  ['agentmates-session-runtime', 'sessionRuntime'],
  ['agentmates-locale', 'locale'],
  ['agentmates-active-settings-tab', 'activeSettingsTab'],
  ['agentmates-sidebar-width', 'sidebarWidth'],
  ['agentmates-app-zoom', 'appZoom'],
  ['agentmates-chat-appearance', 'chatAppearance'],
  ['agentmates-open-target-preferences', 'openTargetPreferences'],
] as const)('prefers the v0.7.7 source for %s', (target, name) => {
  expect(getLegacyDesktopStorageKeys(target)).toEqual([
    LEGACY_STORAGE_KEY_MAP[name], INTERMEDIATE_DESKTOP_STORAGE_KEYS[name],
  ])
})

test('keeps unrelated desktop preference sources in their existing order', () => {
  expect(getLegacyDesktopStorageKeys('agentmates-theme')).toEqual([
    INTERMEDIATE_DESKTOP_STORAGE_KEYS.theme, LEGACY_STORAGE_KEY_MAP.theme,
  ])
  expect(getLegacyDesktopStorageKeys('agentmates-prevent-sleep-while-running')).toEqual([LEGACY_STORAGE_KEY_MAP.preventSleep])
  expect(getLegacyDesktopStorageKeys('unknown')).toEqual([])
})
