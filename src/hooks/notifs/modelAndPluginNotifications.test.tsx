import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { LegacyRoot } from 'react-reconciler/constants.js'
import * as state from '../../bootstrap/state.js'
import * as notifications from '../../context/notifications.js'
import { createNode } from '../../ink/dom.js'
import reconciler from '../../ink/reconciler.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as config from '../../utils/config.js'
import * as providers from '../../utils/model/providers.js'
import * as lsp from '../../utils/plugins/lspRecommendation.js'
import * as marketplace from '../../utils/plugins/marketplaceManager.js'
import * as startup from '../../utils/plugins/officialMarketplaceStartupCheck.js'
import * as plugins from '../../utils/plugins/pluginInstallationHelpers.js'
import { PluginMarketplaceEntrySchema } from '../../utils/plugins/schemas.js'
import * as settings from '../../utils/settings/settings.js'
import { useLspPluginRecommendation } from '../useLspPluginRecommendation.js'
import { useOfficialMarketplaceNotification } from '../useOfficialMarketplaceNotification.js'
import { useDeprecationWarningNotification } from './useDeprecationWarningNotification.js'
import { useModelMigrationNotifications } from './useModelMigrationNotifications.js'

beforeEach(() => {
  spyOn(state, 'getIsRemoteMode').mockReturnValue(false)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
})

afterEach(() => mock.restore())

// Keep the same React hook state across model, config and tracked-file changes.
function mount() {
  const store = createStore(getDefaultAppState())
  const fail = (error: unknown) => { throw error }
  const root = reconciler.createContainer(
    createNode('ink-root'), LegacyRoot, null, false, null, 'notices', fail, fail, fail, () => {}, null,
  )
  function render(node: React.ReactNode) {
    reconciler.updateContainerSync(node, root, null, () => {})
    reconciler.flushSyncWork()
    reconciler.flushPassiveEffects()
  }
  return {
    store,
    show: (node: React.ReactNode) => render(<AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>),
    [Symbol.dispose]: () => render(null),
  }
}

function captureNotices() {
  const notices: notifications.Notification[] = []
  spyOn(notifications, 'useNotifications').mockImplementation(() => ({
    addNotification: notice => notices.push(notice),
    removeNotification: mock(),
  }))
  return notices
}

for (const queued of [false, true]) {
  test(`model switches replace only the old deprecation warning (queued=${queued})`, () => {
    spyOn(providers, 'getAPIProvider').mockReturnValue('firstParty')
    using view = mount()
    const other = queued ? { key: 'other', text: 'other', priority: 'high' as const } : null
    view.store.setState(s => ({ ...s, notifications: { current: other, queue: [] } }))
    let remove!: (key: string) => void
    function Model({ name }: { name: string | null }) {
      remove = notifications.useNotifications().removeNotification
      useDeprecationWarningNotification(name)
      return null
    }
    const current = () => view.store.getState().notifications
    const warning = () => queued ? current().queue[0] : current().current
    try {
      view.show(<Model name={null} />)
      expect(current()).toEqual({ current: other, queue: [] })
      view.show(<Model name="claude-3-opus" />)
      const first = warning()
      expect(first).toMatchObject({ key: 'model-deprecation-warning', text: expect.stringContaining('Claude 3 Opus') })
      view.show(<Model name="claude-3-opus-20240229" />)
      expect(warning()).toBe(first)
      view.show(<Model name="claude-3-7-sonnet" />)
      expect(warning()).toMatchObject({ text: expect.stringContaining('Claude 3.7 Sonnet') })
      expect(current().queue).toHaveLength(queued ? 1 : 0)
      view.show(<Model name="sonnet" />)
      expect(current()).toEqual({ current: other, queue: [] })
      view.show(<Model name="claude-3-7-sonnet" />)
      expect(warning()).toMatchObject({ text: expect.stringContaining('Claude 3.7 Sonnet') })
    } finally {
      remove('model-deprecation-warning')
    }
  })
}

function Startup() {
  useModelMigrationNotifications()
  useOfficialMarketplaceNotification()
  return null
}

test('startup is silent for expired migrations and installed marketplaces, and skips remote checks', async () => {
  const notices = captureNotices()
  const check = spyOn(startup, 'checkAndInstallOfficialMarketplace').mockResolvedValue({
    installed: false, skipped: true, reason: 'already_installed',
  })
  using view = mount()
  spyOn(Date, 'now').mockReturnValue(10_000)
  spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, opusProMigrationTimestamp: 7_000 })
  view.show(<Startup />)
  await setImmediate()
  view.show(null)
  spyOn(state, 'getIsRemoteMode').mockReturnValue(true)
  view.show(<Startup />)
  await setImmediate()
  expect(check).toHaveBeenCalledTimes(1)
  expect(notices).toEqual([])
})

test('recent migrations and install results keep their order and run once across refreshes', async () => {
  const notices = captureNotices()
  const check = spyOn(startup, 'checkAndInstallOfficialMarketplace').mockResolvedValue({
    installed: true, skipped: false, configSaveFailed: true,
  })
  using view = mount()
  spyOn(Date, 'now').mockReturnValue(10_000)
  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, sonnet45To46MigrationTimestamp: 7_001, legacyOpusMigrationTimestamp: 10_000,
  })
  view.show(<Startup />)
  await setImmediate()
  view.show(<Startup />)
  await setImmediate()
  expect(check).toHaveBeenCalledTimes(1)
  expect(notices).toMatchObject([
    { key: 'sonnet-46-update', priority: 'high', timeoutMs: 3000 },
    { key: 'opus-pro-update', text: expect.stringContaining('CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP=1'), timeoutMs: 8000 },
    { key: 'marketplace-config-save-failed', priority: 'immediate' },
    { key: 'marketplace-installed', priority: 'immediate' },
  ])
})

test('LSP skips empty and checked files, clears the recommendation after install and preserves other settings', async () => {
  const notices = captureNotices()
  using view = mount()
  let shown = false
  spyOn(state, 'hasShownLspRecommendationThisSession').mockImplementation(() => shown)
  spyOn(state, 'setLspRecommendationShownThisSession').mockImplementation(value => { shown = value })
  const match = spyOn(lsp, 'getMatchingLspPlugins').mockResolvedValueOnce([]).mockResolvedValue([{
    pluginId: 'ts@fixture', pluginName: 'ts', marketplaceName: 'fixture',
    isOfficial: false, extensions: ['.ts'], command: 'ts-server',
  }])
  const entry = PluginMarketplaceEntrySchema().parse({ name: 'ts', source: './ts' })
  spyOn(marketplace, 'getPluginById').mockResolvedValue({ entry, marketplaceInstallLocation: '/fixture' })
  const install = spyOn(plugins, 'cacheAndRegisterPlugin').mockResolvedValue('/fixture/ts')
  spyOn(settings, 'getSettingsForSource').mockReturnValue({ enabledPlugins: { 'other@fixture': false } })
  const save = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  let result!: ReturnType<typeof useLspPluginRecommendation>
  function Files() {
    result = useLspPluginRecommendation()
    return null
  }
  async function track(...files: string[]) {
    view.store.setState(s => ({ ...s, fileHistory: { ...s.fileHistory, trackedFiles: new Set(files) } }))
    view.show(<Files />)
    await setImmediate()
    view.show(<Files />)
  }
  await track()
  expect(match).not.toHaveBeenCalled()
  await track('readme.txt')
  expect(result.recommendation).toBeNull()
  await track('readme.txt', 'main.ts')
  expect(result.recommendation).toMatchObject({ pluginId: 'ts@fixture', fileExtension: '.ts' })
  result.handleResponse('yes')
  await setImmediate()
  await track('main.ts', 'next.ts')
  expect(result.recommendation).toBeNull()
  expect(match.mock.calls).toEqual([['readme.txt'], ['main.ts']])
  expect(install).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith('userSettings', { enabledPlugins: { 'other@fixture': false, 'ts@fixture': true } })
  expect(notices).toMatchObject([{ key: 'lsp-plugin-installed', priority: 'immediate' }])
})
