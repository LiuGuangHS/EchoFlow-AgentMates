import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeFileSync, writeSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { permissionTool } from '../../../../tests/fixtures/toolUseContext.js'
import type { Tools } from '../../../Tool.js'
import * as preconnect from '../../../utils/apiPreconnect.js'
import * as keychain from '../../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../../utils/settings/mdm/rawRead.js'

const scenario = process.env.WEB_BROWSER_FIXTURE
assert.ok(scenario)
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
process.prependListener('unhandledRejection', error => {
  writeSync(2, String(error))
  process.exit(1)
})

const stdin = Object.assign(new PassThrough(), {
  isTTY: true,
  isRaw: false,
  ref() {},
  unref() {},
  setRawMode(enabled: boolean) { this.isRaw = enabled },
})
if (scenario === 'no-input') stdin.destroy()
Object.defineProperty(process, 'stdin', { value: stdin })
Object.defineProperty(process.stdout, 'isTTY', { value: true })
process.once('exit', () => stdin.destroy())

let toolLoaded = false
let panelLoaded = false
let rendered = false
const tool = {
  ...permissionTool({ name: 'WebBrowser', permissionDecision: { behavior: 'ask', message: 'fixture' } }),
  isEnabled() {
    if (scenario === 'enable-error') throw new Error('fixture enablement failed')
    return scenario !== 'disabled'
  },
}
if (scenario === 'no-webview' || scenario === 'webview-error') {
  // Bun.WebView is non-configurable. Inject an unsupported runtime into the real probe.
  const capability = await import('../capability.js')
  const probe = capability.hasWebView
  spyOn(capability, 'hasWebView').mockImplementation(() => probe(scenario === 'no-webview'
    ? {} : { get WebView() { throw new Error('WebView unavailable') } }))
}
if (scenario !== 'shipped') {
  mock.module('../WebBrowserTool.js', () => {
    toolLoaded = true
    if (scenario === 'tool-init') throw new Error('fixture tool initialization failed')
    if (scenario === 'missing') return {}
    if (scenario === 'wrong-name') return { WebBrowserTool: { ...tool, name: 'Other' } }
    if (scenario === 'mcp') return { WebBrowserTool: { ...tool, isMcp: true } }
    if (scenario === 'no-enable') return { WebBrowserTool: { ...tool, isEnabled: undefined } }
    if (scenario === 'no-check') return { WebBrowserTool: { ...tool, checkPermissions: undefined } }
    return {
      ...(scenario === 'marked' && { __stubMissing: true }),
      WebBrowserTool: scenario === 'incomplete' ? { ...tool, call: undefined } : tool,
    }
  })
  mock.module('../WebBrowserPanel.js', () => {
    panelLoaded = true
    if (scenario === 'panel-init') throw new Error('fixture panel initialization failed')
    if (scenario === 'missing-panel') return {}
    if (scenario === 'invalid-panel') return { WebBrowserPanel: {} }
    function Panel() {
      if (scenario === 'panel-render') throw new Error('fixture panel render failed')
      React.useEffect(() => {
        if (scenario === 'panel-effect') throw new Error('fixture panel effect failed')
        rendered = true
      }, [])
      return null
    }
    return {
      ...(scenario === 'marked-panel' && { __stubMissing: true }),
      WebBrowserPanel: scenario === 'memo' ? React.memo(Panel) : Panel,
    }
  })
}

// Skip external startup work without selecting the simple tool preset.
spyOn(await import('../../../utils/envUtils.js'), 'isBareMode').mockReturnValue(true)
const state = await import('../../../bootstrap/state.js')
state.setSessionTrustAccepted(true)
const chrome = await import('../../../utils/claudeInChrome/setup.js')
spyOn(chrome, 'shouldAutoEnableClaudeInChrome').mockImplementation(() =>
  state.getIsInteractive() && scenario !== 'chrome-off' && scenario !== 'unsubscribed',
)
spyOn(await import('../../../utils/auth.js'), 'isClaudeAISubscriber').mockReturnValue(scenario === 'explicit')
const setup = spyOn(chrome, 'setupClaudeInChrome').mockImplementation(() => {
  if (scenario === 'chrome-error') throw new Error('fixture Chrome setup failed')
  return { mcpConfig: {}, allowedTools: [], systemPrompt: 'explicit Chrome' }
})
spyOn(chrome, 'isChromeExtensionInstalled').mockResolvedValue(false)
spyOn(await import('../../../interactiveHelpers.js'), 'showSetupScreens').mockResolvedValue(false)
spyOn(await import('../../../hooks/useIDEIntegration.js'), 'useIDEIntegration').mockImplementation(() => {})
spyOn(await import('../../../hooks/useManagePlugins.js'), 'useManagePlugins').mockImplementation(() => {})
spyOn(await import('../../../hooks/useInboxPoller.js'), 'useInboxPoller').mockImplementation(() => {})
spyOn(await import('../../../utils/backgroundHousekeeping.js'), 'startBackgroundHousekeeping').mockImplementation(() => {})
spyOn(await import('../../../utils/plugins/performStartupChecks.js'), 'performStartupChecks').mockResolvedValue(undefined)
spyOn(await import('../../../services/mcp/MCPConnectionManager.js'), 'MCPConnectionManager')
  .mockImplementation(({ children }) => children)
const query = spyOn(await import('../../../query.js'), 'query').mockImplementation(() => {
  throw new Error('Unexpected model query')
})
const field = spyOn(await import('../../../components/TextInput.js'), 'default')

function finish(tools: Tools, prompt?: string, draft?: string): never {
  assert.equal(query.mock.calls.length, 0)
  assert.equal(network.mock.calls.length, 0)
  assert.ok(tools.some(t => t.name === 'Read'))
  const registered = tools.find(t => t.name === tool.name)
  if (registered) assert.equal(registered, tool)
  writeFileSync('result', JSON.stringify({
    prompt, registered: !!registered, rendered, draft, toolLoaded, panelLoaded,
    chromeSetup: setup.mock.calls.length,
  }))
  process.exit(0)
}

if (scenario === 'print') {
  mock.module('../../../cli/print.js', () => ({
    async runHeadless(...args: Parameters<typeof import('../../../cli/print.js').runHeadless>) {
      assert.ok(state.getIsNonInteractiveSession())
      finish(args[4], args[7].appendSystemPrompt)
    },
  }))
}
const launcher = await import('../../../replLauncher.js')
const launchRepl = launcher.launchRepl
spyOn(launcher, 'launchRepl').mockImplementation(async (root, app, props) => {
  const { getAllBaseTools, getTools, getToolsForDefaultPreset } = await import('../../../tools.js')
  const tools = getTools(app.initialState.toolPermissionContext)
  const base = getAllBaseTools()
  assert.ok(!base.some(t => t.name === 'Other'))
  const builtIn = base.find(t => t.name === tool.name)
  if (builtIn) assert.equal(builtIn, tool)
  if (scenario === 'denied') {
    assert.ok(getToolsForDefaultPreset().includes(tool.name))
    props.initialTools.push({ ...tool, isMcp: true })
  } else {
    assert.equal(getToolsForDefaultPreset().includes(tool.name), tools.includes(tool))
  }
  if (scenario === 'agent') assert.equal(props.mainThreadAgentDefinition?.agentType, 'reader')
  await launchRepl(root, app, props, async (_, element) => {
    root.render(element)
    await setImmediate()
    if (scenario === 'no-input') {
      assert.ok(field.mock.calls.length)
      field.mock.calls.at(-1)![0].onChange('new question')
    } else {
      stdin.write('new question')
    }
    // Ink can yield before committing the edit, even after one event loop turn.
    const deadline = performance.now() + 1_500
    await setImmediate()
    while (field.mock.calls.at(-1)?.[0].value !== 'new question' && performance.now() < deadline) {
      await Bun.sleep(5)
    }
    const draft = field.mock.calls.at(-1)?.[0].value
    root.unmount()
    await root.waitUntilExit()
    finish(tools, props.appendSystemPrompt, draft)
  })
})
