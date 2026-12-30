import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod/v4'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { getAutoMemPath } from '../../memdir/paths.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { getAgentProfile, setAgentProfile } from '../../utils/agentProfile.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { MCPTool } from '../MCPTool/MCPTool.js'
import { TeamCreateTool } from '../TeamCreateTool/TeamCreateTool.js'
import { WebSearchTool } from '../WebSearchTool/WebSearchTool.js'
import { AgentTool, inputSchema } from './AgentTool.js'
import { GENERAL_PURPOSE_AGENT } from './built-in/generalPurposeAgent.js'
import { getAgentDefinitionsForProfile } from './leanAgents.js'
import type {
  AgentDefinition,
  BuiltInAgentDefinition,
  CustomAgentDefinition,
} from './loadAgentsDir.js'
import { initializeAgentMcpServers, runAgent } from './runAgent.js'

const originalProfile = getAgentProfile()
const originalConfig = process.env.CLAUDE_CONFIG_DIR
let configDir: string

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'agentmates-lean-agent-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  // The project stays the same while each test selects a fresh storage root.
  getAutoMemPath.cache.clear?.()
  resetSettingsCache()
  setAgentProfile('lean')
})

afterEach(() => {
  mock.restore()
  setAgentProfile(originalProfile)
  getAutoMemPath.cache.clear?.()
  resetSettingsCache()
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  rmSync(configDir, { recursive: true, force: true })
})

function parentContext(agents: AgentDefinition[] = []): ToolUseContext {
  const context = createToolUseContext({
    ...getDefaultAppState(),
    agentDefinitions: { activeAgents: agents, allAgents: agents },
  }, { mainLoopModel: 'sonnet' })
  return { ...context, toolUseId: 'lean-agent-fixture' }
}

describe('lean Agent contract', () => {
  const custom: CustomAgentDefinition = {
    agentType: 'custom-sentinel',
    whenToUse: 'UNSELECTED_CATALOG_SENTINEL',
    source: 'projectSettings',
    rawSystemPrompt: 'CUSTOM_PROMPT_SENTINEL',
    getSystemPrompt: () => 'CUSTOM_PROMPT_SENTINEL',
  }

  const suppliedAgent: BuiltInAgentDefinition = {
    ...GENERAL_PURPOSE_AGENT,
    getSystemPrompt: () => 'CUSTOM_PROMPT_SENTINEL',
    skills: ['UNSELECTED_SKILL_SENTINEL'],
    mcpServers: [{ fixture: { type: 'stdio', command: 'must-not-start', args: [] } }],
  }

  test('keeps schemas profile-specific across standard and lean sessions', () => {
    const input = { description: 'Inspect code', prompt: 'Find the parser.', team_name: 'fixture' }
    setAgentProfile('standard')
    expect(inputSchema().safeParse(input).success).toBe(true)
    expect(AgentTool.inputSchema.safeParse(input).success).toBe(true)
    setAgentProfile('lean')
    expect(inputSchema().safeParse(input).success).toBe(false)
    expect(AgentTool.inputSchema.safeParse(input).success).toBe(false)
    expect(inputSchema().safeParse({ ...input, team_name: undefined }).success).toBe(false)
    expect(inputSchema().safeParse({ description: 'Inspect code', prompt: 'Find the parser.', subagent_type: 'Explore', name: 'researcher', run_in_background: true }).success).toBe(true)
    expect(inputSchema().safeParse({ description: 'Inspect code', prompt: 'Find the parser.', subagent_type: 'custom' }).success).toBe(false)
    setAgentProfile('standard')
    expect(inputSchema().safeParse(input).success).toBe(true)
    expect(AgentTool.inputSchema.safeParse(input).success).toBe(true)
  })

  test('advertises only compact built-ins and preserves agent permission filters', async () => {
    const context = parentContext([custom])
    const prompt = await AgentTool.prompt({
      agents: [custom], tools: [],
      getToolPermissionContext: async () => context.getAppState().toolPermissionContext,
      allowedAgentTypes: ['Explore'],
    })
    expect(prompt).toContain('- Explore:')
    expect(prompt).not.toContain('- general-purpose:')
    expect(prompt).not.toContain('UNSELECTED_CATALOG_SENTINEL')
    expect(prompt.length).toBeLessThan(1200)
    expect(getAgentDefinitionsForProfile([custom]).map(agent => agent.agentType)).toEqual(['general-purpose', 'Explore'])
    setAgentProfile('standard')
    expect(getAgentDefinitionsForProfile([custom])).toEqual([custom])
  })

  const unsupportedControls = [
    { team_name: 'fixture-team', name: 'worker' },
    { mode: 'plan' },
    { isolation: 'worktree' },
  ] satisfies Array<Partial<z.infer<typeof AgentTool.inputSchema>>>
  test.each(unsupportedControls)('rejects unsupported spawn controls before side effects: %j', async overrides => {
    const callTool = await loadToolCaller()
    await expect(callTool(AgentTool, {
      description: 'Inspect code', prompt: 'Find the parser.', ...overrides,
    }, parentContext())).rejects.toThrow('ordinary subagents only')
  })

  test('rejects arbitrary custom agents even when they are present in the loaded catalog', async () => {
    const callTool = await loadToolCaller()
    await expect(callTool(AgentTool, {
      description: 'Inspect code', prompt: 'Find the parser.', subagent_type: custom.agentType,
    }, parentContext([custom]))).rejects.toThrow("Agent type 'custom-sentinel' not found")
  })

  test.each([false, true])('constructs a lean runtime for foreground/background=%s without custom prompt or skill preloads', async isAsync => {
    let captured: CacheSafeParams | undefined
    const stop = new Error('Captured before any provider request')
    const stream = runAgent({
      agentDefinition: suppliedAgent,
      promptMessages: [], toolUseContext: parentContext([suppliedAgent]),
      canUseTool: hasPermissionsToUseTool,
      isAsync, querySource: 'agent:builtin',
      // Even a restored override cannot replace the lean prompt.
      override: { userContext: {}, systemContext: {}, systemPrompt: asSystemPrompt(['OLD_PROMPT_SENTINEL']) },
      availableTools: [
        FileReadTool, FileWriteTool, WebSearchTool, AgentTool, TeamCreateTool,
        { ...MCPTool, name: 'mcp__fixture__read', mcpInfo: { serverName: 'fixture', toolName: 'read' } },
      ],
      onCacheSafeParams: params => { captured = params; throw stop },
    })
    await expect(stream.next()).rejects.toBe(stop)
    const prompt = JSON.stringify(captured?.systemPrompt)
    expect(prompt).toContain(`You are ${PRODUCT_NAME}, a coding assistant.`)
    expect(prompt).toContain('You are a subagent completing the assigned task')
    expect(prompt).not.toMatch(/CUSTOM_PROMPT_SENTINEL|OLD_PROMPT_SENTINEL|UNSELECTED_SKILL_SENTINEL/)
    expect(captured?.toolUseContext.options.tools.map(tool => tool.name)).toEqual(['Read', 'Write', 'WebSearch'])
    expect(captured?.toolUseContext.options.mcpClients).toEqual([])
    expect(captured?.forkContextMessages).toEqual([])
  })

  test('keeps Explore read-only at the runtime boundary', async () => {
    let captured: CacheSafeParams | undefined
    const stop = new Error('Captured before any provider request')
    const stream = runAgent({
      agentDefinition: { ...GENERAL_PURPOSE_AGENT, agentType: 'Explore' },
      promptMessages: [], toolUseContext: parentContext(),
      canUseTool: hasPermissionsToUseTool,
      isAsync: false, querySource: 'agent:builtin',
      override: { userContext: {}, systemContext: {} },
      availableTools: [FileReadTool, FileWriteTool, FileEditTool, BashTool],
      onCacheSafeParams: params => { captured = params; throw stop },
    })
    await expect(stream.next()).rejects.toBe(stop)
    expect(captured?.toolUseContext.options.tools.map(tool => tool.name).sort()).toEqual(['Bash', 'Read'])
    expect(JSON.stringify(captured?.systemPrompt)).toContain('Do not create, edit, delete')
  })

  test('does not initialize inherited or agent-specific MCP servers', async () => {
    const name = 'inherited-fixture'
    const client = new Client({ name: 'parent', version: '1' })
    const server = new Server({ name, version: '1' })
    const [parent, peer] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(peer)
      await client.connect(parent)
      const result = await initializeAgentMcpServers(suppliedAgent, [{
        name,
        type: 'connected',
        client,
        capabilities: client.getServerCapabilities() ?? {},
        config: { type: 'sdk', name, scope: 'dynamic' },
        cleanup: () => client.close(),
      }])
      try {
        expect(result.clients).toEqual([])
        expect(result.tools).toEqual([])
      } finally {
        await result.cleanup()
      }
      expect(await client.ping()).toEqual({})
    } finally {
      await Promise.all([client.close(), server.close()])
    }
  })
})
