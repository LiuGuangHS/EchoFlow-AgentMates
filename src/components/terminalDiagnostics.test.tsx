import '../../preload.ts'
import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import type { LocalJSXCommandContext } from '../commands.js'
import { call as openMcp } from '../commands/mcp/mcp.js'
import type { SDKSystemMessage } from '../entrypoints/sdk/coreTypes.js'
import * as settingsErrors from '../hooks/notifs/useSettingsErrors.js'
import { useRemoteSession } from '../hooks/useRemoteSession.js'
import { type SSHSessionHandle, useSSHSession } from '../hooks/useSSHSession.js'
import { Text } from '../ink.js'
import { renderSync } from '../ink/root.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js'
import * as bindings from '../keybindings/loadUserBindings.js'
import { parseBindings } from '../keybindings/parser.js'
import { RemoteSessionManager } from '../remote/RemoteSessionManager.js'
import { Doctor } from '../screens/Doctor.js'
import { getEffectiveContextWindowSize } from '../services/compact/autoCompact.js'
import {
  clearCompactWarningSuppression,
  compactWarningStore,
  suppressCompactWarning,
} from '../services/compact/compactWarningState.js'
import * as compact from '../services/compact/optional.js'
import * as mcpAuth from '../services/mcp/auth.js'
import * as mcpConfig from '../services/mcp/config.js'
import * as connections from '../services/mcp/MCPConnectionManager.js'
import type { ScopedMcpServerConfig } from '../services/mcp/types.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { createTaskStateBase } from '../Task.js'
import type { LocalShellTaskState } from '../tasks/LocalShellTask/guards.js'
import type { Message } from '../types/message.js'
import * as updater from '../utils/autoUpdater.js'
import * as browser from '../utils/browser.js'
import { runWithCwdOverride } from '../utils/cwd.js'
import * as warnings from '../utils/doctorContextWarnings.js'
import * as diagnostics from '../utils/doctorDiagnostic.js'
import * as file from '../utils/file.js'
import * as mtls from '../utils/mtls.js'
import * as locks from '../utils/nativeInstaller/pidLock.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import * as ingress from '../utils/sessionIngressAuth.js'
import * as sessionStorage from '../utils/sessionStorage.js'
import { withTimeout } from '../utils/sleep.js'
import * as status from '../utils/status.js'
import * as diskOutput from '../utils/task/diskOutput.js'
import { MCPSettings } from './mcp/MCPSettings.js'
import type { ToolUseConfirm } from './permissions/PermissionRequest.js'
import { Status } from './Settings/Status.js'
import { ShellDetailDialog } from './tasks/ShellDetailDialog.js'
import { TokenWarning } from './TokenWarning.js'

const originalEnv = { ...process.env }
let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'terminal-diagnostics-'))
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
})

afterAll(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  rmSync(home, { recursive: true, force: true })
})

// Non-TTY output contains a full Ink frame per write. Keep the panel mounted
// across Suspense retries and send Enter through the normal input bindings.
async function panelFrame(
  node: React.ReactNode,
  ready: string,
  { state = getDefaultAppState(), select }: { state?: AppState; select?: string } = {},
) {
  using defaults = spyOn(bindings, 'loadKeybindingsSyncWithWarnings').mockReturnValue({
    bindings: parseBindings(DEFAULT_BINDINGS), warnings: [],
  })
  using watcher = spyOn(bindings, 'initializeKeybindingWatcher').mockResolvedValue(undefined)
  using configs = spyOn(mcpConfig, 'getMcpConfigsByScope').mockReturnValue({ servers: {}, errors: [] })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 48 })
  const listed = Promise.withResolvers<void>()
  const result = Promise.withResolvers<string>()
  let lastFrame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    const frame = stripAnsi(chunk)
    if (frame.includes('\n')) lastFrame = frame
    if (select && frame.includes(select)) listed.resolve()
    if (frame.includes(ready)) result.resolve(frame)
  })
  let app: ReturnType<typeof renderSync> | undefined
  try {
    app = renderSync(
      <AppStoreContext.Provider value={createStore(state)}>
        <KeybindingSetup>{node}</KeybindingSetup>
      </AppStoreContext.Provider>,
      { stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false },
    )
    if (select) {
      await withTimeout(listed.promise, 2000, 'Missing server ' + select)
      // Ink can paint the updated list before the keybinding effect runs.
      await setImmediate()
      stdin.write('\r')
    }
    return await withTimeout(result.promise, 2000, 'Missing terminal frame containing ' + ready)
  } catch (cause) {
    throw new Error('Last terminal frame:\n' + lastFrame, { cause })
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      stdin.destroy()
      stdout.destroy()
    }
  }
}

test('terminal context warnings follow the current compaction state and token usage', async () => {
  const model = 'claude-sonnet-4-6'
  const full = getEffectiveContextWindowSize(model)
  const previous = compactWarningStore.getState()
  const view = (tokenUsage: number) => panelFrame(
    <><TokenWarning tokenUsage={tokenUsage} model={model} /><Text>status line</Text></>,
    'status line',
  )
  try {
    clearCompactWarningSuppression()
    expect(await view(0)).not.toContain('until auto-compact')
    expect(await view(full)).toContain('0% until auto-compact')
    suppressCompactWarning()
    expect(await view(full)).not.toContain('until auto-compact')
    clearCompactWarningSuppression()
    expect(await view(full)).toContain('0% until auto-compact')
  } finally {
    compactWarningStore.setState(() => previous)
  }
})

function unexpectedCompaction(): never {
  throw new Error('Displaying the context warning must not run compaction')
}

test('collapse progress updates in place and releases the terminal subscription', async () => {
  const model = 'claude-sonnet-4-6'
  const initial = {
    collapsedSpans: 0, stagedSpans: 0, collapsedMessages: 0,
    health: { totalSpawns: 0, totalErrors: 0, totalEmptySpawns: 0, emptySpawnWarningEmitted: false },
  }
  const stats = createStore(initial)
  const released = mock<() => void>()
  using collapse = spyOn(compact, 'getContextCollapse').mockReturnValue({
    isContextCollapseEnabled: () => true,
    getStats: stats.getState,
    subscribe(listener) {
      const unsubscribe = stats.subscribe(listener)
      return () => {
        unsubscribe()
        released()
      }
    },
    initContextCollapse: unexpectedCompaction,
    resetContextCollapse: unexpectedCompaction,
    applyCollapsesIfNeeded: unexpectedCompaction,
    isWithheldPromptTooLong: unexpectedCompaction,
    recoverFromOverflow: unexpectedCompaction,
  })
  let next = Promise.withResolvers<string>()
  async function readFrame() {
    const frame = await withTimeout(next.promise, 2000, 'Missing updated context warning')
    next = Promise.withResolvers<string>()
    return frame
  }
  const previous = compactWarningStore.getState()
  try {
    clearCompactWarningSuppression()
    await using view = renderTestTerminal(
      <><TokenWarning tokenUsage={getEffectiveContextWindowSize(model)} model={model} /><Text>status line</Text></>,
      chunk => {
        if (chunk.includes('status line')) next.resolve(stripAnsi(chunk))
      },
    )
    const empty = await readFrame()
    expect(empty).not.toContain('summarized')
    expect(empty).not.toContain('until auto-compact')

    stats.setState(current => ({ ...current, collapsedSpans: 1, stagedSpans: 2, collapsedMessages: 4 }))
    expect(await readFrame()).toContain('1 / 3 summarized')

    const idle = { ...initial.health, totalSpawns: 4, totalEmptySpawns: 4, emptySpawnWarningEmitted: true }
    stats.setState(() => ({ ...initial, health: idle }))
    const stalled = await readFrame()
    expect(stalled).toContain('collapse idle (4 empty runs)')
    expect(stalled).not.toContain('summarized')

    stats.setState(current => ({
      ...current, stagedSpans: 1, health: { ...idle, totalSpawns: 6, totalErrors: 2 },
    }))
    const failed = await readFrame()
    expect(failed).toContain('0 / 1 summarized · collapse errors: 2')
    expect(failed).not.toContain('collapse idle')

    stats.setState(() => ({ ...initial, collapsedSpans: 1, collapsedMessages: 4 }))
    const recovered = await readFrame()
    expect(recovered).toContain('1 / 1 summarized')
    expect(recovered).not.toContain('collapse errors')
    expect(recovered).not.toContain('collapse idle')
    expect(released).not.toHaveBeenCalled()
  } finally {
    compactWarningStore.setState(() => previous)
  }
  expect(released).toHaveBeenCalledTimes(1)
})

test('reactive-only compaction reports the effective window and caps usage at 100%', async () => {
  using reactive = spyOn(compact, 'getReactiveCompact').mockReturnValue({
    isReactiveOnlyMode: () => true,
    isReactiveCompactEnabled: () => true,
    isWithheldPromptTooLong: unexpectedCompaction,
    isWithheldMediaSizeError: unexpectedCompaction,
    tryReactiveCompact: unexpectedCompaction,
    reactiveCompactOnPromptTooLong: unexpectedCompaction,
  })
  const model = 'claude-sonnet-4-6'
  const full = getEffectiveContextWindowSize(model)
  const view = (usage: number) => panelFrame(<TokenWarning tokenUsage={usage} model={model} />, 'context used')
  const previous = compactWarningStore.getState()
  try {
    clearCompactWarningSuppression()
    expect(await view(Math.floor(full * 0.99))).toContain('99% context used')
    expect(await view(full)).toContain('100% context used')
    expect(await view(full + 5000)).toContain('100% context used')
  } finally {
    compactWarningStore.setState(() => previous)
  }
})

test('status renders text and rich diagnostics alongside the current session', async () => {
  using title = spyOn(sessionStorage, 'getCurrentSessionTitle').mockReturnValue('Release checks')
  using account = spyOn(status, 'buildAccountProperties').mockReturnValue([])
  using provider = spyOn(status, 'buildAPIProviderProperties').mockReturnValue([])
  using sources = spyOn(status, 'buildSettingSourcesProperties').mockReturnValue([])
  using model = spyOn(status, 'getModelDisplayLabel').mockReturnValue('fixture-model')
  const state = getDefaultAppState()
  const toolContext = createToolUseContext(state)
  const context: LocalJSXCommandContext = {
    ...toolContext,
    options: { ...toolContext.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(),
    onChangeAPIKey: mock(),
  }
  const frame = await panelFrame(
    <Status
      context={context}
      diagnosticsPromise={Promise.resolve(['Missing binary', <Text bold>Check the install path</Text>])}
    />,
    'System Diagnostics',
    { state },
  )
  expect(frame).toContain('Release checks')
  expect(frame).toContain('Missing binary')
  expect(frame).toContain('Check the install path')
})

test.each(['npm', 'native'])('doctor reports version lookup results for %s installations', async kind => {
  using settings = spyOn(settingsErrors, 'useSettingsErrors').mockReturnValue([])
  using paths = spyOn(file, 'pathExists').mockResolvedValue(false)
  using pid = spyOn(locks, 'isPidBasedLockingEnabled').mockReturnValue(kind === 'native')
  using cleanup = spyOn(locks, 'cleanupStaleLocks').mockReturnValue(0)
  using listLocks = spyOn(locks, 'getAllLockInfo').mockReturnValue([])
  using sandbox = spyOn(SandboxManager, 'isSupportedPlatform').mockReturnValue(false)
  using context = spyOn(warnings, 'checkContextWarnings').mockResolvedValue({
    claudeMdWarning: null, agentWarning: null, mcpWarning: null, unreachableRulesWarning: null,
  })
  if (kind === 'native') context.mockRejectedValue(new Error('fixture context unavailable'))
  using install = spyOn(diagnostics, 'getDoctorDiagnostic').mockResolvedValue({
    installationType: kind === 'native' ? 'native' : 'npm-global',
    version: '1.0.0', installationPath: home, invokedBinary: 'fixture',
    configInstallMethod: 'not set', autoUpdates: 'disabled', hasUpdatePermissions: false,
    multipleInstallations: [], warnings: [], ripgrepStatus: { working: true, mode: 'builtin', systemPath: null },
  })
  using npm = spyOn(updater, 'getNpmDistTags').mockResolvedValue({ stable: '1.2.0', latest: '1.3.0' })
  using gcs = spyOn(updater, 'getGcsDistTags').mockRejectedValue(new Error('offline'))
  const state = getDefaultAppState()
  const failedFiles = [{ path: 'reviewer.md', error: 'invalid metadata' }]
  const frame = await panelFrame(
    <Doctor onDone={mock()} />,
    kind === 'native' ? 'Failed to fetch versions' : 'Latest version:',
    { state: { ...state, agentDefinitions: { ...state.agentDefinitions, failedFiles } } },
  )
  expect(frame).toContain('Currently running:')
  expect(frame).toContain('reviewer.md: invalid metadata')
  expect(install).toHaveBeenCalledTimes(1)
  expect(paths).not.toHaveBeenCalled()
  expect(context).toHaveBeenCalledTimes(1)
  if (kind === 'native') {
    expect(frame).toContain('fixture context unavailable')
    expect(frame).toContain('No active version locks')
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(listLocks).toHaveBeenCalledTimes(1)
    expect(gcs).toHaveBeenCalledTimes(1)
    expect(npm).not.toHaveBeenCalled()
    expect(frame).toContain('Failed to fetch versions')
    expect(frame).not.toContain('Latest version:')
  } else {
    expect(cleanup).not.toHaveBeenCalled()
    expect(listLocks).not.toHaveBeenCalled()
    expect(npm).toHaveBeenCalledTimes(1)
    expect(gcs).not.toHaveBeenCalled()
    expect(frame).toContain('Stable version: 1.2.0')
    expect(frame).toContain('Latest version: 1.3.0')
  }
})

test('doctor reports a failed installation check without starting a version lookup', async () => {
  using settings = spyOn(settingsErrors, 'useSettingsErrors').mockReturnValue([])
  using pid = spyOn(locks, 'isPidBasedLockingEnabled').mockReturnValue(false)
  using context = spyOn(warnings, 'checkContextWarnings').mockResolvedValue({
    claudeMdWarning: null, agentWarning: null, mcpWarning: null, unreachableRulesWarning: null,
  })
  using install = spyOn(diagnostics, 'getDoctorDiagnostic').mockRejectedValue(new Error('fixture: invalid path'))
  using npm = spyOn(updater, 'getNpmDistTags').mockResolvedValue({ stable: null, latest: null })
  using gcs = spyOn(updater, 'getGcsDistTags').mockResolvedValue({ stable: null, latest: null })
  const frame = await panelFrame(<Doctor onDone={mock()} />, 'fixture: invalid path')
  expect(frame).toContain('Installation check failed')
  expect(install).toHaveBeenCalledTimes(1)
  expect(npm).not.toHaveBeenCalled()
  expect(gcs).not.toHaveBeenCalled()
})

test.each(['present', 'missing'])('shell details read the output tail when the file is %s', async availability => {
  const path = join(home, availability + '.log')
  using outputPath = spyOn(diskOutput, 'getTaskOutputPath').mockReturnValue(path)
  const shell: LocalShellTaskState = {
    ...createTaskStateBase('bfixture1', 'local_bash', 'Build'),
    type: 'local_bash', command: 'make test', status: 'completed',
    result: { code: 0, interrupted: false }, shellCommand: null,
    isBackgrounded: true, completionStatusSentInAttachment: true, lastReportedTotalLines: 0,
  }
  if (availability === 'present') {
    writeFileSync(path, Array.from({ length: 12 }, (_, i) => 'output-' + (i + 1)).join('\n'))
  }
  const frame = await panelFrame(
    <ShellDetailDialog shell={shell} onDone={mock()} />,
    availability === 'present' ? 'Showing 10 lines' : 'No output available',
  )
  expect(frame).toContain('completed (exit code: 0)')
  expect(frame).not.toContain('Loading output')
  if (availability === 'present') {
    const lines = Array.from(frame.matchAll(/output-\d+/g), match => match[0])
    expect(lines).toEqual(Array.from({ length: 10 }, (_, i) => 'output-' + (i + 3)))
  } else {
    expect(frame).toContain('No output available')
    expect(frame).not.toContain('Showing')
  }
})

test('MCP settings open the selected project server without connecting to it', async () => {
  const reconnect = mock()
  const toggle = mock()
  using reconnectHook = spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  using toggleHook = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(toggle)
  const config: ScopedMcpServerConfig = {
    type: 'stdio', scope: 'project', command: 'fixture-runner', args: ['--stdio'],
  }
  using local = spyOn(mcpConfig, 'getMcpConfigByName').mockReturnValue(config)
  const state = getDefaultAppState()
  const onComplete = mock()
  const frame = await runWithCwdOverride(home, () =>
    panelFrame(<MCPSettings onComplete={onComplete} />, 'fixture-runner', {
      select: 'build-tools',
      state: {
        ...state,
        mcp: { ...state.mcp, clients: [{ name: 'build-tools', type: 'disabled', config }] },
      },
    }),
  )
  expect(frame).toContain('Command: fixture-runner')
  expect(frame).toContain('Args: --stdio')
  expect(frame).toContain('.mcp.json')
  expect(frame).toContain('disabled')
  expect(frame).toContain('Enable')
  expect(reconnect).not.toHaveBeenCalled()
  expect(toggle).not.toHaveBeenCalled()
  expect(onComplete).not.toHaveBeenCalled()
})

test.each<[string, ScopedMcpServerConfig, string[]]>([
  ['legacy stdio', { scope: 'project', command: 'local-runner', args: ['--local'] },
    ['Command: local-runner', 'Args: --local', 'Reconnect', 'Disable']],
  ['ws', {
    type: 'ws', scope: 'project', url: 'wss://private-user:private-pass@fixture.invalid/mcp?key=private-query#private-fragment',
    headers: { Authorization: 'private-header' },
  }, ['Transport: WebSocket', 'URL: wss://fixture.invalid/mcp', 'Reconnect', 'Disable']],
  ['sdk', { type: 'sdk', scope: 'dynamic', name: 'embedded-tools' },
    ['Transport: SDK', 'embedded-tools', 'Back']],
  ['sse-ide', {
    type: 'sse-ide', scope: 'dynamic', url: 'http://localhost:1234/sse', ideName: 'Fixture Editor',
  }, ['Transport: SSE', 'IDE: Fixture Editor', 'URL: http://localhost:1234/sse', 'Reconnect', 'Disable']],
  ['ws-ide', {
    type: 'ws-ide', scope: 'dynamic', url: 'ws://localhost:5678', ideName: 'Fixture Studio', authToken: 'private-token',
  }, ['Transport: WebSocket', 'IDE: Fixture Studio', 'URL: ws://localhost:5678', 'Reconnect', 'Disable']],
  ['http', { type: 'http', scope: 'project', url: 'https://fixture.invalid/http' },
    ['URL: https://fixture.invalid/http', 'Auth:', 'not authenticated', 'Authenticate']],
  ['sse', { type: 'sse', scope: 'project', url: 'https://fixture.invalid/sse' },
    ['URL: https://fixture.invalid/sse', 'Auth:', 'not authenticated', 'Authenticate']],
  ['claudeai-proxy', { type: 'claudeai-proxy', scope: 'claudeai', url: 'https://fixture.invalid/proxy', id: 'fixture' },
    ['URL: https://fixture.invalid/proxy', 'Authenticate']],
])('/mcp opens the %s menu with its own transport and authentication controls', async (_, config, labels) => {
  const reconnect = mock()
  const toggle = mock()
  using reconnectHook = spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  using toggleHook = spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(toggle)
  using local = spyOn(mcpConfig, 'getMcpConfigByName').mockReturnValue(config)
  using tokens = spyOn(mcpAuth.ClaudeAuthProvider.prototype, 'tokens').mockResolvedValue(undefined)
  using session = spyOn(ingress, 'getSessionIngressAuthToken').mockReturnValue(null)
  using oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockRejectedValue(new Error('Unexpected authentication'))
  using open = spyOn(browser, 'openBrowser').mockResolvedValue(false)
  const state = getDefaultAppState()
  const onComplete = mock()
  const node = await openMcp(onComplete, {})
  const frame = await runWithCwdOverride(home, () =>
    panelFrame(node, 'Status:', {
      select: 'transport-fixture',
      state: {
        ...state,
        mcp: {
          ...state.mcp,
          clients: [
            { name: 'ide', type: 'pending', config: {
              type: 'ws-ide', scope: 'project', url: 'ws://localhost:8888', ideName: 'Reserved IDE',
            } },
            { name: 'transport-fixture', type: 'failed', config },
          ],
        },
      },
    }),
  )
  expect(frame).toContain('Transport-fixture MCP Server')
  for (const label of labels) expect(frame).toContain(label)
  expect(frame).not.toContain('private-')
  if (config.type) expect(frame).not.toContain('Command:')
  if (config.type === 'sdk') {
    expect(frame).not.toMatch(/Reconnect|Enable|Disable/)
  }
  const checksTokens = config.type === 'http' || config.type === 'sse'
  expect(tokens).toHaveBeenCalledTimes(checksTokens ? 1 : 0)
  expect(session).toHaveBeenCalledTimes(checksTokens ? 1 : 0)
  if (!checksTokens) expect(frame).not.toContain('Auth:')
  if (!checksTokens && config.type !== 'claudeai-proxy') expect(frame).not.toContain('Authenticate')
  expect(oauth).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  expect(reconnect).not.toHaveBeenCalled()
  expect(toggle).not.toHaveBeenCalled()
  expect(onComplete).not.toHaveBeenCalled()
})

test('MCP settings open an agent-only server and show its owner and transport', async () => {
  using auth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockRejectedValue(new Error('Unexpected authentication'))
  const state = getDefaultAppState()
  const onComplete = mock()
  const frame = await panelFrame(<MCPSettings onComplete={onComplete} />, 'Used by: reviewer', {
    select: 'review-tools',
    state: {
      ...state,
      agentDefinitions: {
        ...state.agentDefinitions,
        allAgents: [{
          agentType: 'reviewer', source: 'projectSettings', whenToUse: 'Review changes',
          rawSystemPrompt: 'Review changes', getSystemPrompt: () => 'Review changes',
          mcpServers: [{ 'review-tools': { type: 'http', url: 'https://fixture.invalid/mcp' } }],
        }],
      },
    },
  })
  expect(frame).toContain('Used by: reviewer')
  expect(frame).toContain('https://fixture.invalid/mcp')
  expect(frame).toContain('not connected (agent-only)')
  expect(frame).toContain('may need authentication')
  expect(auth).not.toHaveBeenCalled()
  expect(onComplete).not.toHaveBeenCalled()
})

test('SSH reconnect releases old prompts before a worker reuses a tool and request ID', async () => {
  type Callbacks = Parameters<SSHSessionHandle['createManager']>[0]
  const ready = Promise.withResolvers<Callbacks>()
  const respond = mock()
  const disconnect = mock()
  const stop = mock()
  const delivered = Promise.withResolvers<boolean>()
  const send = mock(() => delivered.promise)
  const session: SSHSessionHandle = {
    remoteCwd: '/project',
    proc: { exitCode: null, signalCode: null },
    proxy: { stop },
    getStderrTail: () => '',
    createManager(callbacks) {
      return {
        connect() {
          callbacks.onConnected?.()
          ready.resolve(callbacks)
        },
        disconnect,
        sendMessage: send,
        sendInterrupt: mock(),
        respondToPermissionRequest: respond,
      }
    },
  }
  let pending: ToolUseConfirm[] = []
  let messages: Message[] = []
  const loading: boolean[] = []
  let remote: ReturnType<typeof useSSHSession> | undefined
  function SSH() {
    remote = useSSHSession({
      session,
      tools: [],
      setIsLoading: value => loading.push(value),
      setMessages: update => {
        messages = typeof update === 'function' ? update(messages) : update
      },
      setToolUseConfirmQueue: update => {
        pending = typeof update === 'function' ? update(pending) : update
      },
    })
    return null
  }
  {
    await using view = renderTestTerminal(<SSH />)
    const peer = await withTimeout(ready.promise, 1500, 'SSH did not attach')
    if (!remote) throw new Error('SSH did not mount')
    const failed = remote.sendMessage('failed submission')
    delivered.resolve(false)
    expect(await failed).toBe(false)
    expect(loading.at(-1)).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    const delayed = Promise.withResolvers<boolean>()
    send.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(true)
    const older = remote.sendMessage('older')
    expect(await remote.sendMessage('newer')).toBe(true)
    delayed.resolve(false)
    expect(await older).toBe(false)
    expect(loading.at(-1)).toBe(true)
    const request = { subtype: 'can_use_tool', tool_name: 'RemoteTool', tool_use_id: 'shared', input: {} } as const
    peer.onPermissionRequest(request, 'one')
    const [old] = pending
    peer.onReconnecting(1, 3)
    expect(pending).toEqual([])
    expect(messages).toMatchObject([{ type: 'system', level: 'warning' }])
    peer.onConnected?.()
    peer.onPermissionRequest(request, 'one')
    peer.onPermissionRequest(request, 'two')
    old.onAllow({}, [])
    expect(respond).not.toHaveBeenCalled()
    const [first, second] = pending
    first.onAbort()
    expect(pending).toEqual([second])
    second.onReject('Try again')
    expect(respond.mock.calls).toEqual([
      ['one', { behavior: 'deny', message: 'User aborted' }],
      ['two', { behavior: 'deny', message: 'Try again' }],
    ])
    peer.onPermissionRequest(request, 'three')
  }
  expect(pending).toEqual([])
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})

test.each(['cancel', 'disconnect', 'unmount'])('a late remote POST cannot restart the response timer after %s', async action => {
  const posted = Promise.withResolvers<boolean>()
  using open = spyOn(RemoteSessionManager.prototype, 'connect').mockReturnValue(undefined)
  using post = spyOn(RemoteSessionManager.prototype, 'sendMessage').mockReturnValue(posted.promise)
  using interrupt = spyOn(RemoteSessionManager.prototype, 'cancelSession').mockReturnValue(undefined)
  const config = { sessionId: 'demo', orgUuid: 'fixture', getAccessToken: () => 'fixture', hasInitialPrompt: true }
  let remote: ReturnType<typeof useRemoteSession> | undefined
  function Session() {
    remote = useRemoteSession({
      config, tools: [], setIsLoading: mock(), setMessages: mock(), setToolUseConfirmQueue: mock(),
    })
    return null
  }
  using timers = spyOn(globalThis, 'setTimeout')
  let delivery: Promise<boolean> | undefined
  try {
    {
      await using view = renderTestTerminal(
        <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
          <Session />
        </AppStoreContext.Provider>,
      )
      await setImmediate()
      if (!remote) throw new Error('Remote session did not mount')
      delivery = remote.sendMessage('hello')
      expect(post).toHaveBeenCalledTimes(1)
      if (action === 'cancel') remote.cancelRequest()
      if (action === 'disconnect') remote.disconnect()
      if (action !== 'unmount') {
        posted.resolve(true)
        expect(await delivery).toBe(true)
      }
    }
    if (action === 'unmount') {
      posted.resolve(true)
      expect(await delivery).toBe(true)
    }
    expect(interrupt).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0)
    expect(timers.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(0)
  } finally {
    remote?.disconnect()
  }
})

test.each([false, true])('remote init, echo and response timeout honor viewerOnly=%s', async viewerOnly => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  if (!original) throw new Error('Missing WebSocket')
  using tls = spyOn(mtls, 'getWebSocketTLSOptions').mockReturnValue(undefined)
  const connected = Promise.withResolvers<EventTarget>()
  const onClose = mock()
  class OfflineSocket extends EventTarget {
    constructor() {
      super()
      connected.resolve(this)
    }
    close = onClose
  }
  const onInit = mock<(commands: string[]) => void>()
  const posted = Promise.withResolvers<boolean>()
  using post = spyOn(RemoteSessionManager.prototype, 'sendMessage')
    .mockReturnValueOnce(posted.promise).mockResolvedValue(true)
  using reconnect = spyOn(RemoteSessionManager.prototype, 'reconnect').mockReturnValue(undefined)
  using interrupt = spyOn(RemoteSessionManager.prototype, 'cancelSession').mockReturnValue(undefined)
  const loading: boolean[] = []
  let messages: Message[] = []
  let remote: ReturnType<typeof useRemoteSession> | undefined
  function Remote() {
    remote = useRemoteSession({
      config: { sessionId: 'demo', orgUuid: 'fixture', getAccessToken: () => 'fixture', hasInitialPrompt: true, viewerOnly },
      onInit,
      tools: [],
      setIsLoading: value => loading.push(value),
      setToolUseConfirmQueue: mock(),
      setMessages: update => {
        messages = typeof update === 'function' ? update(messages) : update
      },
    })
    return null
  }
  const init: SDKSystemMessage = {
    type: 'system', subtype: 'init', session_id: 'demo', uuid: '00000000-0000-4000-8000-000000000005',
    cwd: home, apiKeySource: 'user', claude_code_version: 'fixture', model: 'offline-model',
    permissionMode: 'plan', tools: [], mcp_servers: [], output_style: 'default', skills: [], plugins: [],
    slash_commands: ['status', { name: 'review', description: 'Review changes', argumentHint: 'file' }],
  }
  try {
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: OfflineSocket })
    await using view = renderTestTerminal(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <Remote />
      </AppStoreContext.Provider>,
    )
    const socket = await withTimeout(connected.promise, 1500, 'Remote session did not connect')
    socket.dispatchEvent(new Event('open'))
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(init) }))
    expect(onInit).toHaveBeenCalledTimes(1)
    expect(onInit).toHaveBeenCalledWith(['status', 'review'])
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      type: 'system',
      content: 'Remote session initialized (model: offline-model)',
    })
    if (!remote) throw new Error('Remote session did not mount')
    using timers = spyOn(globalThis, 'setTimeout')
    const timeouts = () => timers.mock.calls.filter(([, ms]) => ms === 60_000)
    const uuid = crypto.randomUUID()
    const first = remote.sendMessage('hello', { uuid })
    const echo = { type: 'user', uuid, session_id: 'demo', message: { role: 'user', content: 'hello' } }
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(echo) }))
    posted.resolve(true)
    expect(await first).toBe(true)
    expect(messages).toHaveLength(1)
    expect(timeouts()).toHaveLength(0)

    const delayed = Promise.withResolvers<boolean>()
    post.mockReturnValueOnce(delayed.promise)
    const older = remote.sendMessage('older')
    expect(await remote.sendMessage('newer')).toBe(true)
    delayed.resolve(false)
    expect(await older).toBe(false)
    expect(loading.at(-1)).toBe(true)
    expect(timeouts()).toHaveLength(viewerOnly ? 0 : 1)
    remote.cancelRequest()
    expect(loading.at(-1)).toBe(false)
    expect(interrupt).toHaveBeenCalledTimes(viewerOnly ? 0 : 1)
    const expired = timeouts()[0]?.[0]
    if (typeof expired === 'function') expired()
    expect(reconnect).not.toHaveBeenCalled()
    expect(messages).toHaveLength(1)
  } finally {
    Object.defineProperty(globalThis, 'WebSocket', original)
  }
  expect(onClose).toHaveBeenCalledTimes(1)
})
