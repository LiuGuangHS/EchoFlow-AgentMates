// Supplies the same MACRO.VERSION as the CLI when this file runs on its own.
import '../../preload.ts'
import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import figures from 'figures'
import React from 'react'
import { LegacyRoot } from 'react-reconciler/constants.js'
import * as bootstrap from '../bootstrap/state.js'
import * as setup from '../commands/terminalSetup/terminalSetup.js'
import * as review from '../commands/review/ultrareviewEnabled.js'
import * as notifications from '../context/notifications.js'
import { TEARDROP_ASTERISK } from '../constants/figures.js'
import { Text, useInput } from '../ink.js'
import StdinContext from '../ink/components/StdinContext.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { createNode } from '../ink/dom.js'
import { EventEmitter } from '../ink/events/emitter.js'
import { InputEvent } from '../ink/events/input-event.js'
import { FocusManager } from '../ink/focus.js'
import Output from '../ink/output.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import reconciler from '../ink/reconciler.js'
import renderNodeToOutput from '../ink/render-node-to-output.js'
import { cellAtIndex, CharPool, createScreen, HyperlinkPool, StylePool } from '../ink/screen.js'
import * as clipboard from '../ink/termio/osc.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as onboarding from '../projectOnboardingState.js'
import * as referral from '../services/api/referral.js'
import * as mcpAuth from '../services/mcp/auth.js'
import * as channels from '../services/mcp/channelAllowlist.js'
import * as mcpClient from '../services/mcp/client.js'
import * as mcpConfig from '../services/mcp/config.js'
import * as connections from '../services/mcp/MCPConnectionManager.js'
import type { MCPServerConnection, ScopedMcpServerConfig } from '../services/mcp/types.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { createTaskStateBase } from '../Task.js'
import type { RemoteAgentTaskState } from '../tasks/RemoteAgentTask/RemoteAgentTask.js'
import type { ToolUseContext } from '../Tool.js'
import { ExitPlanModeV2Tool } from '../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { createAbortController } from '../utils/abortController.js'
import * as auth from '../utils/auth.js'
import * as preconditions from '../utils/background/remote/preconditions.js'
import * as browser from '../utils/browser.js'
import * as config from '../utils/config.js'
import * as repository from '../utils/detectRepository.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import * as worktrees from '../utils/getWorktreePaths.js'
import * as git from '../utils/git.js'
import { createAssistantMessage, createSystemAPIErrorMessage, createUserMessage } from '../utils/messages.js'
import * as plans from '../utils/plans.js'
import * as releases from '../utils/releaseNotes.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import * as settings from '../utils/settings/settings.js'
import * as teleport from '../utils/teleport/api.js'
import * as updater from './AutoUpdaterWrapper.js'
import { FeedbackSurveyView } from './FeedbackSurvey/FeedbackSurveyView.js'
import { HooksConfigMenu } from './hooks/HooksConfigMenu.js'
import { SelectHookMode } from './hooks/SelectHookMode.js'
import { SelectMatcherMode } from './hooks/SelectMatcherMode.js'
import { ViewHookMode } from './hooks/ViewHookMode.js'
import { ChannelsNotice } from './LogoV2/ChannelsNotice.js'
import { LogoV2 } from './LogoV2/LogoV2.js'
import { LogSelector } from './LogSelector.js'
import { copyTextOf, isNavigableMessage, MESSAGE_ACTIONS } from './messageActions.js'
import { MCPAgentServerMenu } from './mcp/MCPAgentServerMenu.js'
import { MCPRemoteServerMenu } from './mcp/MCPRemoteServerMenu.js'
import { MCPStdioServerMenu } from './mcp/MCPStdioServerMenu.js'
import type {
  AgentMcpServerInfo,
  ClaudeAIServerInfo,
  HTTPServerInfo,
  StdioServerInfo,
} from './mcp/types.js'
import { Onboarding } from './Onboarding.js'
import { Passes } from './Passes/Passes.js'
import { ExitPlanModePermissionRequest } from './permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.js'
import PromptInput from './PromptInput/PromptInput.js'
import { ResumeTask } from './ResumeTask.js'
import { SandboxOverridesTab } from './sandbox/SandboxOverridesTab.js'
import { ScheduledTaskWizard } from './scheduled-tasks/ScheduledTaskWizard.js'
import { RemoteSessionDetailDialog } from './tasks/RemoteSessionDetailDialog.js'

const previousHome = process.env.HOME
const previousConfig = process.env.CLAUDE_CONFIG_DIR
let home: string
const noop = () => {}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'terminal-controls-'))
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, 'profile')
})

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  rmSync(home, { recursive: true, force: true })
})

// Keep the real Ink tree mounted between keypresses and asynchronous replies.
// renderToScreen unmounts after the first frame.
function terminal(node: React.ReactElement, state = getDefaultAppState(), columns = 136) {
  const root = createNode('ink-root')
  root.focusManager = new FocusManager(() => false)
  const input = new EventEmitter()
  const store = createStore<AppState>({
    ...state,
    settings: { ...state.settings, syntaxHighlightingDisabled: true },
  })
  const stdin = {
    stdin: process.stdin, internal_eventEmitter: input, internal_querier: null,
    internal_exitOnCtrlC: false, setRawMode: noop, isRawModeSupported: false,
  }
  let error: unknown
  const fail = (cause: unknown) => { error = cause }
  const container = reconciler.createContainer(
    root, LegacyRoot, null, false, null, 'terminal-test', fail, fail, fail, noop, null,
  )
  function update(element: React.ReactElement | null) {
    reconciler.updateContainerSync(element, container, null, noop)
    reconciler.flushSyncWork()
  }
  const content = (
    <TerminalWriteProvider value={noop}>
      <AppStoreContext.Provider value={store}>
        <StdinContext.Provider value={stdin}>
          <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
            pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
            activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
            handlerRegistryRef={{ current: new Map() }}>
            {node}
          </KeybindingProvider>
        </StdinContext.Provider>
      </AppStoreContext.Provider>
    </TerminalWriteProvider>
  )
  function resize(width: number) {
    columns = width
    update(<TerminalSizeContext.Provider value={{ columns, rows: 48 }}>{content}</TerminalSizeContext.Provider>)
  }
  resize(columns)

  function text() {
    reconciler.flushSyncWork()
    if (error) throw error
    root.yogaNode!.setWidth(columns)
    root.yogaNode!.calculateLayout(columns)
    const height = Math.max(1, Math.ceil(root.yogaNode!.getComputedHeight()))
    const stylePool = new StylePool()
    const screen = createScreen(columns, height, stylePool, new CharPool(), new HyperlinkPool())
    const output = new Output({ width: columns, height, stylePool, screen })
    renderNodeToOutput(root, output, { prevScreen: undefined })
    const painted = output.get()
    const lines: string[] = []
    for (let row = 0; row < height; row++) {
      let line = ''
      for (let col = 0; col < columns; col++) {
        line += cellAtIndex(painted, row * columns + col).char
      }
      lines.push(line.trimEnd())
    }
    return lines.join('\n')
  }

  async function press(sequence: string) {
    const [keys, pending] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    const [rest] = parseMultipleKeypresses(pending, null)
    for (const key of [...keys, ...rest]) {
      if (key.kind !== 'key') throw Error('Expected terminal key')
      reconciler.discreteUpdates(
        event => input.emit('input', event),
        new InputEvent(key), undefined, undefined, undefined,
      )
      reconciler.flushSyncWork()
    }
    await Bun.sleep(0)
    if (error) throw error
  }

  async function waitFor(label: string) {
    const deadline = Date.now() + 1200
    while (Date.now() < deadline) {
      if (text().includes(label)) return
      await Bun.sleep(10)
    }
    expect(text()).toContain(label)
  }

  return { text, press, resize, waitFor, [Symbol.dispose]: () => update(null) }
}

test('copying a navigable API error falls back to the error only when text is missing', () => {
  const error = new APIError(503, undefined, 'fixture unavailable', undefined)
  const message = createSystemAPIErrorMessage(error, 20, 1, 3)
  const copyAction = MESSAGE_ACTIONS.find(action => action.key === 'c')!
  const copy = mock<(text: string) => void>()
  for (const [entry, expected] of [
    [message, String(error)],
    [{ ...message, content: undefined }, String(error)],
    [{ ...message, content: '' }, ''],
    [{ ...message, content: 'retrying' }, 'retrying'],
  ] as const) {
    expect(isNavigableMessage(entry)).toBe(true)
    expect(copyTextOf(entry)).toBe(expected)
    copyAction.run(entry, { copy, edit: async () => {} })
  }
  expect(copy.mock.calls).toEqual([[String(error)], [String(error)], [''], ['retrying']])
})

test('the optional session survey identifies the product and all four responses', () => {
  using view = terminal(<FeedbackSurveyView onSelect={noop} inputValue="" setInputValue={noop} />)
  const frame = view.text()
  expect(frame).toContain('How is EchoFlow AgentMates doing this session? (optional)')
  expect(frame).toMatch(/1: Bad +2: Fine +3: Good +0: Dismiss/)
})

test('empty matcher and hook lists tell the user where to add hooks', () => {
  const shared = { selectedEvent: 'PreToolUse', onSelect: noop, onCancel: noop }
  using matchers = terminal(<SelectMatcherMode {...shared} matchersForSelectedEvent={[]}
    hooksByEventAndMatcher={{}} eventDescription="Before running a tool" />)
  using hooks = terminal(<SelectHookMode {...shared} selectedMatcher="Read"
    hooksForSelectedMatcher={[]} hookEventMetadata={{ description: 'Before running a tool', matcherMetadata: {} }} />)
  for (const panel of [hooks, matchers]) {
    const frame = panel.text()
    expect(frame).toContain('No hooks configured for this event.')
    expect(frame).toContain('To add hooks, edit settings.json directly or ask EchoFlow AgentMates.')
  }
  expect(hooks.text()).toContain('PreToolUse - Matcher: Read')
})

test('hook details pair the selected command with editing guidance', () => {
  const hook = {
    event: 'PreToolUse', matcher: 'Read', source: 'userSettings',
    config: { type: 'command', command: 'echo selected' },
  }
  using view = terminal(<ViewHookMode selectedHook={hook} eventSupportsMatcher onCancel={noop} />)
  const frame = view.text()
  expect(frame).toContain('Matcher: Read')
  expect(frame).toContain('echo selected')
  expect(frame).toContain('To modify or remove this hook, edit settings.json directly or ask EchoFlow AgentMates to help.')
})

test.each(['policy', 'local'])('%s hook settings only offer a local fix when permitted', sourceType => {
  const managed = sourceType === 'policy'
  using local = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({ disableAllHooks: true })
  using policy = spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
    source === 'policySettings' && managed ? { disableAllHooks: true } : null)
  using view = terminal(<HooksConfigMenu toolNames={['Read']} onExit={noop} />)
  const frame = view.text()
  expect(frame).toContain('No hook commands will execute')
  const guidance = 'To re-enable hooks, remove "disableAllHooks" from settings.json or ask EchoFlow AgentMates.'
  if (managed) expect(frame).not.toContain('To re-enable hooks')
  else expect(frame).toContain(guidance)
})

test('sandbox overrides describe the fallback and respect an administrator lock', () => {
  using enabled = spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true)
  using allowed = spyOn(SandboxManager, 'areUnsandboxedCommandsAllowed').mockReturnValue(false)
  using locked = spyOn(SandboxManager, 'areSandboxSettingsLockedByPolicy').mockReturnValue(false)
  using view = terminal(<SandboxOverridesTab onComplete={noop} />)
  const frame = view.text().replace(/\s+/g, ' ')
  expect(frame).toContain('Strict sandbox mode (current)')
  expect(frame).toContain('EchoFlow AgentMates can retry with dangerouslyDisableSandbox to run outside the sandbox')
  locked.mockReturnValue(true)
  using managed = terminal(<SandboxOverridesTab onComplete={noop} />)
  expect(managed.text()).toContain('cannot be changed locally')
  expect(managed.text()).not.toContain('dangerouslyDisableSandbox')
})

function terminalToolContext(state = getDefaultAppState()): ToolUseContext {
  const store = createStore(state)
  return {
    options: {
      commands: [], tools: [], mainLoopModel: 'fixture-model', debug: false, verbose: false,
      thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
      isNonInteractiveSession: false, agentDefinitions: store.getState().agentDefinitions,
    },
    abortController: createAbortController(),
    readFileState: createFileStateCacheWithSizeLimit(1),
    getAppState: store.getState,
    setAppState: store.setState,
    messages: [],
    setInProgressToolUseIDs: noop,
    setResponseLength: noop,
    updateFileHistoryState: noop,
    updateAttributionState: noop,
  }
}

test('plan approval can display current context usage before clearing the conversation', () => {
  using plan = spyOn(plans, 'getPlan').mockReturnValue('Review the migration')
  using file = spyOn(plans, 'getPlanFilePath').mockReturnValue('fixture-plan.md')
  const state = getDefaultAppState()
  const initial = { ...state, settings: { ...state.settings, showClearContextOnPlanAccept: true } }
  const toolUseContext = terminalToolContext(initial)
  toolUseContext.messages = [createUserMessage({ content: 'Review the plan' })]
  const onAllow = mock()
  using view = terminal(
    <ExitPlanModePermissionRequest
      toolUseContext={toolUseContext}
      toolUseConfirm={{
        tool: ExitPlanModeV2Tool, input: {}, description: 'Review the migration', toolUseContext,
        assistantMessage: createAssistantMessage({ content: 'Ready for review' }),
        toolUseID: 'plan-review', permissionPromptStartTimeMs: 1,
        permissionResult: { behavior: 'ask', message: 'Approval required' },
        onAllow, onReject: noop, onUserInteraction: noop, onAbort: noop,
        recheckPermission: async () => {},
      }}
      onDone={noop} onReject={noop} verbose={false} workerBadge={undefined}
    />,
    initial,
  )
  expect(view.text()).toMatch(/Yes, clear context \(\d+% used\)/)
  expect(onAllow).not.toHaveBeenCalled()
})

test.each(['plan_ready', 'needs_input'])('remote plan %s shows completion only when ready', phase => {
  const title = 'Review the implementation plan'
  const session: RemoteAgentTaskState = {
    ...createTaskStateBase('rplan0001', 'remote_agent', title),
    type: 'remote_agent',
    remoteTaskType: 'ultraplan',
    sessionId: 'session_demo',
    status: 'running',
    command: title,
    title,
    isUltraplan: true,
    ultraplanPhase: phase,
    pollStartedAt: Date.now(),
    todoList: [],
    log: [],
  }
  const toolUseContext = terminalToolContext()
  using view = terminal(<RemoteSessionDetailDialog session={session} toolUseContext={toolUseContext} onDone={noop} />)
  const frame = view.text()
  if (phase === 'plan_ready') {
    expect(frame).toContain(figures.tick + ' 1 agent done · 0 tool calls')
  } else {
    expect(frame).toContain('1 agent waiting · 0 tool calls')
    expect(frame).not.toContain(figures.tick + ' 1 agent')
  }
})

function mcpMenuServer<Config extends ScopedMcpServerConfig>(
  name: string,
  type: MCPServerConnection['type'],
  config: Config,
) {
  let client: MCPServerConnection
  if (type === 'connected') {
    const sdkClient = new Client({ name, version: '1' })
    client = {
      name, type, config, client: sdkClient, capabilities: {},
      cleanup: () => sdkClient.close(),
    }
  } else {
    client = { name, type, config }
  }
  return { name, client, config, scope: config.scope }
}

test('stdio servers expose the command, connection state and available tools', async () => {
  using reconnect = spyOn(connections, 'useMcpReconnect').mockReturnValue(mock())
  const enable = mock(async (_name: string) => {})
  using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(enable)
  using local = spyOn(mcpConfig, 'getMcpConfigByName').mockReturnValue(null)
  const viewTools = mock()
  const server = {
    ...mcpMenuServer('example', 'connected', {
      scope: 'project', command: 'fixture-server', args: ['--stdio', 'project'],
    }),
    transport: 'stdio',
  } satisfies StdioServerInfo
  const props = { server, onViewTools: viewTools, onCancel: noop, onComplete: noop, serverToolsCount: 2 }
  using connected = terminal(<MCPStdioServerMenu {...props} />)
  expect(connected.text()).toContain('Status: ' + figures.tick + ' connected')
  expect(connected.text()).toContain('Args: --stdio project')
  expect(connected.text()).toContain('Tools: 2 tools')
  await connected.press('\r')
  expect(viewTools).toHaveBeenCalledTimes(1)
  const disabledServer = {
    ...mcpMenuServer(server.name, 'disabled', server.config),
    transport: 'stdio',
  } satisfies StdioServerInfo
  using disabled = terminal(<MCPStdioServerMenu {...props} server={disabledServer} />)
  expect(disabled.text()).toContain('Status: ' + figures.radioOff + ' disabled')
  expect(disabled.text()).toContain('Enable')
  expect(disabled.text()).not.toContain('View tools')
  await disabled.press('\r')
  expect(enable.mock.calls).toEqual([['example']])
})

test('agent-only MCP keeps Unicode details and hands input back once after resizing', async () => {
  const server = {
    name: '长中文工作区验证🧭末尾', transport: 'stdio', command: 'fixture-only',
    sourceAgents: ['中文协作员🚀尾'], needsAuth: false,
  } satisfies AgentMcpServerInfo
  const cancel = mock()
  const input = mock()
  function Prompt() {
    useInput(key => input(key))
    return <Text>next</Text>
  }
  function Menu() {
    const [open, setOpen] = React.useState(true)
    return open ? <MCPAgentServerMenu agentServer={server} onCancel={() => {
      cancel()
      setOpen(false)
    }} /> : <Prompt />
  }
  using view = terminal(<Menu />, undefined, 40)
  for (const width of [40, 20, 6, 18, 80]) {
    view.resize(width)
    const frame = view.text().replace(/\s/g, '')
    expect(frame).toContain(server.name + 'MCPServer')
    expect(frame).toContain('Type:stdio')
    expect(frame).toContain('Command:fixture-only')
    expect(frame).toContain('Usedby:中文协作员🚀尾')
    expect(frame).toContain('Status:' + figures.radioOff + 'notconnected(agent-only)')
    expect(frame).toContain('Thisserverconnectsonlywhenrunningtheagent.')
    expect(frame).toContain('Back')
    expect(frame).toContain('Esctogoback')
  }
  await view.press('\x1b')
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(view.text()).toContain('next')
  await view.press('x')
  expect(input.mock.calls).toEqual([['x']])
})

test('agent-only MCP keeps the URL and the focused Back option across narrow widths', async () => {
  const server = {
    name: 'fixture', transport: 'http', url: 'https://example.invalid/long-path/mcp',
    sourceAgents: ['reviewer'], needsAuth: true, isAuthenticated: true,
  } satisfies AgentMcpServerInfo
  using authFlow = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue(undefined)
  const cancel = mock()
  using view = terminal(<MCPAgentServerMenu agentServer={server} onCancel={cancel} />)
  await view.press('\x1b[B')
  for (let width = 6; width <= 40; width++) {
    view.resize(width)
    const frame = view.text().replace(/\s/g, '')
    expect(frame).toContain('URL:' + server.url)
    expect(frame).toContain('Auth:' + figures.tick + 'authenticated')
    expect(frame).toContain('Re-authenticate')
    expect(frame).toContain('Back')
  }
  await view.press('\r')
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(authFlow).not.toHaveBeenCalled()
})

test('agent-only MCP keeps the pending authentication URL and cancel hint readable on resize', async () => {
  const server = {
    name: '协作员🚀', transport: 'sse', url: 'https://example.invalid/mcp',
    sourceAgents: ['reviewer'], needsAuth: true,
  } satisfies AgentMcpServerInfo
  const pending = Promise.withResolvers<void>()
  const url = 'https://example.invalid/authorize'
  using authFlow = spyOn(mcpAuth, 'performMCPOAuthFlow').mockImplementation((_name, _config, showUrl) => {
    showUrl(url)
    return pending.promise
  })
  const cancel = mock()
  const done = mock()
  using view = terminal(<MCPAgentServerMenu agentServer={server} onCancel={cancel} onComplete={done} />)
  await view.press('\r')
  try {
    for (const width of [40, 20, 6, 40]) {
      view.resize(width)
      const frame = view.text().replace(/\s/g, '')
      expect(frame).toContain('Authenticatingwith' + server.name)
      expect(frame).toContain('Abrowserwindowwillopenforauthentication')
      expect(frame).toContain(url)
      expect(frame).toContain('Returnhereafterauthenticatinginyourbrowser.Esctogoback')
    }
    await view.press('\x1b')
    expect(authFlow).toHaveBeenCalledTimes(1)
    expect(authFlow.mock.calls[0]?.[3]?.aborted).toBe(true)
  } finally {
    pending.resolve()
  }
  await view.waitFor('Authenticate')
  expect(cancel).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
})

test('agent-only MCP authentication does not imply a live connection', () => {
  const server = {
    name: 'example', transport: 'http', url: 'https://example.invalid/mcp',
    sourceAgents: ['reviewer'], needsAuth: true, isAuthenticated: true,
  } satisfies AgentMcpServerInfo
  using view = terminal(<MCPAgentServerMenu agentServer={server} onCancel={noop} />)
  const frame = view.text()
  expect(frame).toContain('Auth: ' + figures.tick + ' authenticated')
  expect(frame).toContain('not connected (agent-only)')
  expect(frame).toContain('Re-authenticate')
  expect(frame).toContain('reviewer')
  using unsigned = terminal(<MCPAgentServerMenu agentServer={{ ...server, isAuthenticated: false }} onCancel={noop} />)
  expect(unsigned.text()).toContain('Auth: ' + figures.triangleUpOutline + ' may need authentication')
  expect(unsigned.text()).not.toContain('Re-authenticate')
})

function remoteServer(
  transport: 'http' | 'claudeai-proxy',
  type: 'connected' | 'needs-auth',
): HTTPServerInfo | ClaudeAIServerInfo {
  const url = 'https://example.invalid/mcp'
  if (transport === 'claudeai-proxy') {
    return {
      ...mcpMenuServer('docs', type, { type: transport, scope: 'claudeai', url, id: 'mcprs_docs' }),
      transport,
      isAuthenticated: false,
    }
  }
  return {
    ...mcpMenuServer('docs', type, { type: transport, scope: 'user', url }),
    transport,
    isAuthenticated: false,
  }
}

test.each<[MCPServerConnection['type'], string]>([
  ['pending', figures.radioOff + ' connecting…'],
  ['failed', figures.cross + ' failed'],
  ['needs-auth', figures.cross + ' failed'],
])('local %s reports transport status without a browser sign-in', (type, status) => {
  using reconnect = spyOn(connections, 'useMcpReconnect').mockReturnValue(mock())
  using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  using local = spyOn(mcpConfig, 'getMcpConfigByName').mockReturnValue(null)
  const server = {
    ...mcpMenuServer('local', type, { scope: 'local', command: 'fixture-server', args: [] }),
    transport: 'stdio',
  } satisfies StdioServerInfo
  using view = terminal(<MCPStdioServerMenu server={server} serverToolsCount={0}
    onViewTools={noop} onCancel={noop} onComplete={noop} />)
  const frame = view.text()
  expect(frame).toContain('Status: ' + status)
  expect(frame).toContain('Command: fixture-server')
  expect(frame).toContain('Reconnect')
  expect(frame).not.toContain('Authenticate')
})

test('a remote server with working tools shows effective authentication', async () => {
  using reconnect = spyOn(connections, 'useMcpReconnect').mockReturnValue(mock())
  using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  const tools = mock()
  using view = terminal(<MCPRemoteServerMenu server={remoteServer('http', 'connected')}
    onCancel={noop} onViewTools={tools} serverToolsCount={2} />)
  expect(view.text()).toContain('Auth: ' + figures.tick + ' authenticated')
  expect(view.text()).toContain('Status: ' + figures.tick + ' connected')
  expect(view.text()).toContain('Clear authentication')
  await view.press('\r')
  expect(tools).toHaveBeenCalledTimes(1)
})

test('remote MCP keeps the manual callback editable across narrow resizes and ignores a cancelled attempt', async () => {
  const server = remoteServer('http', 'needs-auth')
  const first = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  const oldSubmit = mock()
  const submit = mock()
  using oauth = spyOn(mcpAuth, 'performMCPOAuthFlow')
    .mockImplementationOnce((_name, _config, showUrl, _signal, options) => {
      showUrl('https://old.invalid/')
      options?.onWaitingForCallback?.(oldSubmit)
      return first.promise
    })
    .mockImplementation((_name, _config, showUrl, _signal, options) => {
      showUrl('https://new.invalid/')
      options?.onWaitingForCallback?.(submit)
      return retry.promise
    })
  const reconnect = mock(async (name: string) => ({
    client: mcpMenuServer(name, 'connected', server.client.config).client,
    tools: [],
    commands: [],
  }))
  using connection = spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  const complete = mock()
  const cancel = mock()
  using view = terminal(<MCPRemoteServerMenu server={server} serverToolsCount={0}
    onViewTools={noop} onCancel={cancel} onComplete={complete} />, undefined, 40)
  try {
    await view.press('\r')
    await view.waitFor('https://old.invalid/')
    await view.press('old')
    expect(view.text()).toContain('URL > old')
    for (const width of [20, 10, 9, 8, 7, 6]) {
      view.resize(width)
      const frame = view.text().replace(/\s/g, '')
      expect(frame).toContain('URL>old')
      expect(frame).toContain('PressEsctogoback.')
    }
    await view.press('\x1b')
    const [previous] = oauth.mock.calls
    expect(previous[3]?.aborted).toBe(true)
    expect(cancel).not.toHaveBeenCalled()

    view.resize(40)
    await view.waitFor('Authenticate')
    await view.press('\r')
    await view.waitFor('https://new.invalid/')
    view.resize(6)
    await view.press('\x1b[200~https://app.invalid/?code=12\x1b[201~')
    expect(view.text().replace(/\s/g, '')).toContain('URL>https://app.invalid/?code=12')
    await view.press('\x1b[D')
    expect(oauth).toHaveBeenCalledTimes(2)
    const [, current] = oauth.mock.calls
    previous[2]('https://late.invalid/')
    previous[4]?.onWaitingForCallback?.(oldSubmit)
    first.resolve()
    view.resize(8)
    await view.press('3')
    const editedUrl = 'https://app.invalid/?code=132'
    for (const width of [8, 9, 10, 20, 40]) {
      view.resize(width)
      expect(view.text().replace(/\s/g, '')).toContain('URL>' + editedUrl)
    }
    expect(current[3]?.aborted).toBe(false)
    expect(reconnect).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    expect(view.text()).toContain('https://new.invalid/')
    expect(view.text()).toContain('URL > ' + editedUrl)
    view.resize(6)
    await view.press('\r')
    expect(oldSubmit).not.toHaveBeenCalled()
    expect(submit.mock.calls).toEqual([[editedUrl]])
    retry.resolve()
    view.resize(40)
    await view.waitFor('Authenticate')
    expect(reconnect.mock.calls).toEqual([['docs']])
    expect(complete.mock.calls).toEqual([['Authentication successful. Connected to docs.']])
  } finally {
    first.resolve()
    retry.resolve()
  }
})

test('MCP clear authentication keeps the connection and resources after failure and allows retry', async () => {
  using reconnect = spyOn(connections, 'useMcpReconnect').mockReturnValue(mock())
  using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  using revoke = spyOn(mcpAuth, 'revokeServerTokens').mockResolvedValueOnce(false).mockResolvedValue(true)
  using clear = spyOn(mcpClient, 'clearServerCache').mockResolvedValue(undefined)
  const server = { ...remoteServer('http', 'connected'), isAuthenticated: true }
  const complete = mock()
  const state = getDefaultAppState()
  const resources = { docs: [{ server: 'docs', name: 'guide', uri: 'test://guide' }] }
  using view = terminal(
    <MCPRemoteServerMenu server={server} onComplete={complete}
      onViewTools={noop} onCancel={noop} serverToolsCount={0} />,
    { ...state, mcp: { ...state.mcp, clients: [server.client], resources } },
  )
  expect(view.text()).toContain('Clear authentication')
  await view.press('\x1b[B')
  await view.press('\r')
  expect(revoke).toHaveBeenCalledWith(server.name, server.config)
  expect(clear).not.toHaveBeenCalled()
  expect(complete).not.toHaveBeenCalled()
  await view.waitFor('Error: Could not clear authentication for docs.')
  expect(view.text()).toContain('Capabilities: resources')

  await view.press('\r')
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(clear).toHaveBeenCalledTimes(1)
  expect(clear).toHaveBeenCalledWith(server.name, server.client.config)
  expect(complete.mock.calls).toEqual([['Authentication cleared for docs.']])
  await view.waitFor('Capabilities: none')
  expect(view.text()).not.toContain('Could not clear authentication')
})

for (const transport of ['http', 'claudeai-proxy'] as const) {
  test.each<[MCPServerConnection['type'], string]>([
    ['needs-auth', 'Authentication successful, but server still requires authentication. You may need to manually restart EchoFlow AgentMates.'],
    ['failed', 'Authentication successful, but server reconnection failed. You may need to manually restart EchoFlow AgentMates for the changes to take effect.'],
    ['connected', 'Authentication successful. Connected to docs.'],
  ])(transport + ' reports the actual post-authentication state %s', async (type, expected) => {
    const server = remoteServer(transport, 'needs-auth')
    const reconnect = mock(async (name: string) => ({
      client: mcpMenuServer(name, type, server.client.config).client,
      tools: [],
      commands: [],
    }))
    using connection = spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
    using toggle = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
    using oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue(undefined)
    using account = spyOn(auth, 'getOauthAccountInfo').mockReturnValue(undefined)
    using open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
    const complete = mock()
    using view = terminal(<MCPRemoteServerMenu server={server}
      onComplete={complete} onViewTools={noop} onCancel={noop} serverToolsCount={0} />)
    const frame = view.text()
    expect(frame).toContain('Status: ' + figures.triangleUpOutline + ' needs authentication')
    expect(frame).toContain('Authenticate')
    expect(frame).not.toContain('Reconnect')
    await view.press('\r')
    if (transport === 'claudeai-proxy') {
      expect(frame).not.toContain('Auth:')
      expect(open).toHaveBeenCalledTimes(1)
      expect(oauth).not.toHaveBeenCalled()
      expect(reconnect).not.toHaveBeenCalled()
      await view.waitFor('Press Enter after authenticating in your browser.')
      await view.press('\r')
    } else {
      expect(frame).toContain('Auth: ' + figures.cross + ' not authenticated')
      expect(oauth).toHaveBeenCalledTimes(1)
      expect(open).not.toHaveBeenCalled()
    }
    expect(reconnect.mock.calls).toEqual([['docs']])
    expect(complete.mock.calls).toEqual([[expected]])
  })
}

test('passes stay cancellable while loading and when unavailable', async () => {
  const request = Promise.withResolvers<{ eligible: boolean }>()
  using eligibility = spyOn(referral, 'getCachedOrFetchPassesEligibility').mockReturnValue(request.promise)
  using redeemed = spyOn(referral, 'fetchReferralRedemptions').mockResolvedValue({ limit: 0, redemptions: [] })
  const done = mock()
  using view = terminal(<Passes onDone={done} />)
  expect(view.text()).toContain('Loading guest pass information…')
  expect(view.text()).toContain('Esc to cancel')
  request.resolve({ eligible: false })
  await view.waitFor('Guest passes are not currently available.')
  expect(view.text()).not.toContain('Enter to copy link')
  expect(view.text()).toContain('Esc to cancel')
  expect(redeemed).not.toHaveBeenCalled()
  await view.press('\x1b')
  expect(done.mock.calls).toEqual([['Guest passes dialog dismissed', { display: 'system' }]])
})

test('unavailable guest passes cannot copy a link received before the ticket count failed', async () => {
  using eligibility = spyOn(referral, 'getCachedOrFetchPassesEligibility').mockResolvedValue({
    eligible: true,
    referral_code_details: { referral_link: 'https://example.invalid/invitation', campaign: 'demo' },
  })
  const tickets = Promise.withResolvers<never>()
  using redeemed = spyOn(referral, 'fetchReferralRedemptions').mockReturnValue(tickets.promise)
  using copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
  const done = mock()
  using view = terminal(<Passes onDone={done} />)
  await Bun.sleep(0)
  expect(redeemed).toHaveBeenCalledTimes(1)
  expect(view.text()).toContain('Loading guest pass information…')
  await view.press('\r')
  expect(copy).not.toHaveBeenCalled()
  tickets.reject(new Error('offline'))
  await view.waitFor('Guest passes are not currently available.')
  await view.press('\r')
  expect(copy).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
  await view.press('\x1b')
  expect(done).toHaveBeenCalledTimes(1)
})

test('guest passes without a link only offer cancellation', async () => {
  using eligibility = spyOn(referral, 'getCachedOrFetchPassesEligibility').mockResolvedValue({ eligible: true })
  using redeemed = spyOn(referral, 'fetchReferralRedemptions').mockResolvedValue({ limit: 3, redemptions: [] })
  using copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
  const done = mock()
  using view = terminal(<Passes onDone={done} />)
  await view.waitFor('Guest passes · 3 left')
  expect(view.text()).not.toContain('Enter to copy link')
  await view.press('\r')
  expect(copy).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
})

test.each(['standard', 'reward'])('%s guest passes show remaining tickets and copy their link', async campaign => {
  const reward = campaign === 'reward'
  const url = 'https://example.invalid/invitation'
  using eligibility = spyOn(referral, 'getCachedOrFetchPassesEligibility').mockResolvedValue({
    eligible: true,
    referral_code_details: { referral_link: url, campaign: 'demo' },
    referrer_reward: reward ? { amount_minor_units: 1250, currency: 'USD' } : null,
  })
  using redeemed = spyOn(referral, 'fetchReferralRedemptions').mockResolvedValue({ limit: 3, redemptions: [{}] })
  using copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
  const done = mock()
  using view = terminal(<Passes onDone={done} />)
  await view.waitFor('Guest passes · 2 left')
  const frame = view.text()
  expect(redeemed.mock.calls).toEqual([['demo']])
  expect(frame.split('◇  ' + TEARDROP_ASTERISK + ' ┊ ( ').length - 1).toBe(2)
  expect(frame).toContain('◇  ' + TEARDROP_ASTERISK + ' ┊╱')
  expect(frame).toContain('Share a free week of EchoFlow AgentMates with friends.')
  if (reward) expect(frame).toContain("you'll get $12.50 of extra usage")
  else expect(frame).not.toContain('If they love it')
  expect(frame).toContain('Enter to copy link · Esc to cancel')
  await view.press('\r')
  expect(copy.mock.calls).toEqual([[url]])
  expect(done.mock.calls).toEqual([['Referral link copied to clipboard!']])
})

test.each([
  ['API 500', 'The server returned an error.'],
  ['malformed response', 'An unexpected error occurred.'],
  ['network unavailable', 'Check your internet connection'],
  ['permission denied', 'Teleport requires a Claude account'],
])('resuming sessions explains %s and retries only on Ctrl+R', async (message, guidance) => {
  using login = spyOn(preconditions, 'checkNeedsClaudeAiLogin').mockResolvedValue(false)
  using clean = spyOn(preconditions, 'checkIsGitClean').mockResolvedValue(true)
  using repo = spyOn(repository, 'detectCurrentRepository').mockResolvedValue('demo/project')
  const first = Promise.withResolvers<never>()
  const retry = Promise.withResolvers<never[]>()
  using load = spyOn(teleport, 'fetchCodeSessionsFromSessionsAPI')
    .mockReturnValueOnce(first.promise).mockReturnValue(retry.promise)
  const cancel = mock()
  using view = terminal(<ResumeTask onSelect={noop} onCancel={cancel} />)
  await view.waitFor('Loading EchoFlow AgentMates sessions…')
  expect(view.text()).toContain('Fetching session details…')
  first.reject(Error(message))
  await view.waitFor('Error loading EchoFlow AgentMates sessions')
  expect(view.text()).toContain(guidance)
  expect(view.text()).toContain('Press Ctrl+R to retry · Press Esc to cancel')
  await view.press('r')
  expect(load).toHaveBeenCalledTimes(1)
  await view.press('\x12')
  await view.waitFor('Retrying…')
  expect(load).toHaveBeenCalledTimes(2)
  retry.resolve([])
  await view.waitFor('No EchoFlow AgentMates sessions found for demo/project')
  expect(view.text()).not.toContain(guidance)
  await view.press('\x1b')
  expect(cancel).toHaveBeenCalledTimes(1)
})

test.each(['Enter', 'Esc'])('local onboarding shows security advice and honors %s at terminal setup', async key => {
  using offer = spyOn(setup, 'shouldOfferTerminalSetup').mockReturnValue(true)
  using install = spyOn(setup, 'setupTerminal').mockResolvedValue('')
  using save = spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
  const done = mock()
  using view = terminal(<Onboarding onDone={done} />)
  expect(view.text()).toContain('Dark mode')
  await view.press('\r')
  expect(view.text()).toContain('AI can make mistakes')
  expect(view.text()).toContain('You should always review the responses, especially when')
  expect(view.text()).toContain('running code.')
  await view.press('\r')
  expect(view.text()).toContain('Use the recommended terminal setup?')
  expect(view.text()).toContain('Enter to confirm · Esc to skip')
  expect(done).not.toHaveBeenCalled()
  await view.press(key === 'Esc' ? '\x1b' : '\r')
  expect(install).toHaveBeenCalledTimes(key === 'Esc' ? 0 : 1)
  expect(done).toHaveBeenCalledTimes(1)
})

test('channel notice names the source, the injection risk and the matching restart flag', () => {
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([
    { kind: 'server', name: 'inbox', dev: true },
  ])
  using dev = spyOn(bootstrap, 'getHasDevChannels').mockReturnValue(true)
  using enabled = spyOn(channels, 'isChannelsEnabled').mockReturnValue(true)
  using subscription = spyOn(auth, 'getSubscriptionType').mockReturnValue('pro')
  using tokens = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue({
    accessToken: 'fixture',
    refreshToken: null,
    expiresAt: null,
    scopes: [],
    subscriptionType: 'pro',
    rateLimitTier: null,
  })
  using servers = spyOn(mcpConfig, 'getMcpConfigsByScope').mockImplementation(scope => {
    const configs: Record<string, ScopedMcpServerConfig> = {}
    if (scope === 'project') configs.inbox = { type: 'stdio', command: 'fixture-channel', args: [], scope }
    return { servers: configs, errors: [] }
  })
  using view = terminal(<ChannelsNotice />)
  const frame = view.text().replace(/\s+/g, ' ')
  expect(frame).toContain('Listening for channel messages from: server:inbox')
  expect(frame).toContain('prompt injection risks. Restart EchoFlow AgentMates without --dangerously-load-development-channels to disable.')
  expect(frame).not.toContain('no MCP server configured')
  tokens.mockReturnValue(null)
  using signedOut = terminal(<ChannelsNotice />)
  expect(signedOut.text()).toContain('Channels require claude.ai authentication · run /login, then restart')
  expect(signedOut.text()).not.toContain('Listening for channel messages')
})

test.each(['condensed', 'full'])('tmux detach in the %s logo explains a conflicting prefix', layout => {
  using firstRun = spyOn(onboarding, 'shouldShowProjectOnboarding').mockReturnValue(false)
  using release = spyOn(releases, 'checkForReleaseNotesSync').mockReturnValue({ hasReleaseNotes: false, releaseNotes: [] })
  using save = spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
  const options = {
    CLAUDE_CODE_TMUX_SESSION: 'review',
    CLAUDE_CODE_TMUX_PREFIX: 'C-a',
    CLAUDE_CODE_TMUX_PREFIX_CONFLICTS: '1',
    CLAUDE_CODE_FORCE_FULL_LOGO: layout === 'full' ? '1' : '0',
  }
  const saved = Object.keys(options).map(name => [name, process.env[name]] as const)
  try {
    Object.assign(process.env, options)
    using conflict = terminal(<LogoV2 />)
    expect(conflict.text()).toContain('v' + MACRO.VERSION)
    expect(conflict.text()).toContain('tmux session: review')
    expect(conflict.text()).toContain('Detach: C-a C-a d (press prefix twice - EchoFlow AgentMates uses C-a)')
    delete process.env.CLAUDE_CODE_TMUX_PREFIX_CONFLICTS
    using plain = terminal(<LogoV2 />)
    expect(plain.text()).toContain('Detach: C-a d')
    expect(plain.text()).not.toContain('press prefix twice')
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('resume title search leaves loaded transcript bodies alone when deep search is disabled', async () => {
  using branch = spyOn(git, 'getBranch').mockResolvedValue('main')
  using trees = spyOn(worktrees, 'getWorktreePaths').mockResolvedValue([process.cwd()])
  const now = new Date()
  const sessionId = crypto.randomUUID()
  const readContent = mock(() => 'body only')
  const message = createUserMessage({ content: 'body only' })
  const log = {
    date: now.toISOString(), created: now, modified: now, value: 0, firstPrompt: 'notes',
    customTitle: 'notes', messageCount: 1, isSidechain: false, sessionId,
    messages: [{
      ...message, sessionId, cwd: process.cwd(), userType: 'external', version: '1.0.0',
      message: { ...message.message, get content() { return readContent() } },
    }],
  }
  using view = terminal(<LogSelector logs={[log]} onSelect={mock()} />)
  expect(view.text()).toContain('notes')
  await view.press('/')
  await view.waitFor('Enter to select')
  await view.press('body')
  expect(view.text()).not.toContain('notes')
  expect(readContent).not.toHaveBeenCalled()
})

test('resume filters the local history and Enter selects the match without remote search', async () => {
  using branch = spyOn(git, 'getBranch').mockResolvedValue('main')
  using trees = spyOn(worktrees, 'getWorktreePaths').mockResolvedValue([process.cwd()])
  const search = mock(async () => [])
  const select = mock()
  const now = new Date()
  const logs = ['budget', 'rainforest'].map((title, index) => ({
    date: now.toISOString(), created: now, modified: now, value: index, firstPrompt: title,
    messages: [], customTitle: title, messageCount: 2, isLite: true, isSidechain: false,
    sessionId: crypto.randomUUID(),
  }))
  using view = terminal(<LogSelector logs={logs} onSelect={select} onAgenticSearch={search} />)
  expect(view.text()).toContain('budget')
  expect(view.text()).toContain('rainforest')
  await view.press('/')
  await view.waitFor('Enter to select')
  await view.press('rain')
  expect(view.text()).toContain('Enter to select')
  expect(view.text()).not.toContain('budget')
  expect(view.text()).toContain('rainforest')
  // Deep search is disabled in this build. Enter must still select the filtered local log.
  expect(view.text()).not.toContain('Search deeply using')
  expect(view.text()).not.toContain('found these results:')
  await view.press('\x1b[B')
  await view.press('\r')
  expect(select.mock.calls).toEqual([[logs[1]]])
  expect(search).not.toHaveBeenCalled()
})

test('the prompt frames the selected agent and announces when ultrareview can run', () => {
  // Keep the footer mounted without starting an installation probe on each render.
  using updates = spyOn(updater, 'AutoUpdaterWrapper').mockReturnValue(null)
  using enabled = spyOn(review, 'isUltrareviewEnabled').mockReturnValue(true)
  const addNotification = mock()
  using notify = spyOn(notifications, 'useNotifications').mockReturnValue({ addNotification, removeNotification: noop })
  const state = { ...getDefaultAppState(), agent: 'auditor' }
  const props = {
    debug: false, verbose: false, ideSelection: undefined, apiKeyStatus: 'valid' as const,
    toolPermissionContext: state.toolPermissionContext, setToolPermissionContext: noop,
    commands: [], agents: [], isLoading: false, messages: [], onAutoUpdaterResult: noop,
    autoUpdaterResult: null, input: 'please ultrareview this', onInputChange: noop,
    mode: 'prompt' as const, onModeChange: noop, stashedPrompt: undefined, setStashedPrompt: noop,
    submitCount: 0, onShowMessageSelector: noop, mcpClients: [], pastedContents: {},
    setPastedContents: noop, vimMode: 'INSERT' as const, setVimMode: noop, showBashesDialog: false,
    setShowBashesDialog: noop, onExit: noop, getToolUseContext: () => { throw Error('unexpected tool request') },
    onSubmit: async () => {}, isSearchingHistory: false, setIsSearchingHistory: noop,
    helpOpen: false, setHelpOpen: noop,
  }
  using view = terminal(<PromptInput {...props} />, state, 80)
  const lines = view.text().split('\n')
  const prompt = lines.findIndex(line => line.includes(props.input))
  expect(prompt).toBeGreaterThan(0)
  expect(lines[prompt - 1]).toBe('─'.repeat(69) + ' auditor ──')
  expect(lines[prompt + 1]).toBe('─'.repeat(80))
  // The footer independently publishes an effort notification when mounted.
  const notices = () => addNotification.mock.calls.filter(([notice]) => notice.key === 'ultrareview-active')
  expect(notices()).toEqual([[{
    key: 'ultrareview-active',
    text: 'Run /ultrareview after the current turn to review these changes in the cloud',
    priority: 'immediate', timeoutMs: 5000,
  }]])
  addNotification.mockClear()
  using quoted = terminal(<PromptInput {...props} input={'"ultrareview"'} />, state, 80)
  expect(quoted.text()).toContain('"ultrareview"')
  expect(notices()).toEqual([])
})

test('the scheduled task wizard requires a prompt and Esc returns to the description', async () => {
  const cancel = mock()
  const complete = mock()
  using view = terminal(<ScheduledTaskWizard mode="create"
    initialData={{ name: 'report', description: 'daily digest', prompt: '   ' }}
    onComplete={complete} onCancel={cancel} />)
  expect(view.text()).toContain('Task name')
  await view.press('\r')
  await view.waitFor('Briefly describe what this scheduled task does.')
  await view.press('\r')
  await view.waitFor('Enter the prompt that will be sent to EchoFlow AgentMates when this task runs.')
  await view.press('\r')
  await view.waitFor('Prompt is required')
  await view.press('\x1b')
  await view.waitFor('Briefly describe what this scheduled task does.')
  expect(view.text()).toContain('daily digest')
  expect(complete).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
})

test('scheduled task review keeps the trimmed prompt across back navigation and confirms once', async () => {
  const done = mock()
  using project = spyOn(bootstrap, 'getProjectRoot').mockReturnValue('/fixture')
  using view = terminal(<ScheduledTaskWizard mode="edit"
    initialData={{
      name: 'report', description: 'daily digest', prompt: '  review changes  ',
      frequency: 'manual', model: 'fixture-model',
    }}
    onComplete={done} onCancel={noop} />)
  for (const step of [
    'Task name', 'Description', 'Enter the prompt that will be sent to EchoFlow AgentMates',
    'Model determines', 'Choose the permission mode', 'Select the folder where this task will run.',
    'How often should this task run?',
  ]) {
    await view.waitFor(step)
    await view.press('\r')
  }
  await view.waitFor('Review & confirm')
  expect(view.text()).toContain('Prompt: review changes')
  expect(view.text()).toContain('Model: fixture-model')
  expect(view.text()).toContain('Folder: /fixture')
  expect(view.text()).toContain('Schedule: Manual (on demand)')
  await view.press('\x1b')
  await view.waitFor('How often should this task run?')
  expect(done).not.toHaveBeenCalled()
  await view.press('\r')
  await view.waitFor('Review & confirm')
  expect(view.text()).toContain('Prompt: review changes')
  await view.press('y')
  expect(done).not.toHaveBeenCalled()
  await view.press('\r')
  expect(done).toHaveBeenCalledTimes(1)
  expect(done.mock.calls[0][0]).toEqual({
    name: 'report', description: 'daily digest', prompt: 'review changes', model: 'fixture-model',
    permissionMode: 'ask', folder: '/fixture', frequency: 'manual', scheduledTime: undefined, cron: undefined,
  })
})

test('scheduled task edits survive Backspace and walking back through all three text steps', async () => {
  const done = mock()
  const cancel = mock()
  using project = spyOn(bootstrap, 'getProjectRoot').mockReturnValue('/fixture')
  using view = terminal(<ScheduledTaskWizard mode="create"
    initialData={{ model: 'fixture-model', frequency: 'manual' }}
    onComplete={done} onCancel={cancel} />)
  const fields = [
    ['Task name', 'report-1a'],
    ['Briefly describe what this scheduled task does.', 'daily digest'],
    ['Enter the prompt that will be sent to EchoFlow AgentMates', 'review logs'],
  ] as const
  for (const [step, text] of fields) {
    await view.waitFor(step)
    for (const char of text) await view.press(char)
    await view.press('x')
    expect(view.text()).toContain(text + 'x')
    await view.press('\x7f')
    expect(view.text().split('\n').map(line => line.trim())).toContain(text)
    await view.press('\r')
  }
  await view.waitFor('Model determines')
  for (const [step, text] of fields.toReversed()) {
    await view.press('\x1b')
    await view.waitFor(step)
    expect(view.text().split('\n').map(line => line.trim())).toContain(text)
  }
  expect(done).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  await view.press('\x1b[D')
  await view.press('\x7f')
  await view.press('2')
  expect(view.text()).toContain('report-2a')
  // A terminal can deliver the last characters and Enter in one stdin chunk.
  await view.press('\x1b[C')
  await view.press('-v2\r')
  await view.waitFor('Briefly describe')
  await view.press(' v2\r')
  await view.waitFor('Enter the prompt')
  await view.press(' now\r')
  for (const step of [
    'Model determines', 'Choose the permission mode', 'Select the folder', 'How often', 'Review & confirm',
  ]) {
    await view.waitFor(step)
    await view.press('\r')
  }
  expect(done.mock.calls).toEqual([[{
    name: 'report-2a-v2', description: 'daily digest v2', prompt: 'review logs now', model: 'fixture-model',
    permissionMode: 'ask', folder: '/fixture', frequency: 'manual', scheduledTime: undefined, cron: undefined,
  }]])
})

test('scheduled task edits keep a custom folder after returning from frequency', async () => {
  const done = mock()
  using project = spyOn(bootstrap, 'getProjectRoot').mockReturnValue('/fixture')
  using view = terminal(<ScheduledTaskWizard mode="edit"
    initialData={{ name: 'report', description: 'digest', prompt: 'review logs', model: 'fixture-model' }}
    onComplete={done} onCancel={noop} />)
  for (const step of ['Task name', 'Briefly describe', 'Enter the prompt', 'Model determines', 'Choose the permission mode']) {
    await view.waitFor(step)
    await view.press('\r')
  }
  await view.waitFor('Select the folder')
  await view.press('2')
  await view.waitFor('Enter the full path')
  await view.press('\r')
  expect(view.text()).toContain('Path cannot be empty')
  await view.press('/fixture/codx')
  expect(view.text()).not.toContain('Path cannot be empty')
  await view.press('\x7f')
  await view.press('e')
  expect(view.text()).toContain('/fixture/code')
  await view.press('\r')
  await view.waitFor('How often')
  await view.press('\x1b')
  await view.waitFor('Select the folder')
  await view.press('\r')
  expect(view.text()).toContain('Enter the full path')
  expect(view.text()).toContain('/fixture/code')
  await view.press('/ui\r')
  await view.waitFor('How often')
  await view.press('1')
  await view.waitFor('Review & confirm')
  expect(view.text()).toContain('Folder: /fixture/code/ui')
  expect(done).not.toHaveBeenCalled()
  await view.press('\r')
  expect(done).toHaveBeenCalledTimes(1)
  expect(done.mock.calls[0][0].folder).toBe('/fixture/code/ui')
})

test('scheduled task edits keep the daily time on return and save the revised cron', async () => {
  const done = mock()
  using project = spyOn(bootstrap, 'getProjectRoot').mockReturnValue('/fixture')
  using view = terminal(<ScheduledTaskWizard mode="edit"
    initialData={{
      name: 'report', description: 'digest', prompt: 'review logs', model: 'fixture-model',
      frequency: 'daily', scheduledTime: '08:10', cron: '10 8 * * *',
    }}
    onComplete={done} onCancel={noop} />)
  for (const step of [
    'Task name', 'Briefly describe', 'Enter the prompt', 'Model determines',
    'Choose the permission mode', 'Select the folder',
  ]) {
    await view.waitFor(step)
    await view.press('\r')
  }
  await view.waitFor('How often')
  await view.press('3')
  await view.waitFor('Schedule time')
  expect(view.text()).toContain('08:10')
  await view.press('\x7f')
  await view.press('\r')
  expect(view.text()).toContain('Schedule time')
  expect(view.text()).not.toContain('Review & confirm')
  await view.press('5')
  await view.press('\r')
  await view.waitFor('Review & confirm')
  expect(view.text().replace(/\s+/g, ' ')).toContain('Schedule: Every day at 8:15 AM')
  await view.press('\x1b')
  await view.waitFor('How often')
  await view.press('\r')
  expect(view.text()).toContain('Schedule time')
  expect(view.text()).toContain('08:15')
  await view.press('\x7f')
  await view.press('7\r')
  await view.waitFor('Review & confirm')
  expect(view.text().replace(/\s+/g, ' ')).toContain('Schedule: Every day at 8:17 AM')
  expect(done).not.toHaveBeenCalled()
  await view.press('\r')
  expect(done.mock.calls).toEqual([[{
    name: 'report', description: 'digest', prompt: 'review logs', model: 'fixture-model',
    permissionMode: 'ask', folder: '/fixture', frequency: 'daily', scheduledTime: '08:17', cron: '17 8 * * *',
  }]])
})
