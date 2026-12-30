import { afterAll, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { streamJsonOptions, unexpectedToolCall } from './__tests__/headlessFixtures.js'
import type { Tool, ToolPermissionContext } from '../Tool.js'
import type { ConnectedMCPServer, ScopedMcpServerConfig } from '../services/mcp/types.js'
import type { QueryParams } from '../query.js'
import type { QueuedCommand } from '../types/textInputTypes.js'

const previousPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
if (!previousPlatform) throw new Error('Missing process.platform descriptor')
const home = mkdtempSync(join(tmpdir(), 'print-computer-use-refresh-'))
const originalEnv = { ...process.env }
const previousMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
Object.defineProperty(globalThis, 'MACRO', {
  configurable: true,
  writable: true,
  value: { VERSION: 'fixture', BUILD_TIME: 'fixture' },
})
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(home, {
  CLAUDE_CODE_SIMPLE: '1', ANTHROPIC_API_KEY: 'fixture-computer-use-key',
  CLAUDE_COMPUTER_USE_ENABLED: 'true',
}, originalEnv))
Object.defineProperty(process, 'platform', { ...previousPlatform, value: 'darwin' })

const mcpClient = await import('../services/mcp/client.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { MCPTool } = await import('../tools/MCPTool/MCPTool.js')
const helperBridge = await import('../utils/computerUse/cuHelperBridge.js')
const queryModule = await import('../query.js')
const { __runHeadlessStreamingForTests, canBatchWith } = await import('./print.js')
const { StructuredIO } = await import('./structuredIO.js')
const { Stream } = await import('../utils/stream.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createAssistantMessage } = await import('../utils/messages.js')
const { clearCommandQueue } = await import('../utils/messageQueueManager.js')
const { getCommands, clearCommandsCache } = await import('../commands.js')
const { getComputerUseConfigPath } = await import('../utils/computerUse/preauthorizedConfig.js')
const { invalidateComputerUseSkillGate } = await import('../utils/computerUse/skillGate.js')
const { getAgentProfile, setAgentProfile } = await import('../utils/agentProfile.js')
const { getGlobalClaudeFile } = await import('../utils/env.js')
const { SETTING_SOURCES } = await import('../utils/settings/constants.js')
const settingsCache = await import('../utils/settings/settingsCache.js')
const { getBundledSkills, clearBundledSkills, registerBundledSkill } = await import('../skills/bundledSkills.js')
const { registerComputerUseSkill } = await import('../skills/bundled/computerUse.js')
const { setIsInteractive, getIsInteractive, getInvokedSkills } = await import('../bootstrap/state.js')
const wasInteractive = getIsInteractive()
const previousProfile = getAgentProfile()
const previousGlobalFileCache = getGlobalClaudeFile.cache
const previousSettings = settingsCache.getSessionSettingsCache()
const previousSources = SETTING_SOURCES.map(source => settingsCache.getCachedSettingsForSource(source))
const previousBundledSkills = getBundledSkills()
const addedComputerUseSkill = !previousBundledSkills.some(command => command.name === 'computer-use')
if (addedComputerUseSkill) registerComputerUseSkill()
getGlobalClaudeFile.cache = new Map()
settingsCache.resetSettingsCache()
settingsCache.setSessionSettingsCache({ settings: {}, errors: [] })
settingsCache.setCachedSettingsForSource('policySettings', {})
setIsInteractive(false)
setAgentProfile('standard')

afterAll(() => {
  clearCommandQueue()
  clearCommandsCache()
  invalidateComputerUseSkillGate()
  if (addedComputerUseSkill) {
    clearBundledSkills()
    for (const command of previousBundledSkills) registerBundledSkill(command)
  }
  settingsCache.resetSettingsCache()
  if (previousSettings) settingsCache.setSessionSettingsCache(previousSettings)
  SETTING_SOURCES.forEach((source, index) => {
    const value = previousSources[index]
    if (value !== undefined) settingsCache.setCachedSettingsForSource(source, value)
  })
  getGlobalClaudeFile.cache = previousGlobalFileCache
  setAgentProfile(previousProfile)
  setIsInteractive(wasInteractive)
  Object.defineProperty(process, 'platform', previousPlatform)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  if (previousMacro) Object.defineProperty(globalThis, 'MACRO', previousMacro)
  else Reflect.deleteProperty(globalThis, 'MACRO')
  rmSync(home, { recursive: true, force: true })
})

test('explicit desktop requests do not batch with general prompts', () => {
  const normal = { mode: 'prompt', value: 'Read a file' } as const
  const explicit = { mode: 'prompt', value: 'Use Computer Use to open Calculator' } as const
  expect(canBatchWith(normal, normal)).toBe(true)
  const ultra = { ...normal, ultracode: true }
  expect(canBatchWith(ultra, normal)).toBe(false)
  expect(canBatchWith(normal, ultra)).toBe(false)
  expect(canBatchWith(ultra, ultra)).toBe(false)
  const research = { ...normal, expertise: { version: 1 as const, ids: ['research' as const] } }
  const writing = { ...normal, expertise: { version: 1 as const, ids: ['writing' as const] } }
  expect(canBatchWith(research, normal)).toBe(false)
  expect(canBatchWith(normal, research)).toBe(false)
  expect(canBatchWith(research, writing)).toBe(false)
  expect(canBatchWith(normal, explicit)).toBe(false)
  expect(canBatchWith(explicit, normal)).toBe(false)
})

test('slash commands own their SDK turn on either side of a batch boundary', () => {
  const normal = { mode: 'prompt', value: 'Read a file' } as const
  const slash = { type: 'text', text: '/audit 检查代码' } as const
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } } as const
  const commands: QueuedCommand[] = [
    { ...normal, value: slash.text },
    { ...normal, value: [slash] },
    { ...normal, value: [image, slash] },
    { ...normal, value: [{ type: 'text', text: 'context' }, slash] },
  ]
  for (const command of commands) {
    expect(canBatchWith(command, normal)).toBe(false)
    expect(canBatchWith(normal, command)).toBe(false)
    expect(canBatchWith(command, command)).toBe(false)
    expect(canBatchWith(command, { ...command, skipSlashCommands: true })).toBe(false)
  }

  const literals: QueuedCommand[] = [
    { ...normal, value: '检查代码 /audit' },
    { ...normal, value: [slash, image] },
    { ...normal, value: [slash, { type: 'text', text: 'ordinary text' }] },
    { ...normal, value: slash.text, skipSlashCommands: true },
    { ...normal, value: [slash], skipSlashCommands: true, bridgeOrigin: true },
    { ...normal, value: slash.text, isSynthetic: true },
    { ...normal, value: [slash], isSynthetic: true },
  ]
  for (const literal of literals) {
    expect(canBatchWith(literal, normal)).toBe(true)
    expect(canBatchWith(normal, literal)).toBe(true)
  }
  expect(canBatchWith(normal, { ...normal, workload: 'cron' })).toBe(false)
  expect(canBatchWith({ ...normal, isMeta: true }, normal)).toBe(false)
})

test('queued SDK blocks prepare one workflow with its context between ordinary turns', async () => {
  const { createWorkflowCommand } = await import('../tools/WorkflowTool/createWorkflowCommand.js')
  const audit = createWorkflowCommand({ name: 'audit', description: 'Check code', source: 'projectSettings', script: '' })
  if (audit.type !== 'prompt') throw new Error('Expected a workflow prompt')
  const prepare = spyOn(audit, 'getPromptForCommand')
  const context = { type: 'text', text: 'attached context' }
  const before = [{ type: 'text', text: '检查代码 /audit' }]
  const command = [context, { type: 'text', text: '/audit 检查代码' }]
  const after = [{ type: 'text', text: 'after' }]
  const queued = Promise.withResolvers<void>()
  async function* frames() {
    for (const content of [before, command, after]) {
      yield JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
    }
    queued.resolve()
  }

  const inputs: unknown[] = []
  const query = spyOn(queryModule, 'query').mockImplementation(async function* ({ messages }: QueryParams) {
    // Hold the first turn until both following SDK frames have entered the queue.
    await queued.promise
    inputs.push(messages.findLast(message => message.type === 'user')?.message.content)
    yield createAssistantMessage({ content: 'fixture completed' })
    return { reason: 'completed' }
  })
  let state = getDefaultAppState()
  const skills = getInvokedSkills()
  const previous = skills.get(':audit')
  try {
    const output = __runHeadlessStreamingForTests(
      new StructuredIO(frames()), [], [audit], [], [], unexpectedToolCall,
      {}, () => state, update => { state = update(state) }, [],
      { ...streamJsonOptions, systemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5' },
    )
    const events = await Array.fromAsync(output)
    expect(prepare.mock.calls.map(([args]) => args)).toEqual(['检查代码'])
    expect(inputs).toEqual([
      before,
      [context, {
        type: 'text',
        text: expect.stringContaining('Run the saved workflow "audit" by calling Workflow exactly once'),
      }],
      after,
    ])
    expect(events.filter(event => event.type === 'result').map(event => event.subtype))
      .toEqual(['success', 'success', 'success'])
  } finally {
    prepare.mockRestore()
    query.mockRestore()
    clearCommandQueue()
    if (previous) skills.set(':audit', previous)
    else skills.delete(':audit')
  }
})

test('headless refresh honors explicit Computer Use and keeps ordinary turns independent', async () => {
  const names = ['mcp__computer-use__js', 'mcp__computer-use__js_reset'] as const
  const readOnlyTool = (name: string): Tool => ({ ...MCPTool, name, isReadOnly: () => true })
  const nativeTools = names.map(readOnlyTool)
  const unrelated = readOnlyTool('mcp__business__lookup')
  const config: ScopedMcpServerConfig = { type: 'stdio', command: 'fixture', args: [], scope: 'dynamic' }
  const connected = (connectionConfig: ScopedMcpServerConfig): ConnectedMCPServer => ({
    name: 'computer-use', type: 'connected', config: connectionConfig,
    client: new Client({ name: 'computer-use', version: '1' }),
    capabilities: {}, cleanup: async () => {},
  })
  const helper = spyOn(helperBridge, 'resolveLaunchableCuHelperBinary').mockReturnValue('/fixture/cu-helper')
  const connect = Object.assign(
    async (name: string, connectionConfig: ScopedMcpServerConfig) => {
      expect(name).toBe('computer-use')
      return connected(connectionConfig)
    },
    { cache: mcpClient.connectToServer.cache },
  )
  const initialConnect = spyOn(mcpClient, 'connectToServer').mockImplementation(connect)
  const fetchTools = spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue(nativeTools)
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementation(async (_name, connectionConfig) => ({
    client: connected(connectionConfig), tools: nativeTools, commands: [], resources: [],
  }))
  const retire = spyOn(mcpClient, 'clearServerCache').mockResolvedValue()
  const snapshots: Array<{
    tools: string[]
    commands: string[]
    permissions: ToolPermissionContext
  }> = []
  // Keep the real QueryEngine and stop only at the model-query boundary.
  // Everything recorded here is the final context passed to query().
  const query = spyOn(queryModule, 'query').mockImplementation(async function* (params: QueryParams) {
    snapshots.push({
      tools: params.toolUseContext.options.tools.map(tool => tool.name),
      commands: params.toolUseContext.options.commands.map(command => command.name),
      permissions: params.toolUseContext.getAppState().toolPermissionContext,
    })
    yield createAssistantMessage({ content: 'fixture completed' })
    return { reason: 'completed' }
  })
  let state = getDefaultAppState()
  state = {
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysAllowRules: { cliArg: ['Read', ...names] },
      alwaysDenyRules: { session: [names[1]] },
    },
    mcp: {
      ...state.mcp,
      pluginReconnectKey: 3,
      clients: [{ name: 'business', type: 'pending', config }],
      tools: [...nativeTools, unrelated],
    },
  }
  mkdirSync(dirname(getComputerUseConfigPath()), { recursive: true })
  writeFileSync(getComputerUseConfigPath(), '{"enabled":false}')
  invalidateComputerUseSkillGate()
  clearCommandsCache()
  const commands = await getCommands(home)
  expect(commands.some(command => command.name === 'computer-use')).toBe(false)
  const input = new Stream<string>()
  const output = __runHeadlessStreamingForTests(
    new StructuredIO(input), [], commands, [...nativeTools, unrelated], [],
    async () => ({ behavior: 'allow', updatedInput: {} }),
    {}, () => state, update => { state = update(state) }, [],
    {
      ...streamJsonOptions,
      computerUse: true,
      systemPrompt: 'fixture',
      userSpecifiedModel: 'claude-sonnet-4-5',
    },
  )
  const iterator = output[Symbol.asyncIterator]()
  async function submit(text: string) {
    input.enqueue(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n')
    while (true) {
      const next = await iterator.next()
      if (next.done) throw new Error('Headless session ended before a result')
      if (next.value.type === 'result') {
        return next.value
      }
    }
  }
  async function turn(text: string) {
    const index = snapshots.length
    expect((await submit(text)).is_error).toBe(false)
    expect(snapshots).toHaveLength(index + 1)
    return snapshots[index]
  }
  try {
    const off = await turn('before enablement')
    expect(off.tools.filter(name => name.startsWith('mcp__computer-use__'))).toEqual([])
    expect(off.permissions.alwaysAllowRules.cliArg).toEqual(['Read'])
    expect(initialConnect).not.toHaveBeenCalled()

    const explicit = '打开网易云音乐并显示歌词 使用computer use'
    const blocked = await submit(explicit)
    expect(blocked).toMatchObject({
      is_error: true,
      errors: [expect.stringContaining('Enable Computer Use in Settings')],
    })
    expect(snapshots).toHaveLength(1)

    writeFileSync(getComputerUseConfigPath(), '{"enabled":true}')
    const on = await turn('after enabling Computer Use')
    expect(on.tools).toContain(names[0])
    expect(on.tools).not.toContain(names[1])
    expect(on.permissions.alwaysDenyRules.session).toEqual([names[1]])
    expect(on.permissions.alwaysAllowRules.cliArg).toEqual(['Read', ...names])
    expect(on.commands).toContain('computer-use')
    expect(initialConnect).toHaveBeenCalledTimes(1)
    expect(fetchTools).toHaveBeenCalledTimes(1)

    const native = await turn(explicit)
    expect(native.tools).toContain(names[0])
    expect(native.tools.every(name => name.startsWith('mcp__computer-use__') || name === 'AskUserQuestion')).toBe(true)

    const slash = await turn('/computer-use Open Calculator')
    expect(slash.tools).toEqual(native.tools)

    const permissions = state.toolPermissionContext
    state = { ...state, toolPermissionContext: { ...permissions, alwaysDenyRules: { session: names } } }
    expect(await submit('/computer-use Open Calculator')).toMatchObject({
      is_error: true,
      errors: [expect.stringContaining('tool permissions exclude desktop actions')],
    })
    expect(snapshots.at(-1)).toBe(slash)
    state = { ...state, toolPermissionContext: permissions }

    await turn('use the same healthy connection')
    expect(initialConnect).toHaveBeenCalledTimes(1)
    expect(reconnect).not.toHaveBeenCalled()

    // A connection whose first tools/list ran while disabled must refresh
    // its empty inventory rather than remaining permanently tool-less.
    state = { ...state, mcp: { ...state.mcp, tools: [unrelated] } }
    const refreshed = await turn('recover the prewarmed empty tool inventory')
    expect(refreshed.tools).toContain(names[0])
    expect(reconnect).toHaveBeenCalledTimes(1)

    writeFileSync(getComputerUseConfigPath(), '{"enabled":false}')
    const disabled = await turn('after disabling Computer Use')
    expect(disabled.tools.filter(name => name.startsWith('mcp__computer-use__'))).toEqual([])
    expect(disabled.commands).not.toContain('computer-use')
    expect(disabled.permissions.alwaysAllowRules.cliArg).toEqual(['Read'])
    expect(retire).toHaveBeenCalledTimes(1)
    expect(state.mcp.pluginReconnectKey).toBe(3)
    for (const snapshot of snapshots.filter(snapshot => snapshot !== native && snapshot !== slash)) expect(snapshot.tools).toContain(unrelated.name)
    expect(state.mcp.clients.map(client => client.name)).toEqual(['business'])
  } finally {
    input.done()
    await iterator.return?.()
    clearCommandQueue()
    query.mockRestore()
    retire.mockRestore()
    reconnect.mockRestore()
    fetchTools.mockRestore()
    initialConnect.mockRestore()
    helper.mockRestore()
  }
}, 15_000)
