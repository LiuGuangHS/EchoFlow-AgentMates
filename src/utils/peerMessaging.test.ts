import { feature } from 'bun:bundle'
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { createToolUseContext, loadToolCaller, permissionTool } from '../../tests/fixtures/toolUseContext.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { LocalAgentTaskState } from '../tasks/LocalAgentTask/LocalAgentTask.js'
import { getEmptyToolPermissionContext, type Tool, type ToolPermissionContext, type Tools } from '../Tool.js'
import { asAgentId } from '../types/ids.js'
import { resolveListPeersTool } from './peerMessaging.js'

test('optional discovery must be a real local tool with a working capability check', () => {
  const list = permissionTool({ name: 'ListPeers', permissionDecision: { behavior: 'ask', message: 'fixture' } })
  expect(resolveListPeersTool({ ListPeersTool: list })).toBe(list)
  expect(resolveListPeersTool({})).toBeNull()
  expect(resolveListPeersTool({ __stubMissing: true })).toBeNull()
  expect(resolveListPeersTool({ ListPeersTool: { ...list, isMcp: true } })).toBeNull()
  expect(resolveListPeersTool({ ListPeersTool: { ...list, isEnabled: () => false } })).toBeNull()
  expect(resolveListPeersTool({ ListPeersTool: { ...list, isEnabled() { throw new Error('unavailable') } } })).toBeNull()
  const incomplete = { ...list }
  Reflect.deleteProperty(incomplete, 'call')
  expect(resolveListPeersTool({ ListPeersTool: incomplete })).toBeNull()
})

if (!feature('UDS_INBOX')) {
  test('the default build drops the optional peer imports', async () => {
    for (const enabled of [false, true]) {
      const build = await Bun.build({
        entrypoints: ['peerMessaging.ts', '../tools.ts', 'api.ts', '../commands.ts']
          .map(file => join(import.meta.dir, file)),
        target: 'bun', external: ['*'], minify: { syntax: true },
        features: enabled ? ['UDS_INBOX'] : [],
      })
      const code = (await Promise.all(build.outputs.map(output => output.text()))).join('\n')
      for (const path of [
        'ListPeersTool/ListPeersTool.js', 'udsClient.js', 'bridge/peerSessions.js',
        'commands/peers/index.js', '../tools/SendMessageTool/SendMessageTool.js',
      ]) {
        expect(code.includes(path), path).toBe(enabled)
      }
    }
  })

  // Bun folds feature() when loading the module. Use one isolated tool pool
  // for the enabled build, with no real socket, bridge or account.
  test('peer discovery and delivery with UDS_INBOX enabled', () => {
    const home = mkdtempSync(join(tmpdir(), 'peer-messaging-'))
    try {
      const result = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=UDS_INBOX', 'test', '--max-concurrency=1', '--timeout=20000',
        '--isolate', '--preload', './preload.ts', import.meta.path,
      ], {
        cwd: join(import.meta.dir, '../..'),
        env: createSandboxedTestEnvironment(home, {
          ...(process.env.PATH && { PATH: process.env.PATH }),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'peer-messaging')
    }
  }, 18_000)
} else {
  const teams = process.env.ECHOFLOW_AGENT_TEAMS_ENABLED
  process.env.ECHOFLOW_AGENT_TEAMS_ENABLED = '1'
  afterAll(() => {
    if (teams === undefined) delete process.env.ECHOFLOW_AGENT_TEAMS_ENABLED
    else process.env.ECHOFLOW_AGENT_TEAMS_ENABLED = teams
  })

  const list = permissionTool({ name: 'ListPeers', permissionDecision: { behavior: 'ask', message: 'fixture' } })
  const local = mock(async (_path: string, _text: string) => {})
  const post = mock(async (_id: string, _text: string) => ({ ok: true }))
  const listing = '../tools/ListPeersTool/ListPeersTool.js'
  const uds = './udsClient.js'
  const bridge = '../bridge/peerSessions.js'
  const originals = [listing, uds, bridge].map(path => ({ path, source: { ...require(path) } }))
  afterAll(() => {
    for (const { path, source } of originals) install(path, source)
  })

  function install(path: string, source: object) {
    // Drop prior named exports, including the generated placeholder marker.
    delete require.cache[require.resolve(path)]
    mock.module(path, () => source)
  }

  function installPeers() {
    install(listing, { ListPeersTool: list })
    install(uds, { sendToUdsSocket: local })
    install(bridge, { postInterClaudeMessage: post })
  }

  installPeers()
  const { assembleToolPool, getAllBaseTools, getTools, getToolsForDefaultPreset } = await import('../tools.js')
  const { SendMessageTool: tool, sendMessageWithoutDiscovery } = await import('../tools/SendMessageTool/SendMessageTool.js')
  const { toolToAPISchema } = await import('./api.js')
  const { getToolSchemaCache } = await import('./toolSchemaCache.js')
  const { getAgentProfile, setAgentProfile } = await import('./agentProfile.js')
  const profile = getAgentProfile()
  const cache = getToolSchemaCache()
  const previousSchemas = new Map(cache)
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createTaskStateBase } = await import('../Task.js')
  const { createAssistantMessage } = await import('./messages.js')
  const { hasPermissionsToUseTool, checkRuleBasedPermissions } = await import('./permissions/permissions.js')
  const { isAutoModeAllowlistedTool } = await import('./permissions/classifierDecision.js')
  const { canDiscoverPeers, getListPeersTool } = await import('./peerMessaging.js')
  const state = await import('../bootstrap/state.js')
  const handles = await import('../bridge/replBridgeHandle.js')
  const call = await loadToolCaller()
  const permissions = getEmptyToolPermissionContext()

  afterEach(() => {
    setAgentProfile(profile)
    cache.clear()
    for (const [key, value] of previousSchemas) cache.set(key, value)
    local.mockClear()
    post.mockClear()
    installPeers()
  })

  async function expectHints(visible: boolean) {
    const tools = getTools(permissions)
    const sender = senderIn(tools)
    expect(sender).toBe(tools.includes(list) ? tool : sendMessageWithoutDiscovery)
    expect(sender.call).toBe(tool.call)
    const prompt = await sender.prompt({ tools, agents: [], getToolPermissionContext: async () => permissions })
    const schema = JSON.stringify(sender.inputSchema.toJSONSchema())
    for (const hint of ['ListPeers', 'uds:', 'bridge:']) {
      expect(prompt.includes(hint), hint).toBe(visible)
      expect(schema.includes(hint), hint).toBe(visible)
    }
    expect(canDiscoverPeers()).toBe(visible)
    expect(local).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  }

  test('the placeholder slash command is absent from the compiled command table', async () => {
    const peers = await import('../commands/peers/index.js')
    const { getCompiledInCommands } = await import('../commands.js')
    expect(peers.__stubMissing).toBe(true)
    expect(peers.default).toBeTruthy()
    expect(getCompiledInCommands().some(command => command.name === 'peers')).toBe(false)
    expect(getCompiledInCommands()).not.toContain(peers.default)
  })

  test('enabled discovery respects tool rules and follows availability after schema creation', async () => {
    using enabled = spyOn(list, 'isEnabled').mockReturnValue(true)
    expect(getListPeersTool()).toBe(list)
    enabled.mockClear()
    expect(getTools(permissions)).toContain(list)
    expect(enabled).toHaveBeenCalledTimes(1)
    expect(getToolsForDefaultPreset()).toContain('ListPeers')
    expect(enabled).toHaveBeenCalledTimes(2)
    expect(isAutoModeAllowlistedTool('ListPeers')).toBe(false)
    expect(getTools({ ...permissions, alwaysDenyRules: { session: ['ListPeers'] } })).not.toContain(list)
    await expectHints(true)
    enabled.mockReturnValue(false)
    expect(getListPeersTool()).toBeNull()
    expect(getTools(permissions)).not.toContain(list)
    await expectHints(false)
    enabled.mockReturnValue(true)
    await expectHints(true)
  })

  const denied: ToolPermissionContext = {
    ...permissions, alwaysDenyRules: { session: ['ListPeers'] },
  }

  function senderIn(tools: Tools) {
    const sender = tools.find(candidate => candidate.name === tool.name)
    if (!sender) throw new Error('Expected SendMessage in the authorized tool pool')
    return sender
  }

  async function render(tools: Tools, rules = permissions) {
    const sender = senderIn(tools)
    const options = { tools, agents: [], getToolPermissionContext: async () => rules }
    const schema = await toolToAPISchema(sender, options)
    if (!('input_schema' in schema)) throw new Error('Expected a function tool schema')
    return {
      prompt: (await sender.prompt(options)).includes('ListPeers'),
      description: schema.description?.includes('ListPeers'),
      input: JSON.stringify(schema.input_schema).includes('ListPeers'),
    }
  }

  const visible = { prompt: true, description: true, input: true }
  const hidden = { prompt: false, description: false, input: false }

  test('permission changes update both the selected tool and the session schema cache', async () => {
    const allowed = getTools(permissions)
    const restricted = getTools(denied)
    expect(allowed).toContain(list)
    expect(restricted).not.toContain(list)
    expect(await render(allowed)).toEqual(visible)
    const first = cache.get(tool.name)
    expect(first?.description).toContain('ListPeers')
    expect(await render(restricted, denied)).toEqual(hidden)
    expect(JSON.stringify(senderIn(restricted).inputSchema.toJSONSchema())).not.toContain('ListPeers')
    expect(JSON.stringify(cache.get(tool.name))).not.toContain('ListPeers')
    expect(await render(allowed)).toEqual(visible)
    const restored = cache.get(tool.name)
    expect(restored).toBeDefined()
    expect(await render(allowed)).toEqual(visible)
    expect(cache.get(tool.name)).toBe(restored)
  })

  test('each request needs the real listing tool in its final pool and current permissions', async () => {
    const { resolveAgentTools } = await import('../tools/AgentTool/agentToolUtils.js')
    const namesake: Tool = { ...list, isMcp: true }
    const allowed = assembleToolPool(permissions, [namesake])
    expect(allowed).toContain(list)
    expect(allowed).not.toContain(namesake)
    const { resolvedTools: agent } = resolveAgentTools({ source: 'built-in', tools: [tool.name] }, allowed)
    expect(agent).toEqual([tool])
    expect(await Promise.all([
      render(allowed), render(agent), render([...agent, namesake]), render(allowed, denied),
    ])).toEqual([visible, hidden, hidden, hidden])
    expect(await render([...agent, { ...list }])).toEqual(hidden)
    expect(await render([namesake, ...allowed])).toEqual(hidden)
    expect(await render([{ ...namesake, name: 'Other', aliases: ['ListPeers'] }, ...allowed])).toEqual(hidden)
    expect(await render(allowed)).toEqual(visible)
  })

  test.each(['narrower agent', 'revoked permission', 'replaced export', 'disabled transport'])(
    'keyword search checks the current peer capability on a warm cache: %s',
    async change => {
      const { ToolSearchTool, clearToolSearchDescriptionCache } = await import('../tools/ToolSearchTool/ToolSearchTool.js')
      const search = async (tools: Tools, rules: ToolPermissionContext) => {
        const context = createToolUseContext({ ...getDefaultAppState(), toolPermissionContext: rules }, { tools })
        const { data } = await ToolSearchTool.call({ query: '+cross-session', max_results: 5 }, context)
        return data.matches
      }
      const pool = [tool, list]
      try {
        expect(await search(pool, permissions)).toEqual([tool.name])
        if (change === 'replaced export') install(listing, { ListPeersTool: { ...list } })
        if (change === 'disabled transport') install(bridge, { __stubMissing: true })
        const tools = change === 'narrower agent' ? [tool] : pool
        expect(await search(tools, change === 'revoked permission' ? denied : permissions)).toEqual([])
        installPeers()
        expect(await search(pool, permissions)).toEqual([tool.name])
      } finally {
        clearToolSearchDescriptionCache()
      }
    },
  )

  test('a retained pool created without discovery cannot gain peer hints on re-enable', async () => {
    using enabled = spyOn(list, 'isEnabled').mockReturnValue(false)
    const restricted = getTools(permissions)
    expect(restricted).not.toContain(list)
    enabled.mockReturnValue(true)
    expect(await render(restricted)).toEqual(hidden)
    expect(JSON.stringify(senderIn(restricted).inputSchema.toJSONSchema())).not.toContain('ListPeers')
    expect(await render(getTools(permissions))).toEqual(visible)
  })

  test('the provider sees one current capability decision for description and parameters', async () => {
    const { buildAzureOpenAITools } = await import('../services/api/azureOpenAI.js')
    using enabled = spyOn(list, 'isEnabled').mockReturnValue(true)
    const tools = getTools(permissions).filter(candidate => candidate === tool || candidate === list)
    const readRules = mock(async () => {
      enabled.mockReturnValue(false)
      return permissions
    })
    const result = await buildAzureOpenAITools({ tools, agents: [], getToolPermissionContext: readRules })
    expect(readRules).toHaveBeenCalledTimes(1)
    const sender = result.find(candidate => candidate.name === tool.name)
    expect(sender).toBeDefined()
    expect(JSON.stringify(sender)).not.toContain('ListPeers')
    enabled.mockReturnValue(true)
    const restored = await buildAzureOpenAITools({ tools, agents: [], getToolPermissionContext: async () => permissions })
    const current = restored.find(candidate => candidate.name === tool.name)
    expect(current?.description).toContain('ListPeers')
    expect(JSON.stringify(current?.parameters)).toContain('ListPeers')
  })

  test.each([
    { kind: 'built-in', isMcp: false },
    { kind: 'MCP', isMcp: true },
  ])('a same-name $kind replacement keeps its own description and schema', async ({ isMcp }) => {
    const tools = getTools(permissions)
    const replacement = { ...list, name: tool.name, isMcp, prompt: mock(async () => 'replacement') }
    expect(await render(tools)).toEqual(visible)
    const schema = await toolToAPISchema(replacement, {
      tools: [replacement], agents: [], getToolPermissionContext: async () => permissions,
    })
    expect(schema).toMatchObject({ description: 'replacement' })
    expect(JSON.stringify(schema)).not.toContain('ListPeers')
    expect(await render(tools)).toEqual(visible)
  })

  test('disabling a capability invalidates warm peer hints, including on retained tool arrays', async () => {
    using enabled = spyOn(list, 'isEnabled').mockReturnValue(true)
    const tools = getTools(permissions)
    expect(await render(tools)).toEqual(visible)
    enabled.mockReturnValue(false)
    expect(await render(tools)).toEqual(hidden)
    enabled.mockReturnValue(true)
    expect(await render(tools)).toEqual(visible)
    install(bridge, { __stubMissing: true, postInterClaudeMessage: post })
    expect(await render(tools)).toEqual(hidden)
    installPeers()
    expect(await render(tools)).toEqual(visible)
    setAgentProfile('lean')
    expect(await render(getTools(permissions))).toEqual(hidden)
    expect(cache.get(tool.name)?.description).toContain('ordinary subagent')
    setAgentProfile('standard')
    expect(await render(tools)).toEqual(visible)
  })

  test.each([
    { name: 'missing', source: {} },
    { name: 'marked', source: { __stubMissing: true, ListPeersTool: list } },
    { name: 'malformed', source: { ListPeersTool: { ...list, call: false } } },
    { name: 'wrong tool', source: { ListPeersTool: { ...list, name: 'Other' } } },
    { name: 'MCP namesake', source: { ListPeersTool: { ...list, isMcp: true } } },
    { name: 'no permission check', source: { ListPeersTool: { ...list, checkPermissions: undefined } } },
    { name: 'no schema', source: { ListPeersTool: { ...list, inputSchema: undefined } } },
    { name: 'no prompt', source: { ListPeersTool: { ...list, prompt: undefined } } },
    { name: 'no probe', source: { ListPeersTool: { ...list, isEnabled: undefined } } },
    { name: 'failed probe', source: { ListPeersTool: { ...list, isEnabled() { throw new Error('offline') } } } },
  ])('discovery rejects invalid exports ($name)', async ({ source }) => {
    install(listing, source)
    expect(getListPeersTool()).toBeNull()
    expect(getAllBaseTools().some(candidate => candidate.name === 'ListPeers' || candidate.name === 'Other')).toBe(false)
    expect(getToolsForDefaultPreset()).not.toContain('ListPeers')
    expect(getTools(permissions)).not.toContain(list)
    await expectHints(false)
  })

  test('local-only delivery keeps the listing tool without promising both transports', async () => {
    install(bridge, {})
    expect(getTools(permissions)).toContain(list)
    expect(tool.requiresUserInteraction?.()).toBe(false)
    await expectHints(false)
    const input = { to: 'uds:worker', message: 'Status?' }
    expect((await call(tool, input, registered(input.to))).data).toMatchObject({ success: true })
    expect(local.mock.calls).toEqual([['worker', input.message]])
  })

  test('a bridge-only build keeps consent without advertising a local sender', async () => {
    install(uds, {})
    expect(tool.requiresUserInteraction?.()).toBe(true)
    await expectHints(false)
  })

  const agentId = asAgentId('a0123456789abcdef')
  function registered(name: string) {
    const task: LocalAgentTaskState = {
      ...createTaskStateBase(agentId, 'local_agent', 'Registered agent'),
      type: 'local_agent', status: 'running', agentId, agentType: 'general-purpose',
      prompt: 'Inspect the fixture', retrieved: false, lastReportedToolCount: 0,
      lastReportedTokenCount: 0, isBackgrounded: true, pendingMessages: [], retain: false, diskLoaded: false,
    }
    return createToolUseContext({
      ...getDefaultAppState(),
      agentNameRegistry: new Map([[name, agentId]]),
      tasks: { [agentId]: task },
    }, { tools: [tool] })
  }

  test.each(['uds:', 'bridge:  ', 'uds:worker@team'])('rejects invalid address %s throughout delivery', async to => {
    const context = registered(to)
    const input = { to, message: 'Status?' }
    expect(await tool.validateInput?.(input, context)).toMatchObject({ result: false })
    expect(await tool.checkPermissions(input, context)).toMatchObject({ behavior: 'deny' })
    expect((await call(tool, input, context)).data.success).toBe(false)
    expect(context.getAppState().tasks[agentId]).toMatchObject({ pendingMessages: [] })
    expect(local).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  test.each(['uds:worker', '/tmp/worker.sock'])('the local address %s wins over a registered name', async to => {
    const context = registered(to)
    const input = { to, message: 'Status?' }
    expect(await tool.validateInput?.(input, context)).toEqual({ result: true })
    expect(await tool.checkPermissions(input, context)).toMatchObject({ behavior: 'allow' })
    expect((await call(tool, input, context)).data).toMatchObject({ success: true })
    expect(local.mock.calls).toEqual([[to === 'uds:worker' ? 'worker' : to, input.message]])
    install(uds, { __stubMissing: true, sendToUdsSocket: local })
    expect((await call(tool, input, context)).data).toMatchObject({
      success: false, message: expect.stringContaining('unavailable'),
    })
    expect(local).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalled()
    expect(context.getAppState().tasks[agentId]).toMatchObject({ pendingMessages: [] })
  })

  test('a registered bridge name still requires approval and a live connection at delivery', async () => {
    const input = { to: 'bridge:reviewer', message: 'Review the parser.' }
    const context = registered(input.to)
    const block = { type: 'tool_use', id: 'send', name: tool.name, input, caller: { type: 'direct' } } as const
    const parent = createAssistantMessage({ content: [block] })
    function setPermissions(overrides: Partial<ToolPermissionContext>) {
      context.setAppState(previous => ({
        ...previous, toolPermissionContext: { ...permissions, ...overrides },
      }))
    }
    using active = spyOn(state, 'isReplBridgeActive').mockReturnValue(true)
    using handle = spyOn(handles, 'getReplBridgeHandle').mockReturnValue({
      bridgeSessionId: 'fixture', environmentId: 'fixture', sessionIngressUrl: '',
      writeMessages: mock(), writeSdkMessages: mock(), sendControlRequest: mock(),
      sendControlResponse: mock(), sendControlCancelRequest: mock(), sendResult: mock(),
      teardown: mock(async () => {}),
    })
    expect(await tool.validateInput?.(input, context)).toEqual({ result: true })
    const structured = tool.inputSchema.parse({ to: input.to, message: { type: 'shutdown_request' } })
    expect((await call(tool, structured, context)).data).toMatchObject({ success: false })
    for (const mode of ['default', 'auto', 'bypassPermissions', 'plan'] as const) {
      setPermissions({ mode, isBypassPermissionsModeAvailable: true })
      const behavior = mode === 'default' || mode === 'auto' ? 'ask' : 'deny'
      expect(await hasPermissionsToUseTool(tool, input, context, parent, 'send')).toMatchObject({
        behavior, decisionReason: { type: 'safetyCheck', classifierApprovable: false },
      })
      expect(await checkRuleBasedPermissions(tool, input, context)).toMatchObject({ behavior })
      if (behavior === 'deny') expect((await call(tool, input, context)).data.success).toBe(false)
    }
    setPermissions({ mode: 'dontAsk' })
    expect(await hasPermissionsToUseTool(tool, input, context, parent, 'send')).toMatchObject({
      behavior: 'deny', decisionReason: { type: 'mode', mode: 'dontAsk' },
    })
    expect((await call(tool, input, context)).data.success).toBe(false)
    setPermissions({ mode: 'auto', alwaysAskRules: { session: [tool.name] } })
    expect(await hasPermissionsToUseTool(tool, input, context, parent, 'send')).toMatchObject({ behavior: 'ask' })
    setPermissions({ alwaysAllowRules: { session: [tool.name] } })
    expect(await hasPermissionsToUseTool(tool, input, context, parent, 'send')).toMatchObject({
      behavior: 'ask', decisionReason: { type: 'safetyCheck', classifierApprovable: false },
    })
    setPermissions({ alwaysDenyRules: { session: [tool.name] } })
    expect(await hasPermissionsToUseTool(tool, input, context, parent, 'send')).toMatchObject({
      behavior: 'deny', decisionReason: { type: 'rule' },
    })
    setPermissions({ shouldAvoidPermissionPrompts: true })
    expect((await call(tool, input, context)).data.success).toBe(false)
    setPermissions({})
    active.mockReturnValue(false)
    expect(await tool.checkPermissions(input, context)).toMatchObject({ behavior: 'deny' })
    expect((await call(tool, input, context)).data.success).toBe(false)
    active.mockReturnValue(true)
    handle.mockReturnValueOnce(null)
    expect((await call(tool, input, context)).data.success).toBe(false)
    expect(post).not.toHaveBeenCalled()
    const { runToolUse } = await import('../services/tools/toolExecution.js')
    const ask = mock<CanUseToolFn>(async (sender, args, ctx, message, id) => {
      const check = await hasPermissionsToUseTool(sender, args, ctx, message, id)
      if (check.behavior !== 'ask') return check
      if (message === parent) {
        return { behavior: 'deny', message: 'Declined', decisionReason: { type: 'other', reason: 'Declined' } }
      }
      return { behavior: 'allow', updatedInput: args }
    })
    const denied = await Array.fromAsync(runToolUse(block, parent, ask, context))
    expect(denied.at(-1)?.message).toMatchObject({
      message: { content: [{ is_error: true, content: 'Declined' }] },
    })
    expect(post).not.toHaveBeenCalled()
    const approved = { ...block, id: 'approved' }
    await Array.fromAsync(runToolUse(approved, createAssistantMessage({ content: [approved] }), ask, context))
    expect(ask).toHaveBeenCalledTimes(2)
    expect(post.mock.calls).toEqual([['reviewer', input.message]])
    install(bridge, {})
    expect((await call(tool, input, context)).data).toMatchObject({
      success: false, message: expect.stringContaining('unavailable'),
    })
    expect(post).toHaveBeenCalledTimes(1)
    expect(local).not.toHaveBeenCalled()
    expect(context.getAppState().tasks[agentId]).toMatchObject({ pendingMessages: [] })
  })
}
