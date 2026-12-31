import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import { canTriggerUltraplan } from '../commands.js'
import { MCPSettings } from '../components/mcp/index.js'
import { MCPReconnect } from '../components/mcp/MCPReconnect.js'
import type { Root } from '../ink.js'
import * as onboarding from '../projectOnboardingState.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { GENERAL_PURPOSE_AGENT } from '../tools/AgentTool/built-in/generalPurposeAgent.js'
import * as agents from '../tools/AgentTool/runAgent.js'
import { isCommandEnabled, type Command } from '../types/command.js'
import * as auth from '../utils/auth.js'
import { getAutoRunCommand, shouldAutoRunIssue } from '../utils/autoRunIssue.js'
import * as completion from '../utils/completionCache.js'
import * as config from '../utils/config.js'
import { env } from '../utils/env.js'
import * as logging from '../utils/log.js'
import { createAssistantMessage } from '../utils/messages.js'
import * as installed from '../utils/plugins/installedPluginsManager.js'
import * as markets from '../utils/plugins/marketplaceManager.js'
import { OFFICIAL_MARKETPLACE_SOURCE } from '../utils/plugins/officialMarketplace.js'
import { processSlashCommand } from '../utils/processUserInput/processSlashCommand.js'
import type { ProcessUserInputContext } from '../utils/processUserInput/processUserInput.js'
import * as keychain from '../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../utils/settings/mdm/rawRead.js'
import * as settings from '../utils/settings/settings.js'
import { buildSandboxProperties } from '../utils/status.js'
import * as usage from '../utils/suggestions/skillUsageTracking.js'
import mcp from './mcp/index.js'
import { setupTerminal } from './terminalSetup/terminalSetup.js'
import { call as thinkBack } from './thinkback/thinkback.js'
import ultraplan, { buildUltraplanPrompt } from './ultraplan.js'

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
})
afterEach(() => mock.restore())

test('/mcp opens server settings by default and preserves named reconnects', async () => {
  const { call } = await mcp.load()
  const onComplete = mock()
  expect(await call(onComplete, {})).toMatchObject({ type: MCPSettings, props: { onComplete } })
  expect(await call(onComplete, {}, 'reconnect build tools')).toMatchObject({
    type: MCPReconnect, props: { serverName: 'build tools', onComplete },
  })
  expect(onComplete).not.toHaveBeenCalled()
})

test('remote VS Code setup gives local keybinding instructions without installing shell completions', async () => {
  const shell = spyOn(completion, 'setupShellCompletion').mockRejectedValue(new Error('Unexpected shell setup'))
  const mark = spyOn(onboarding, 'maybeMarkProjectOnboardingComplete').mockImplementation(() => {})
  spyOn(config, 'saveGlobalConfig').mockImplementation(() => {})
  const terminal = env.terminal
  const askpass = process.env.VSCODE_GIT_ASKPASS_MAIN
  try {
    env.terminal = 'vscode'
    process.env.VSCODE_GIT_ASKPASS_MAIN = '/fixture/.vscode-server/askpass.js'
    const message = await setupTerminal('dark')
    expect(message).toContain('Cannot install keybindings from a remote VSCode session')
    expect(message).toContain('workbench.action.terminal.sendSequence')
    expect(mark).toHaveBeenCalledTimes(1)
    expect(shell).not.toHaveBeenCalled()
  } finally {
    env.terminal = terminal
    if (askpass === undefined) delete process.env.VSCODE_GIT_ASKPASS_MAIN
    else process.env.VSCODE_GIT_ASKPASS_MAIN = askpass
  }
})

test('/think-back requests the official plugin and reports marketplace failures', async () => {
  spyOn(markets, 'loadKnownMarketplacesConfig').mockResolvedValue({})
  const lookup = spyOn(installed, 'isPluginInstalled').mockReturnValue(false)
  const add = spyOn(markets, 'addMarketplaceSource').mockRejectedValue(new Error('offline'))
  spyOn(logging, 'logError').mockImplementation(() => {})
  const { promise, resolve } = Promise.withResolvers<string | undefined>()
  const panel = await thinkBack(message => resolve(message))
  await using view = renderTestTerminal(
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>{panel}</AppStoreContext.Provider>,
  )
  expect(await promise).toContain('Error with thinkback: offline')
  expect(lookup).toHaveBeenCalledWith('thinkback@claude-plugins-official')
  expect(add.mock.calls[0]?.[0]).toEqual(OFFICIAL_MARKETPLACE_SOURCE)
})

test('ultraplan stays disabled and keeps draft and request outside the bundled instructions', async () => {
  expect(isCommandEnabled(ultraplan)).toBe(false)
  expect(canTriggerUltraplan([ultraplan], 'prompt', {})).toBe(false)
  const prompt = await Bun.file(new URL('../utils/ultraplan/prompt.txt', import.meta.url)).text()
  expect(buildUltraplanPrompt('request', 'draft')).toBe(
    ['Here is a draft plan to refine:', '', 'draft', '', prompt.trimEnd(), '', 'request'].join('\n'),
  )
})

test('an old /ultraplan command can report the active session without scheduling a launch', async () => {
  spyOn(auth, 'hasAnthropicApiKeyAuth').mockReturnValue(false)
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const url = 'https://example.invalid/session_plan'
  const tools = createToolUseContext({ ...getDefaultAppState(), ultraplanSessionUrl: url }, {
    commands: [ultraplan], isNonInteractiveSession: false,
  })
  const context: ProcessUserInputContext = {
    ...tools,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(), onChangeAPIKey: mock(),
  }
  const before = context.getAppState()
  for (const input of ['/ultraplan', '/ultraplan another']) {
    const result = await processSlashCommand(input, [], [], [], context, mock())
    expect(result.shouldQuery).toBe(false)
    expect(result.messages.at(-1)).toMatchObject({
      type: 'system', subtype: 'local_command', content: expect.stringContaining(url),
    })
    expect(context.getAppState()).toBe(before)
  }
})

test('setup skips demo sessions but reaches onboarding for a new interactive user', async () => {
  spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
  spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
  const { showSetupScreens } = await import('../interactiveHelpers.js')
  const root: Root = {
    render: () => { throw new Error('Reached onboarding') },
    unmount: mock(),
    waitUntilExit: async () => {},
  }
  const demo = process.env.IS_DEMO
  try {
    process.env.IS_DEMO = '0'
    expect(await showSetupScreens(root, 'default', false)).toBe(false)
    delete process.env.IS_DEMO
    await expect(showSetupScreens(root, 'default', false)).rejects.toThrow('Reached onboarding')
  } finally {
    if (demo === undefined) delete process.env.IS_DEMO
    else process.env.IS_DEMO = demo
  }
})

test('status omits the internal sandbox row', () => {
  expect(buildSandboxProperties()).toEqual([])
})

test.each(['feedback_survey_bad', 'feedback_survey_good'] as const)('%s keeps issue reporting manual', reason => {
  expect(shouldAutoRunIssue(reason)).toBe(false)
  expect(getAutoRunCommand(reason)).toBe('/issue')
})

test('slash commands keep fork output clean and log only the public command fields', async () => {
  spyOn(auth, 'hasAnthropicApiKeyAuth').mockReturnValue(false)
  const log = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(usage, 'recordSkillUsage').mockImplementation(() => {})
  const run = spyOn(agents, 'runAgent').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'reviewed' })
  })
  const skill: Command = {
    type: 'prompt', name: 'fixture-review', description: 'Review', context: 'fork',
    source: 'projectSettings', progressMessage: 'Reviewing', contentLength: 5,
    getPromptForCommand: async args => [{ type: 'text', text: args }],
  }
  const activeAgents = [GENERAL_PURPOSE_AGENT]
  const tools = createToolUseContext(getDefaultAppState(), {
    commands: [skill, mcp], agentDefinitions: { activeAgents, allAgents: activeAgents },
  })
  const context: ProcessUserInputContext = {
    ...tools,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: update => { context.messages = update(context.messages) },
    onChangeAPIKey: mock(),
  }
  const result = await processSlashCommand('/fixture-review check', [], [], [], context, mock())
  expect(run).toHaveBeenCalledTimes(1)
  expect(result.resultText).toBe('reviewed')
  expect(result.messages.at(-1)).toMatchObject({
    type: 'user', message: { content: '<local-command-stdout>\nreviewed\n</local-command-stdout>' },
  })
  expect(log).toHaveBeenCalledWith('tengu_input_command', { input: 'custom', invocation_trigger: 'user-slash' })
  const skipped = await processSlashCommand('/mcp', [], [], [], context, mock())
  expect(skipped.messages).toEqual([])
  expect(log).toHaveBeenCalledWith('tengu_input_command', { input: 'mcp', invocation_trigger: 'user-slash' })
})
