import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import * as notifications from '../../context/notifications.js'
import { useClaudeCodeHintRecommendation } from '../../hooks/useClaudeCodeHintRecommendation.js'
import * as recommendations from '../../hooks/usePluginRecommendationBase.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import * as analytics from '../../services/analytics/index.js'
import { assertInstallableScope, installPluginOp } from '../../services/plugins/pluginOperations.js'
import * as config from '../../utils/config.js'
import * as logging from '../../utils/log.js'
import type { PluginHintRecommendation } from '../../utils/plugins/hintRecommendation.js'
import * as markets from '../../utils/plugins/marketplaceManager.js'
import { OFFICIAL_MARKETPLACE_NAME } from '../../utils/plugins/officialMarketplace.js'
import * as installation from '../../utils/plugins/pluginInstallationHelpers.js'
import { PluginMarketplaceEntrySchema } from '../../utils/plugins/schemas.js'

const pluginId = 'sample@' + OFFICIAL_MARKETPLACE_NAME
const pluginData = {
  entry: PluginMarketplaceEntrySchema().parse({ name: 'sample', source: './plugins/sample' }),
  marketplaceInstallLocation: '/fixture',
}

beforeEach(() => {
  spyOn(markets, 'getPluginById').mockResolvedValue(pluginData)
})

afterEach(() => mock.restore())

const failures: Array<[Extract<installation.InstallCoreResult, { ok: false }>, string]> = [
  [{ ok: false, reason: 'local-source-no-location', pluginName: 'sample' }, 'without marketplace install location'],
  [{ ok: false, reason: 'settings-write-failed', message: 'read-only' }, 'Failed to update settings: read-only'],
  [{
    ok: false, reason: 'resolution-failed',
    resolution: { ok: false, reason: 'cycle', chain: ['sample', 'dep', 'sample'] },
  }, 'Dependency cycle: sample → dep → sample'],
  [{ ok: false, reason: 'blocked-by-policy', pluginName: 'sample' }, 'Plugin "sample" is blocked'],
  [{
    ok: false, reason: 'dependency-blocked-by-policy', pluginName: 'sample', blockedDependency: 'dep',
  }, 'Plugin "sample" depends on "dep"'],
]

for (const [failure, message] of failures) {
  test('installPluginOp reports ' + failure.reason, async () => {
    spyOn(installation, 'installResolvedPlugin').mockResolvedValue(failure)
    const result = await installPluginOp(pluginId)
    expect(result.success).toBe(false)
    expect(result.message).toContain(message)
  })
}

test('installPluginOp preserves local scope, source location and the dependency note', async () => {
  const install = spyOn(installation, 'installResolvedPlugin').mockResolvedValue({
    ok: true, closure: ['dep@fixture', pluginId], depNote: ' (+1 dependency)',
  })
  const result = await installPluginOp(pluginId, 'local')
  expect(install).toHaveBeenCalledWith({ pluginId, scope: 'local', ...pluginData })
  expect(result).toMatchObject({ success: true, pluginId, pluginName: 'sample', scope: 'local' })
  expect(result.message).toContain('(scope: local) (+1 dependency)')
  expect(() => assertInstallableScope('managed')).toThrow('Invalid scope')
})

type Response = Parameters<ReturnType<typeof useClaudeCodeHintRecommendation>['handleResponse']>[0]

function Respond({ response }: { response: Response }) {
  const { handleResponse } = useClaudeCodeHintRecommendation()
  React.useEffect(() => handleResponse(response), [handleResponse, response])
  return null
}

const responses: Response[] = ['no', 'disable', 'yes']
for (const response of responses) {
  test('plugin hint handles ' + response + ' once and records the decision', async () => {
    let saved = config.DEFAULT_GLOBAL_CONFIG
    spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
    spyOn(config, 'saveGlobalConfig').mockImplementation(update => { saved = update(saved) })
    spyOn(analytics, 'logEvent').mockImplementation(() => {})
    const logError = spyOn(logging, 'logError').mockImplementation(() => {})
    const clearRecommendation = mock()
    const recommendation: PluginHintRecommendation = {
      pluginId, pluginName: 'sample', marketplaceName: OFFICIAL_MARKETPLACE_NAME, sourceCommand: 'sample-cli',
    }
    spyOn(recommendations, 'usePluginRecommendationBase').mockReturnValue({
      recommendation, clearRecommendation, tryResolve: mock(),
    })
    const addNotification = mock<(notification: notifications.Notification) => void>()
    spyOn(notifications, 'useNotifications').mockReturnValue({ addNotification, removeNotification: mock() })
    const install = spyOn(installation, 'installPluginFromMarketplace')
      .mockResolvedValue({ success: false, error: 'read-only' })
    renderToScreen(<Respond response={response} />, 100)
    await Bun.sleep(0)
    expect(clearRecommendation).toHaveBeenCalledTimes(1)
    expect(saved.claudeCodeHints?.plugin).toEqual([pluginId])
    expect(saved.claudeCodeHints?.disabled === true).toBe(response === 'disable')
    if (response !== 'yes') {
      expect(install).not.toHaveBeenCalled()
      expect(addNotification).not.toHaveBeenCalled()
      return
    }
    expect(install).toHaveBeenCalledWith({
      pluginId, entry: pluginData.entry, marketplaceName: OFFICIAL_MARKETPLACE_NAME, scope: 'user', trigger: 'hint',
    })
    expect(logError).toHaveBeenCalledWith(new Error('read-only'))
    expect(addNotification).toHaveBeenCalledTimes(1)
    expect(addNotification.mock.calls[0]?.[0].key).toBe('hint-plugin-install-failed')
  })
}
