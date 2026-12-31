import '../../../preload.ts'
import { expect, test, spyOn, beforeAll, afterAll } from 'bun:test'
import { PRODUCT_CLI_COMMAND, PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { getSteps, isProjectOnboardingComplete } from '../../projectOnboardingState.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { renderToolResultMessage } from '../../tools/BriefTool/UI.js'
import { HelpV2 } from '../HelpV2/HelpV2.js'
import { SlashLoginFlow } from '../SlashLoginFlow.js'
import { GuestPassesUpsell } from './GuestPassesUpsell.js'
import { ManagedSettingsSecurityDialog } from '../ManagedSettingsSecurityDialog/ManagedSettingsSecurityDialog.js'
import { TranscriptSharePrompt } from '../FeedbackSurvey/TranscriptSharePrompt.js'
import { AddWorkspaceDirectory } from '../permissions/rules/AddWorkspaceDirectory.js'
import { PermissionRuleList } from '../permissions/rules/PermissionRuleList.js'
import { OutputStylePicker } from '../OutputStylePicker.js'
import React from 'react'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { LogoV2 } from './LogoV2.js'
import { CondensedLogo } from './CondensedLogo.js'
import { FeedColumn } from './FeedColumn.js'
import { createWhatsNewFeed, createGuestPassesFeed, createProjectOnboardingFeed } from './feedConfigs.js'
import { BypassPermissionsModeDialog } from '../BypassPermissionsModeDialog.js'
import { ClaudeInChromeOnboarding } from '../ClaudeInChromeOnboarding.js'
import { TeleportRepoMismatchDialog } from '../TeleportRepoMismatchDialog.js'
import { DesktopUpsellStartup } from '../DesktopUpsell/DesktopUpsellStartup.js'
import { RemoveWorkspaceDirectory } from '../permissions/rules/RemoveWorkspaceDirectory.js'
import { ModelPicker } from '../ModelPicker.js'
import { TrustDialog } from '../TrustDialog/TrustDialog.js'
import { ConsoleOAuthFlow } from '../ConsoleOAuthFlow.js'
import { ComputerUseApproval } from '../permissions/ComputerUseApproval/ComputerUseApproval.js'
import { IdeOnboardingDialog } from '../IdeOnboardingDialog.js'
import { Stats } from '../Stats.js'
import * as config from '../../utils/config.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import * as notifications from '../../hooks/useNotifyAfterTimeout.js'
import { ElicitationDialog } from '../mcp/ElicitationDialog.js'
import { EnterPlanModeTool } from '../../tools/EnterPlanModeTool/EnterPlanModeTool.js'
import { ExitPlanModeV2Tool } from '../../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import * as enterPanel from '../permissions/EnterPlanModePermissionRequest/EnterPlanModePermissionRequest.js'
import * as exitPanel from '../permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.js'
import * as fallbackPanel from '../permissions/FallbackPermissionRequest.js'
import { Text } from '../../ink.js'
import { PermissionRequest } from '../permissions/PermissionRequest.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const previousHome = process.env.HOME
const previousConfig = process.env.CLAUDE_CONFIG_DIR
let temporaryHome: string

beforeAll(() => {
  temporaryHome = mkdtempSync(join(tmpdir(), 'terminal-identity-'))
  process.env.HOME = temporaryHome
  process.env.CLAUDE_CONFIG_DIR = temporaryHome
})

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  rmSync(temporaryHome, { recursive: true, force: true })
})

const done = () => {}
function renderPanel(node: React.ReactElement, columns = 125) {
  const state = getDefaultAppState()
  const store = createStore<AppState>({
    ...state,
    settings: { ...state.settings, syntaxHighlightingDisabled: true },
  })
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns, rows: 48 }}>
      <TerminalWriteProvider value={done}>
        <AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>
      </TerminalWriteProvider>
    </TerminalSizeContext.Provider>,
    columns,
  )
  expect(screen.height).toBeGreaterThan(0)
  return screen
}

function check(node: React.ReactElement, text: string, columns = 125) {
  const screen = renderPanel(node, columns)
  expect(scanPositions(screen, text).length).toBeGreaterThan(0)
}

test('welcome feed links to the current product changelog', () => {
  expect(createWhatsNewFeed([]).emptyMessage).toContain(PRODUCT_NAME)
  expect(JSON.stringify(createGuestPassesFeed())).toContain(PRODUCT_NAME)
})

test('empty workspace tips name the app that can create or clone a project', () => {
  const project = mkdtempSync(join(temporaryHome, 'empty-'))
  const feed = runWithCwdOverride(project, () => createProjectOnboardingFeed(getSteps()))
  expect(feed.lines).toHaveLength(1)
  check(<FeedColumn feeds={[feed]} maxWidth={68} />, `Ask ${PRODUCT_NAME} to create an app or clone a repository`)
})

test('project tips keep /init and recognize CLAUDE.md as the instruction file', () => {
  const project = mkdtempSync(join(temporaryHome, 'project-'))
  writeFileSync(join(project, 'README.md'), 'Fixture')
  runWithCwdOverride(project, () => {
    const feed = createProjectOnboardingFeed(getSteps())
    expect(feed.lines).toHaveLength(1)
    check(<FeedColumn feeds={[feed]} maxWidth={68} />, `Run /init to create CLAUDE.md with ${PRODUCT_NAME} instructions`)
    expect(isProjectOnboardingComplete()).toBe(false)
    writeFileSync(join(project, 'CLAUDE.md'), 'Instructions')
    expect(isProjectOnboardingComplete()).toBe(true)
  })
})

test('home directory tips show the app and the command to run in a project', () => {
  const feed = runWithCwdOverride(homedir(), () => createProjectOnboardingFeed([]))
  const screen = renderPanel(<FeedColumn feeds={[feed]} maxWidth={68} />)
  expect(scanPositions(screen, `${PRODUCT_NAME} in your home directory`)).toHaveLength(1)
  expect(scanPositions(screen, `Run ${PRODUCT_CLI_COMMAND} in a project directory`)).toHaveLength(1)
})

test('brief chat labels the reply once and preserves message text', () => {
  const reply = renderToolResultMessage({ message: 'Claude Opus' }, [], { isBriefOnly: true })
  const screen = renderPanel(<>{reply}</>, 40)
  expect(scanPositions(screen, PRODUCT_NAME)).toHaveLength(1)
  expect(scanPositions(screen, 'Claude Opus')).toHaveLength(1)
})

test('help identifies the app once', () => {
  const previous = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'fixture-key'
  try {
    const screen = renderPanel(<HelpV2 commands={[]} onClose={done} />)
    expect(scanPositions(screen, PRODUCT_NAME)).toHaveLength(1)
    expect(scanPositions(screen, 'Explore your codebase')).toHaveLength(1)
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previous
  }
})

test('login distinguishes the app from subscriptions', () => {
  const screen = renderPanel(<SlashLoginFlow onDone={done} />)
  for (const label of [PRODUCT_NAME, 'Claude subscription', 'ChatGPT subscription']) {
    expect(scanPositions(screen, label)).toHaveLength(1)
  }
})

test.each([19, 24, 32])('condensed logo keeps the name and version at %i columns', columns => {
  const screen = renderPanel(<CondensedLogo />, columns)
  expect(scanPositions(screen, PRODUCT_NAME)).toHaveLength(1)
  expect(scanPositions(screen, `v${MACRO.VERSION}`)).toHaveLength(1)
})
test('narrow compact logo', () => check(<LogoV2 />, PRODUCT_NAME, 24))
test('standard logo', () => check(<LogoV2 />, PRODUCT_NAME))
test('compact logo', () => check(<LogoV2 />, PRODUCT_NAME, 55))
test('condensed logo', () => check(<CondensedLogo />, PRODUCT_NAME))
test('bypass confirmation', () => check(<BypassPermissionsModeDialog onAccept={done} />, PRODUCT_NAME))
test('browser onboarding', () => check(<ClaudeInChromeOnboarding onDone={done} />, PRODUCT_NAME))
test('desktop offer', () => check(<DesktopUpsellStartup onDone={done} />, PRODUCT_NAME))
test('repository selection', () => check(<TeleportRepoMismatchDialog targetRepo="a/b" initialPaths={['/project']} onSelectPath={done} onCancel={done} />, PRODUCT_NAME))
test('remove workspace', () => check(<RemoveWorkspaceDirectory directoryPath="/project" permissionContext={getDefaultAppState().toolPermissionContext} onCancel={done} onRemove={done} setPermissionContext={done} />, PRODUCT_NAME))

test('pass shortcut', () => check(<GuestPassesUpsell />, '/passes'))
test('transcript consent', () => check(<TranscriptSharePrompt onSelect={done} inputValue="" setInputValue={done} />, PRODUCT_NAME))
test('policy prompt', () => check(<ManagedSettingsSecurityDialog settings={{}} onAccept={done} onReject={done} />, PRODUCT_NAME))
test('output style', () => check(<OutputStylePicker initialStyle="default" onComplete={done} onCancel={done} isStandaloneCommand />, PRODUCT_NAME))
test('workspace admission', () => check(<AddWorkspaceDirectory onAddDirectory={done} onCancel={done} permissionContext={getDefaultAppState().toolPermissionContext} />, PRODUCT_NAME))
test('permission explanations', () => check(<PermissionRuleList onExit={done} initialTab="allow" />, PRODUCT_NAME))

test('model selection', () => check(<ModelPicker initial={null} onSelect={done} />, PRODUCT_NAME))
test('workspace trust', () => check(<TrustDialog onDone={done} />, PRODUCT_NAME))
test('console sign-in', () => check(<ConsoleOAuthFlow onDone={done} />, PRODUCT_NAME))
test('screen recording restart', () => check(<ComputerUseApproval request={{ tccState: { accessibility: true, screenRecording: false } }} onDone={done} />, PRODUCT_NAME))
test('stats loading', () => check(<Stats onClose={done} />, PRODUCT_NAME))
test('IDE onboarding', () => {
  const save = spyOn(config, 'saveGlobalConfig').mockImplementation(() => {})
  try {
    check(<IdeOnboardingDialog onDone={done} installationStatus={{ ideType: 'vscode' }} />, PRODUCT_NAME)
  } finally {
    save.mockRestore()
  }
})

test.each(['url', 'form'] as const)('identifies the app requesting %s input', mode => {
  const notify = spyOn(notifications, 'useNotifyAfterTimeout').mockImplementation(done)
  try {
    const event = {
      serverName: 'fixture',
      requestId: 1,
      respond: done,
      signal: new AbortController().signal,
      params: mode === 'url'
        ? { mode, message: 'Continue', url: 'https://example.invalid', elicitationId: 'demo' }
        : { mode, message: 'Continue', requestedSchema: { type: 'object' as const, properties: {} } },
    }
    renderPanel(<ElicitationDialog event={event} onResponse={done} />)
    expect(notify).toHaveBeenCalledWith('EchoFlow AgentMates needs your input', mode === 'url' ? 'elicitation_url_dialog' : 'elicitation_dialog')
  } finally {
    notify.mockRestore()
  }
})

test.each([
  ['plan entry', EnterPlanModeTool, 'EchoFlow AgentMates wants to enter plan mode'],
  ['plan approval', ExitPlanModeV2Tool, 'EchoFlow AgentMates needs your approval for the plan'],
  ['named tools', { userFacingName: () => 'Read' }, 'EchoFlow AgentMates needs your permission to use Read'],
  ['unnamed tools', { userFacingName: () => '' }, 'EchoFlow AgentMates needs your attention'],
] as const)('identifies the requester for %s', (_, tool, message) => {
  const panel = () => <Text>Permission panel</Text>
  const enter = spyOn(enterPanel, 'EnterPlanModePermissionRequest').mockImplementation(panel)
  const exit = spyOn(exitPanel, 'ExitPlanModePermissionRequest').mockImplementation(panel)
  const fallback = spyOn(fallbackPanel, 'FallbackPermissionRequest').mockImplementation(panel)
  const notify = spyOn(notifications, 'useNotifyAfterTimeout').mockImplementation(done)
  try {
    const confirm = { tool, input: {}, onReject: done }
    check(<PermissionRequest toolUseConfirm={confirm} onDone={done} onReject={done} verbose={false} />, 'Permission panel')
    expect(notify).toHaveBeenCalledWith(message, 'permission_prompt')
  } finally {
    enter.mockRestore()
    exit.mockRestore()
    fallback.mockRestore()
    notify.mockRestore()
  }
})
