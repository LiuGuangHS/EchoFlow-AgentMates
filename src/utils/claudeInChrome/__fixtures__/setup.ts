import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeFileSync, writeSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { createElement } from 'react'
import * as preconnect from '../../apiPreconnect.js'
import * as keychain from '../../secureStorage/keychainPrefetch.js'
import * as mdm from '../../settings/mdm/rawRead.js'

const options = JSON.parse(process.env.CHROME_SETUP_FIXTURE!)
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
process.prependListener('unhandledRejection', error => {
  writeSync(2, String(error))
  process.exit(1)
})

Object.defineProperty(process.stdout, 'isTTY', { value: true })
spyOn(await import('../../envUtils.js'), 'isBareMode').mockReturnValue(true)
const state = await import('../../../bootstrap/state.js')
state.setSessionTrustAccepted(true)
const { saveGlobalConfig } = await import('../../config.js')
saveGlobalConfig(config => ({
  ...config,
  claudeInChromeDefaultEnabled: options.config,
  cachedChromeExtensionInstalled: options.installed,
}))

// No native host, browser data, real extension or external MCP transport.
const common = await import('../common.js')
const name = common.CLAUDE_IN_CHROME_MCP_SERVER_NAME
const open = spyOn(common, 'openInChrome').mockResolvedValue(false)
spyOn(common, 'getAllBrowserDataPaths').mockReturnValue([{ browser: 'chrome', path: 'fixture' }])
const scan = spyOn(await import('../setupPortable.js'), 'isChromeExtensionInstalledPortable')
  .mockResolvedValue(options.installed)
spyOn(await import('../../../services/analytics/growthbook.js'), 'getFeatureValue_CACHED_MAY_BE_STALE')
  .mockImplementation((key, fallback) => key === 'tengu_chrome_auto_enable' ? options.rollout : fallback)
spyOn(await import('../../auth.js'), 'isClaudeAISubscriber').mockReturnValue(options.subscriber)
const chrome = await import('../setup.js')
const setup = spyOn(chrome, 'setupClaudeInChrome').mockReturnValue({
  mcpConfig: { [name]: { type: 'sdk', name, scope: 'dynamic' } },
  allowedTools: [],
  systemPrompt: 'explicit Chrome',
})
const { getBundledSkills } = await import('../../../skills/bundledSkills.js')
const notices: string[] = []

function recheck(isEnabled: () => boolean) {
  state.setChromeFlagOverride(false)
  const cli = isEnabled()
  state.setChromeFlagOverride(undefined)
  process.env.CLAUDE_CODE_ENABLE_CFC = 'off'
  const env = isEnabled()
  delete process.env.CLAUDE_CODE_ENABLE_CFC
  saveGlobalConfig(current => ({ ...current, claudeInChromeDefaultEnabled: false }))
  const config = isEnabled()
  saveGlobalConfig(current => ({ ...current, claudeInChromeDefaultEnabled: undefined }))
  state.setIsInteractive(false)
  const print = isEnabled()
  state.setIsInteractive(true)
  return { cli, env, config, print, restored: isEnabled() }
}

function finish(prompt: string | undefined, server: boolean): never {
  const skills = getBundledSkills()
  assert.ok(skills.some(skill => skill.name === 'simplify'))
  const skill = skills.find(skill => skill.name === name)
  if (skill) assert.equal(skill.isEnabled?.(), true)
  const rechecked = options.recheck && skill?.isEnabled ? recheck(skill.isEnabled) : undefined
  assert.equal(open.mock.calls.length, 0)
  assert.equal(network.mock.calls.length, 0)
  writeFileSync('result', JSON.stringify({
    prompt, server, skill: !!skill, setup: setup.mock.calls.length, scans: scan.mock.calls.length, rechecked, notices,
  }))
  process.exit(0)
}

if (process.argv.includes('--print')) {
  mock.module('../../../cli/print.js', () => ({
    async runHeadless(...args: Parameters<typeof import('../../../cli/print.js').runHeadless>) {
      assert.ok(state.getIsNonInteractiveSession())
      finish(args[7].appendSystemPrompt, !!args[5][name])
    },
  }))
} else {
  const { renderToScreen } = await import('../../../ink/render-to-screen.js')
  const { useChromeExtensionNotification } = await import('../../../hooks/useChromeExtensionNotification.js')
  spyOn(await import('../../../context/notifications.js'), 'useNotifications').mockReturnValue({
    addNotification: notice => { notices.push(notice.key) },
    removeNotification: mock(),
  })
  function Startup() {
    useChromeExtensionNotification()
    return null
  }
  spyOn(await import('../../../interactiveHelpers.js'), 'showSetupScreens').mockResolvedValue(false)
  spyOn(await import('../../../replLauncher.js'), 'launchRepl').mockImplementation(async (root, _, props) => {
    root.unmount()
    assert.ok(state.getIsInteractive())
    renderToScreen(createElement(Startup), 100)
    await setImmediate()
    finish(props.appendSystemPrompt, !!props.dynamicMcpConfig?.[name])
  })
}
