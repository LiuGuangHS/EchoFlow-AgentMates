import '../../preload.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import * as bootstrap from '../bootstrap/state.js'
import { call as openMcp } from '../commands/mcp/mcp.js'
import { Text } from '../ink.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as paths from '../memdir/paths.js'
import * as analytics from '../services/analytics/index.js'
import * as grove from '../services/api/grove.js'
import * as dream from '../services/autoDream/config.js'
import * as lock from '../services/autoDream/consolidationLock.js'
import * as auth from '../services/mcp/auth.js'
import * as connections from '../services/mcp/MCPConnectionManager.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { ResolvedAgent } from '../tools/AgentTool/agentDisplay.js'
import * as browser from '../utils/browser.js'
import * as memory from '../utils/claudemd.js'
import * as versions from '../utils/memory/versions.js'
import * as settings from '../utils/settings/settings.js'
import { AgentsList } from './agents/AgentsList.js'
import { GroveDialog } from './grove/Grove.js'
import { MCPAgentServerMenu } from './mcp/MCPAgentServerMenu.js'
import { MCPRemoteServerMenu } from './mcp/MCPRemoteServerMenu.js'
import { MCPToolListView } from './mcp/MCPToolListView.js'
import type { HTTPServerInfo } from './mcp/types.js'
import { MemoryFileSelector } from './memory/MemoryFileSelector.js'

const noop = () => {}

beforeEach(() => {
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(browser, 'openBrowser').mockResolvedValue(false)
  spyOn(browser, 'openPath').mockResolvedValue(false)
})
afterEach(() => mock.restore())

async function waitFor(ready: () => boolean) {
  const deadline = Date.now() + 1500
  while (!ready() && Date.now() < deadline) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

// Keep the real picker and keybindings mounted while its data changes.
function menu(child: React.ReactNode, clients: MCPServerConnection[] = []) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 144, rows: 48, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const state = getDefaultAppState()
  const store = createStore<AppState>({ ...state, mcp: { ...state.mcp, clients } })
  const wrap = (node: React.ReactNode) => (
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>
  )
  const app = renderSync(wrap(child), { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  return {
    update: (node: React.ReactNode) => app.rerender(wrap(node)),
    async screen(label: string) {
      const deadline = Date.now() + 1500
      while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(5)
      expect(frame).toContain(label)
      return frame
    },
    async press(...keys: string[]) {
      for (const key of keys) {
        reconciler.flushSyncWork()
        reconciler.flushPassiveEffects()
        stdin.write(key)
        await Bun.sleep(0)
      }
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

const reviewer = {
  agentType: 'reviewer', source: 'projectSettings', model: 'inherit',
  whenToUse: 'Review a fixture', rawSystemPrompt: 'Review', getSystemPrompt: () => 'Review',
} satisfies ResolvedAgent

test('agents without a creation action focus the first editable row and still allow an empty list to go back', async () => {
  const onSelect = mock()
  const onBack = mock()
  const builtIn = { ...reviewer, source: 'built-in', baseDir: 'built-in', agentType: 'builtin' } satisfies ResolvedAgent
  const list = (agents: ResolvedAgent[]) => <AgentsList agents={agents} source="all" onSelect={onSelect} onBack={onBack} />
  await using view = menu(list([builtIn, reviewer]))
  await view.screen('reviewer')
  await view.press('\r')
  expect(onSelect.mock.calls).toEqual([[reviewer]])
  view.update(list([builtIn]))
  await view.screen('No agents found')
  await view.press('\x1b[B', '\r', '\x1b')
  await waitFor(() => onBack.mock.calls.length > 0)
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(onBack).toHaveBeenCalledTimes(1)
})

test('agent selection follows its source and uses the latest definition after refresh', async () => {
  const onSelect = mock()
  const create = mock()
  const other = { ...reviewer, source: 'userSettings' } satisfies ResolvedAgent
  const current = { ...reviewer, model: 'updated-model' }
  const list = (row: ResolvedAgent) => <AgentsList agents={[row, other]} source="all"
    onCreateNew={create} onSelect={onSelect} onBack={noop} />
  await using view = menu(list(reviewer))
  await view.screen('Create new agent')
  await view.press('\x1b[B', '\x1b[B')
  view.update(list(current))
  await view.screen('updated-model')
  await view.press('\r')
  expect(onSelect.mock.calls[0]?.[0]).toBe(current)
  expect(create).not.toHaveBeenCalled()
})

const notice: grove.GroveConfig = {
  grove_enabled: true, domain_excluded: true, notice_is_grace_period: false, notice_reminder_frequency: null,
}

function groveFixture(config: Promise<grove.ApiResult<grove.GroveConfig>>) {
  spyOn(grove, 'getGroveSettings').mockResolvedValue({
    success: true, data: { grove_enabled: null, grove_notice_viewed_at: null },
  })
  const read = spyOn(grove, 'getGroveNoticeConfig').mockReturnValue(config)
  const viewed = spyOn(grove, 'markGroveNoticeViewed').mockResolvedValue(undefined)
  const update = spyOn(grove, 'updateGroveSettings').mockResolvedValue(undefined)
  const done = mock()
  const dialog = <GroveDialog location="settings" showIfAlreadyViewed onDone={done} />
  return { read, viewed, update, done, dialog }
}

test('missing Grove configuration skips the menu without recording a choice', async () => {
  const { dialog, done, viewed, update } = groveFixture(Promise.resolve({ success: false }))
  await using view = menu(dialog)
  await waitFor(() => done.mock.calls.length > 0)
  expect(done.mock.calls).toEqual([['skip_rendering']])
  expect(viewed).not.toHaveBeenCalled()
  expect(update).not.toHaveBeenCalled()
})

test('a late Grove notice cannot mark a closed dialog as viewed', async () => {
  const pending = Promise.withResolvers<grove.ApiResult<grove.GroveConfig>>()
  const { dialog, read, viewed, update, done } = groveFixture(pending.promise)
  await using view = menu(dialog)
  await waitFor(() => read.mock.calls.length > 0)
  view.update(<Text>Closed</Text>)
  await view.screen('Closed')
  pending.resolve({ success: true, data: notice })
  await Bun.sleep(0)
  expect(viewed).not.toHaveBeenCalled()
  expect(update).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
})

test.each([true, false])('Grove Escape respects the grace period (%p) and never submits a preference', async grace => {
  const { dialog, done, update } = groveFixture(Promise.resolve({
    success: true, data: { ...notice, notice_is_grace_period: grace },
  }))
  await using view = menu(dialog)
  const frame = await view.screen('Accept terms')
  expect(frame.includes('Not now')).toBe(grace)
  expect(frame).not.toContain('Help improve Claude: ON')
  await view.press('\x1b')
  await waitFor(() => done.mock.calls.length > 0)
  expect(done.mock.calls).toEqual([[grace ? 'defer' : 'escape']])
  expect(update).not.toHaveBeenCalled()
})

test('an excluded domain only submits opt-out', async () => {
  const { dialog, done, update } = groveFixture(Promise.resolve({ success: true, data: notice }))
  await using view = menu(dialog)
  expect(await view.screen('Accept terms')).toContain('Help improve Claude: OFF')
  await view.press('\r')
  expect(update.mock.calls).toEqual([[false]])
  expect(done.mock.calls).toEqual([['accept_opt_out']])
})

function memoryFixture(enabled: boolean) {
  const project = join('/tmp', enabled ? 'with-memory' : 'empty-project')
  spyOn(bootstrap, 'getOriginalCwd').mockReturnValue(project)
  spyOn(versions, 'projectIsInGitRepo').mockReturnValue(false)
  spyOn(memory, 'getMemoryFiles').mockReturnValue(Promise.resolve([]))
  spyOn(paths, 'isAutoMemoryEnabled').mockReturnValue(enabled)
  spyOn(paths, 'getAutoMemPath').mockReturnValue(join(project, 'auto'))
  spyOn(dream, 'isAutoDreamEnabled').mockReturnValue(false)
  const writes = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  const read = spyOn(lock, 'readLastConsolidatedAt').mockResolvedValue(0)
  const select = mock()
  const cancel = mock()
  const picker = <React.Suspense fallback={null}>
    <MemoryFileSelector onSelect={select} onCancel={cancel} />
  </React.Suspense>
  return { project, picker, writes, read, select, cancel }
}

test('empty memory keeps user and project file choices separate from toggles and folder actions', async () => {
  const { project, picker, writes, read, select, cancel } = memoryFixture(false)
  await using view = menu(picker)
  const frame = await view.screen('Project memory')
  expect(frame).toContain('User memory')
  expect(frame).not.toMatch(/Auto-dream|Open auto-memory folder|Open team memory folder/)
  await view.press('\x1b[B', '\r')
  expect(select.mock.calls).toEqual([[join(project, 'CLAUDE.md')]])
  await view.press('\x1b')
  await waitFor(() => cancel.mock.calls.length > 0)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(writes).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(browser.openPath).not.toHaveBeenCalled()
})

test('unavailable memory timestamps keep the status empty and allow cancellation', async () => {
  const { picker, read, cancel, writes, select } = memoryFixture(true)
  read.mockRejectedValue(new Error('Invalid consolidation stamp'))
  await using view = menu(picker)
  const frame = await view.screen('Open auto-memory folder')
  expect(frame).toContain('Auto-dream: off')
  expect(frame).not.toMatch(/last ran|never/)
  await view.press('\x1b')
  await waitFor(() => cancel.mock.calls.length > 0)
  expect(read).toHaveBeenCalledTimes(1)
  expect(select).not.toHaveBeenCalled()
  expect(writes).not.toHaveBeenCalled()
})

test('the memory toggles keep a zero timestamp distinct from an unavailable one', async () => {
  const { picker, read, writes, select } = memoryFixture(true)
  await using view = menu(picker)
  await view.screen('Auto-dream: off · never')
  await view.press('\x1b[A', '\r')
  await view.screen('Auto-dream: on · never')
  await view.press('\x1b[A', '\r')
  await view.screen('Auto-memory: off')
  expect(writes.mock.calls).toEqual([
    ['userSettings', { autoDreamEnabled: true }],
    ['userSettings', { autoMemoryEnabled: false }],
  ])
  expect(read).toHaveBeenCalledTimes(1)
  expect(select).not.toHaveBeenCalled()
  expect(browser.openPath).not.toHaveBeenCalled()
})

const config = { type: 'http', scope: 'project', url: 'https://fixture.invalid/mcp' } as const
const remote = {
  name: 'fixture', config, scope: config.scope, transport: config.type, isAuthenticated: false,
  client: { name: 'fixture', type: 'needs-auth', config },
} satisfies HTTPServerInfo

test('Escape returns from an empty tool list without selecting a tool', async () => {
  const back = mock()
  const select = mock()
  await using view = menu(<MCPToolListView server={remote} onBack={back} onSelectTool={select} />)
  await view.screen('No tools available')
  await view.press('\r', '\x1b')
  await waitFor(() => back.mock.calls.length > 0)
  expect(back).toHaveBeenCalledTimes(1)
  expect(select).not.toHaveBeenCalled()
})

test('agent-only stdio offers Back without authenticating or connecting', async () => {
  const authFlow = spyOn(auth, 'performMCPOAuthFlow').mockResolvedValue(undefined)
  const cancel = mock()
  await using view = menu(<MCPAgentServerMenu agentServer={{
    name: 'local', transport: 'stdio', command: 'fixture-command', needsAuth: false, sourceAgents: ['reviewer'],
  }} onCancel={cancel} />)
  const frame = await view.screen('Command: fixture-command')
  expect(frame).toContain('Used by: reviewer')
  expect(frame).not.toContain('Authenticate')
  await view.press('\r')
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(authFlow).not.toHaveBeenCalled()
})

test('agent SSE authentication only prepares access for the next agent run', async () => {
  const authFlow = spyOn(auth, 'performMCPOAuthFlow').mockResolvedValue(undefined)
  const reconnect = mock()
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const done = mock()
  await using view = menu(<MCPAgentServerMenu agentServer={{
    name: 'fixture', transport: 'sse', url: config.url, needsAuth: true, sourceAgents: ['reviewer'],
  }} onCancel={noop} onComplete={done} />)
  await view.screen('Authenticate')
  await view.press('\r')
  expect(authFlow.mock.calls[0]?.[1]).toEqual({ type: 'sse', url: config.url })
  expect(done.mock.calls).toEqual([['Authentication successful for fixture. The server will connect when the agent runs.']])
  expect(reconnect).not.toHaveBeenCalled()
})

test.each(['agent', 'project'])('a cancelled %s authentication cannot complete or reconnect when its reply arrives late', async kind => {
  const pending = Promise.withResolvers<void>()
  const authFlow = spyOn(auth, 'performMCPOAuthFlow').mockReturnValue(pending.promise)
  const reconnect = mock(async (_name: string) => ({ client: remote.client, tools: [], commands: [] }))
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  const done = mock()
  const cancel = mock()
  await using view = menu(kind === 'agent'
    ? <MCPAgentServerMenu agentServer={{ name: 'fixture', transport: 'http', url: config.url,
        needsAuth: true, sourceAgents: ['reviewer'] }} onCancel={cancel} onComplete={done} />
    : <MCPRemoteServerMenu server={remote} serverToolsCount={0} onViewTools={noop} onCancel={cancel} onComplete={done} />)
  await view.screen('Authenticate')
  await view.press('\r')
  await view.screen('Authenticating with fixture')
  await view.press('\x1b')
  await view.screen('Authenticate')
  expect(authFlow.mock.calls[0]?.[3]?.aborted).toBe(true)
  pending.resolve()
  await Bun.sleep(0)
  expect(reconnect).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
  await view.press('\x1b')
  await waitFor(() => cancel.mock.calls.length > 0)
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('a cancelled callback cannot overwrite a new authentication attempt', async () => {
  const first = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  const authFlow = spyOn(auth, 'performMCPOAuthFlow')
    .mockReturnValue(retry.promise)
    .mockReturnValueOnce(first.promise)
  const reconnect = mock(async (_name: string) => ({ client: remote.client, tools: [], commands: [] }))
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  const done = mock()
  await using view = menu(<MCPRemoteServerMenu server={remote} serverToolsCount={0}
    onViewTools={noop} onCancel={noop} onComplete={done} />)
  await view.screen('Authenticate')
  await view.press('\r')
  await view.screen('Authenticating with fixture')
  await view.press('\x1b')
  await view.screen('Authenticate')
  await view.press('\r')
  await view.screen('Authenticating with fixture')
  expect(authFlow).toHaveBeenCalledTimes(2)
  const [original, current] = authFlow.mock.calls
  original[2]('https://old.invalid/')
  original[4]?.onWaitingForCallback?.(mock())
  first.reject(new Error('old failure'))
  await Bun.sleep(0)
  current[2]('https://new.invalid/')
  const frame = await view.screen('https://new.invalid/')
  expect(frame).not.toMatch(/old failure|old.invalid|paste the URL/)
  expect(current[3]?.aborted).toBe(false)
  expect(done).not.toHaveBeenCalled()
  retry.resolve()
  await waitFor(() => done.mock.calls.length === 1)
  expect(reconnect.mock.calls).toEqual([['fixture']])
  expect(done.mock.calls[0][0]).toContain('server still requires authentication')
})

test('named reconnect reports a missing server without invoking the connection manager', async () => {
  const reconnect = mock()
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const done = mock()
  await using view = menu(await openMcp(done, {}, 'reconnect missing name'))
  await view.screen('MCP server "missing name" not found')
  expect(reconnect).not.toHaveBeenCalled()
  expect(done.mock.calls).toEqual([['MCP server "missing name" not found']])
})

test('a named reconnect clears an earlier error before reporting the connected server', async () => {
  const pending = Promise.withResolvers<MCPServerConnection>()
  const reconnect = mock(async (_name: string) => ({ client: await pending.promise, tools: [], commands: [] }))
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const done = mock()
  await using view = menu(await openMcp(done, {}, 'reconnect missing'), [remote.client])
  await view.screen('MCP server "missing" not found')
  view.update(await openMcp(done, {}, 'reconnect fixture'))
  expect(await view.screen('Reconnecting to fixture')).not.toContain('not found')
  pending.resolve({
    name: 'fixture', config, type: 'connected', capabilities: {},
    client: new Client({ name: 'menu-fixture', version: '1' }), cleanup: async () => {},
  })
  await waitFor(() => done.mock.calls.length === 2)
  expect(reconnect.mock.calls).toEqual([['fixture']])
  expect(done.mock.calls).toEqual([['MCP server "missing" not found'], ['Successfully reconnected to fixture']])
})

test.each(['disabled', 'failed', 'pending'] as const)('named reconnect reports a %s connection as failed', async type => {
  const reconnect = mock(async (_name: string) => ({
    client: { ...remote.client, type }, tools: [], commands: [],
  }))
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const done = mock()
  await using view = menu(await openMcp(done, {}, 'reconnect fixture'), [remote.client])
  await view.screen('Error: Failed to reconnect to fixture')
  expect(reconnect.mock.calls).toEqual([['fixture']])
  expect(done.mock.calls).toEqual([['Failed to reconnect to fixture']])
})

test('a late reconnect failure cannot replace the current server result', async () => {
  const pending = Promise.withResolvers<never>()
  const reconnect = mock(async (name: string) => {
    if (name === 'old') return pending.promise
    return { client: remote.client, tools: [], commands: [] }
  })
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const done = mock()
  await using view = menu(await openMcp(done, {}, 'reconnect old'), [
    { ...remote.client, name: 'old' }, remote.client,
  ])
  await view.screen('Reconnecting to old')
  view.update(await openMcp(done, {}, 'reconnect fixture'))
  await view.screen('fixture requires authentication')
  pending.reject(new Error('old failure'))
  await Bun.sleep(0)
  expect(reconnect.mock.calls).toEqual([['old'], ['fixture']])
  expect(done.mock.calls).toEqual([['fixture requires authentication. Use /mcp to authenticate.']])
})

test('replacing the completion callback during reconnect does not issue a second request', async () => {
  const pending = Promise.withResolvers<never>()
  const reconnect = mock(() => pending.promise)
  spyOn(connections, 'useMcpReconnect').mockReturnValue(reconnect)
  const old = mock()
  const done = mock()
  await using view = menu(<>{await openMcp(old, {}, 'reconnect fixture')}<Text>Initial</Text></>, [remote.client])
  await view.screen('Reconnecting to fixture')
  view.update(<>{await openMcp(done, {}, 'reconnect fixture')}<Text>Refreshed</Text></>)
  await view.screen('Refreshed')
  pending.reject(new Error('offline'))
  await view.screen('Error: offline')
  expect(reconnect).toHaveBeenCalledTimes(1)
  expect(old).not.toHaveBeenCalled()
  expect(done.mock.calls).toEqual([['Error: offline']])
})
