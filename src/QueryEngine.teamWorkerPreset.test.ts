import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../scripts/pr/test-environment.js'
import type { QueryEngineConfig } from './QueryEngine.js'
import type { ScopedMcpServerConfig } from './services/mcp/types.js'
import { deleteEnvWithLegacy } from './shared/brandCompatibility.js'
import type { AppState } from './state/AppStateStore.js'
import type { Command } from './types/command.js'
import { createFileStateCacheWithSizeLimit } from './utils/fileStateCache.js'

const home = mkdtempSync(join(tmpdir(), 'query-session-message-'))
const originalEnv = { ...process.env }
const previousMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
Object.assign(globalThis, { MACRO: { VERSION: 'fixture', BUILD_TIME: 'fixture' } })
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(home, { CLAUDE_CODE_SIMPLE: '1', DISABLE_TELEMETRY: '1' }, originalEnv))
const queryModule = await import('./query.js')
const input = await import('./utils/processUserInput/processUserInput.js')
const storage = await import('./utils/sessionStorage.js')
const context = await import('./utils/queryContext.js')
const commands = await import('./commands.js')
const runAgent = await import('./tools/AgentTool/runAgent.js')
const { parseAgentFromJson } = await import('./tools/AgentTool/loadAgentsDir.js')
const { createUserMessage } = await import('./utils/messages.js')
const { getCwdState, setCwdState } = await import('./bootstrap/state.js')
const originalCwd = getCwdState()
const mcpConfig = await import('./services/mcp/config.js')
const mcpClient = await import('./services/mcp/client.js')
const policy = await import('./utils/settings/pluginOnlyPolicy.js')
const client = new Client({ name: 'fixture', version: '1.0.0' })
let inputOptions: Parameters<typeof input.processUserInput>[0] | undefined
let queryOptions: Parameters<typeof queryModule.query>[0] | undefined
let skillCalls = 0
let missingMcp = false
let skillName = 'review'

function skill(name: string, text: string): Command {
  return {
    type: 'prompt', name, source: 'plugin', model: 'must-not-override',
    description: 'Review', progressMessage: 'Reviewing', contentLength: text.length,
    async getPromptForCommand() {
      skillCalls++
      return [{ type: 'text', text }]
    },
  }
}

const listSkills = spyOn(commands, 'getSkillToolCommands').mockResolvedValue([
  skill('other:review', 'Wrong plugin'),
  skill('plugin:review', 'Frozen skill reference loaded'),
  skill('plugin:plan', 'Plan first'),
])
const initializeMcp = spyOn(runAgent, 'initializeAgentMcpServers')
const server = { name: 'fixture', type: 'sdk', scope: 'dynamic' } satisfies ScopedMcpServerConfig
spyOn(mcpConfig, 'getMcpConfigByName').mockImplementation(name =>
  !missingMcp && name === server.name ? server : null,
)
const connect = spyOn(mcpClient, 'connectToServer').mockResolvedValue({
  type: 'connected', name: server.name, config: server, client, capabilities: {}, cleanup: () => client.close(),
})
spyOn(mcpClient, 'fetchToolsForClient').mockResolvedValue([])
spyOn(context, 'fetchSystemPromptParts').mockResolvedValue({
  defaultSystemPrompt: [],
  userContext: { claudeMd: 'private project instructions', other: 'preserve' },
  systemContext: {},
})
spyOn(input, 'processUserInput').mockImplementation(async options => {
  inputOptions = options
  return { messages: [createUserMessage({ content: options.input })], shouldQuery: true, allowedTools: [] }
})
spyOn(storage, 'recordTranscript').mockResolvedValue(null)
spyOn(storage, 'flushSessionStorage').mockResolvedValue(undefined)
spyOn(queryModule, 'query').mockImplementation(async function* (options) {
  queryOptions = options
  throw new Error('fixture boundary')
})
const { QueryEngine } = await import('./QueryEngine.js')
const { getDefaultAppState } = await import('./state/AppStateStore.js')

function engine(skills: string[] = [skillName]) {
  let state: AppState = { ...getDefaultAppState(), agent: 'worker' }
  const agent = parseAgentFromJson('worker', {
    description: 'Approved team member', prompt: 'preset',
    skills, mcpServers: ['fixture'],
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'never execute fixture hook' }] }] },
  })
  if (!agent) throw new Error('Invalid worker fixture')
  const config: QueryEngineConfig = {
    cwd: home, tools: [], commands: [], mcpClients: [],
    agents: [agent],
    readFileCache: createFileStateCacheWithSizeLimit(),
    customSystemPrompt: 'fixture', userSpecifiedModel: 'claude-sonnet-4-5', thinkingConfig: { type: 'disabled' },
    canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
    getAppState: () => state,
    setAppState: update => { state = update(state) },
  }
  const instance = new QueryEngine(config)
  return { instance, state: () => state, nextEngine: () => new QueryEngine(config) }
}
beforeEach(() => {
  inputOptions = undefined
  queryOptions = undefined
  initializeMcp.mockClear()
  connect.mockClear()
  listSkills.mockClear()
  skillCalls = 0
  missingMcp = false
  skillName = 'review'
  process.env.ECHOFLOW_TEAM_WORKER = '1'
  process.env.ECHOFLOW_TEAM_WORKER_OMIT_CLAUDE_MD = '1'
  process.env.ECHOFLOW_TEAM_WORKER_PRESET_TYPE = 'plugin:reviewer'
  process.env.ECHOFLOW_TEAM_WORKER_PRESET_SOURCE = 'plugin'
})
afterAll(async () => {
  mock.restore()
  setCwdState(originalCwd)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  if (previousMacro) Object.defineProperty(globalThis, 'MACRO', previousMacro)
  else Reflect.deleteProperty(globalThis, 'MACRO')
  rmSync(home, { recursive: true, force: true })
  await client.close()
})
async function submit(instance: InstanceType<typeof QueryEngine>) {
  await expect(Array.fromAsync(instance.submitMessage('released task'))).rejects.toThrow('fixture boundary')
  if (!inputOptions || !queryOptions) throw new Error('Missing input or query for released task')
  return { inputOptions, queryOptions }
}
test('approved worker initializes preset only on first released headless task and preserves human model', async () => {
  const worker = engine()
  expect(initializeMcp).not.toHaveBeenCalled()
  expect(skillCalls).toBe(0)
  expect(worker.state().sessionHooks.size).toBe(0)
  const { inputOptions, queryOptions } = await submit(worker.instance)
  expect(initializeMcp).toHaveBeenCalledTimes(1)
  expect(initializeMcp.mock.calls[0]?.[0]).toMatchObject({ source: 'plugin', agentType: 'plugin:reviewer' })
  expect(connect).toHaveBeenCalledTimes(1)
  expect(connect).toHaveBeenCalledWith('fixture', server)
  expect(skillCalls).toBe(1)
  const preload = inputOptions.messages?.[0]
  if (preload?.type !== 'user') throw new Error('Missing worker skill preload')
  expect(preload.isMeta).toBe(true)
  expect(preload.message.content).toEqual([{ type: 'text', text: 'Frozen skill reference loaded' }])
  expect(queryOptions.userContext).toEqual({ other: 'preserve' })
  expect(inputOptions.context.options.mainLoopModel).toBe('claude-sonnet-4-5')
  const hooks = [...worker.state().sessionHooks.values()][0]?.hooks
  expect(hooks?.Stop).toHaveLength(1)
  expect(hooks?.SubagentStop).toBeUndefined()
  await submit(worker.nextEngine())
  expect(initializeMcp).toHaveBeenCalledTimes(1)
  expect(connect).toHaveBeenCalledTimes(1)
  expect(skillCalls).toBe(1)
})
test('an empty worker skill list skips discovery and keeps the released task first', async () => {
  const { queryOptions } = await submit(engine([]).instance)
  expect(listSkills).not.toHaveBeenCalled()
  expect(skillCalls).toBe(0)
  expect(queryOptions.messages).toHaveLength(1)
  expect(queryOptions.messages).toMatchObject([
    { type: 'user', message: { role: 'user', content: 'released task' } },
  ])
})

test('worker skill messages precede the human task in preset order with separate identities', async () => {
  const { queryOptions } = await submit(engine(['plan', 'review']).instance)
  expect(listSkills).toHaveBeenCalledTimes(1)
  expect(skillCalls).toBe(2)
  const { messages } = queryOptions
  expect(messages).toHaveLength(3)
  expect(messages).toMatchObject([
    { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Plan first' }] } },
    { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Frozen skill reference loaded' }] } },
    { type: 'user', message: { role: 'user', content: 'released task' } },
  ])
  expect(new Set(messages.map(message => message.uuid)).size).toBe(3)
})

test('ordinary headless agents retain project context and do not activate worker presets', async () => {
  deleteEnvWithLegacy(process.env, 'TEAM_WORKER')
  const normal = engine()
  const { queryOptions } = await submit(normal.instance)
  expect(initializeMcp).not.toHaveBeenCalled()
  expect(skillCalls).toBe(0)
  expect(queryOptions.userContext.claudeMd).toBe('private project instructions')
  expect(normal.state().sessionHooks.size).toBe(0)
})

test('older worker launches without preset metadata keep the --agents identity', async () => {
  deleteEnvWithLegacy(process.env, 'TEAM_WORKER_PRESET_TYPE')
  deleteEnvWithLegacy(process.env, 'TEAM_WORKER_PRESET_SOURCE')
  skillName = 'plugin:review'
  await submit(engine().instance)
  expect(initializeMcp.mock.calls[0]?.[0]).toMatchObject({ source: 'flagSettings', agentType: 'worker' })
})

test.each(['plugin', 'built-in', 'policySettings'])('approved %s presets retain their source under plugin-only policy', async source => {
  process.env.ECHOFLOW_TEAM_WORKER_PRESET_SOURCE = source
  const policyCheck = spyOn(policy, 'isRestrictedToPluginOnly').mockReturnValue(true)
  try {
    const worker = engine()
    await submit(worker.instance)
    expect(initializeMcp.mock.calls[0]?.[0].source).toBe(source)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(worker.state().sessionHooks.size).toBe(1)
  } finally {
    policyCheck.mockRestore()
  }
})

test.each(['projectSettings', 'localSettings', 'userSettings', 'flagSettings', 'bundled', 'builtin'])(
  'worker source %s cannot bypass the Agent MCP policy',
  async source => {
    process.env.ECHOFLOW_TEAM_WORKER_PRESET_SOURCE = source
    const policyCheck = spyOn(policy, 'isRestrictedToPluginOnly').mockReturnValue(true)
    try {
      const worker = engine()
      await expect(worker.instance.submitMessage('released').next()).rejects.toThrow('MCP server unavailable: fixture')
      expect(connect).not.toHaveBeenCalled()
      expect(skillCalls).toBe(0)
      expect(worker.state().sessionHooks.size).toBe(0)
      expect(queryOptions).toBeUndefined()
    } finally {
      policyCheck.mockRestore()
    }
  },
)

test('missing MCP or skill fails the released task before reaching the model', async () => {
  missingMcp = true
  await expect(engine().instance.submitMessage('released').next()).rejects.toThrow('MCP server unavailable: fixture')
  expect(queryOptions).toBeUndefined()
  expect(skillCalls).toBe(0)
  missingMcp = false
  skillName = 'missing'
  const worker = engine()
  await expect(worker.instance.submitMessage('released').next()).rejects.toThrow('skill unavailable: missing')
  expect(queryOptions).toBeUndefined()
  expect(worker.state().sessionHooks.size).toBe(0)
})
test('workers retain project instructions unless their approved preset opts out', async () => {
  process.env.ECHOFLOW_TEAM_WORKER_OMIT_CLAUDE_MD = '0'
  const { queryOptions } = await submit(engine().instance)
  expect(queryOptions.userContext.claudeMd).toBe('private project instructions')
})
