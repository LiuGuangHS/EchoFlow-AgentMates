import { describe, expect, expectTypeOf, mock, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Command } from '../commands.js'
import type { ConnectedMCPServer, MCPServerConnection } from '../services/mcp/types.js'
import type { AppState } from '../state/AppStateStore.js'
import { MCPTool } from '../tools/MCPTool/MCPTool.js'
import { filterToolsByServer } from '../services/mcp/utils.js'
import { disableStaleMcpReconnect, type DynamicMcpState } from './mcpReconnectState.js'

describe('disableStaleMcpReconnect', () => {
  test('drops unprefixed SDK tools and retains a neighboring server during late cleanup', () => {
    const config = { type: 'sdk', name: 'board', scope: 'dynamic' } as const
    const client = { type: 'disabled', name: 'board', config } as const
    const sdk = { ...MCPTool, name: 'Read', mcpInfo: { serverName: 'board', toolName: 'Read' } }
    const peer = {
      ...MCPTool, name: 'mcp__board__peer__lookup',
      mcpInfo: { serverName: 'board__peer', toolName: 'lookup' },
    }
    const state = { clients: [client], tools: [sdk, peer], commands: [], resources: {}, pluginReconnectKey: 0 }
    const updated = disableStaleMcpReconnect('board', config, client, state, {
      clients: [client], tools: Object.freeze([sdk, peer]), configs: { board: config },
    })
    expect(updated.mcp.tools).toEqual([peer])
    expect(updated.dynamic.tools).toEqual([peer])
    const legacy = { ...MCPTool, name: 'mcp__board__legacy' }
    const builtin = { ...MCPTool, name: 'Read' }
    expect(filterToolsByServer([builtin, sdk, peer, legacy], new Set(['board']))).toEqual([sdk, legacy])
  })

  test('late disable never invents a dynamic registration for a process server', () => {
    const client = {
      name: 'board',
      type: 'disabled',
      config: { type: 'stdio', command: 'fixture', args: [], scope: 'user' },
    } satisfies MCPServerConnection
    const dynamic = { clients: [], tools: [], configs: {} }
    const state = { clients: [], tools: [], commands: [], resources: {}, pluginReconnectKey: 1 }
    expect(disableStaleMcpReconnect('board', client.config, client, state, dynamic).dynamic).toEqual(dynamic)
  })

  test('closes only the stale connection and removes its state', () => {
    const cleanup = mock(async () => {})
    const staleClient: ConnectedMCPServer = {
      name: 'test-server',
      type: 'connected',
      client: new Client({ name: 'test-server', version: '1' }),
      capabilities: {},
      config: { type: 'sse', url: 'https://old.example.com/mcp', scope: 'dynamic' },
      cleanup,
    }
    const otherClient = {
      name: 'other',
      type: 'pending',
      config: { type: 'stdio', command: 'other', args: [], scope: 'dynamic' },
    } satisfies MCPServerConnection
    const testTool = { ...MCPTool, name: 'mcp__test-server__lookup' }
    const otherTool = { ...MCPTool, name: 'mcp__other__lookup' }
    const testCommand = {
      type: 'prompt',
      name: 'mcp__test-server__prompt',
      description: 'Echo the prompt arguments',
      source: 'mcp',
      isMcp: true,
      progressMessage: 'running',
      contentLength: 0,
      async getPromptForCommand(args) {
        return [{ type: 'text', text: args }]
      },
    } satisfies Command
    const otherCommand = { ...testCommand, name: 'mcp__other__prompt' }

    const mcp: AppState['mcp'] = {
      clients: [staleClient, otherClient],
      tools: [testTool, otherTool],
      commands: [testCommand, otherCommand],
      resources: { 'test-server': [], other: [] },
      pluginReconnectKey: 7,
    }
    const dynamic: DynamicMcpState = {
      clients: [staleClient, otherClient],
      tools: Object.freeze([testTool, otherTool]),
      configs: { other: otherClient.config },
    }

    const result = disableStaleMcpReconnect(
      'test-server',
      { type: 'sse', url: 'https://new.example.com/mcp', scope: 'dynamic' },
      staleClient,
      mcp,
      dynamic,
    )

    expect(cleanup).toHaveBeenCalledTimes(1)
    expectTypeOf(result.mcp).toEqualTypeOf<AppState['mcp']>()
    expect(result.mcp).toEqual({
      clients: [
        {
          name: 'test-server',
          type: 'disabled',
          config: { type: 'sse', url: 'https://new.example.com/mcp', scope: 'dynamic' },
        },
        otherClient,
      ],
      tools: [otherTool],
      commands: [otherCommand],
      resources: { other: [] },
      pluginReconnectKey: 7,
    })
    expect(result.dynamic).toEqual({
      clients: [
        otherClient,
        {
          name: 'test-server',
          type: 'disabled',
          config: { type: 'sse', url: 'https://new.example.com/mcp', scope: 'dynamic' },
        },
      ],
      tools: [otherTool],
      configs: { other: otherClient.config },
    })
    expect(dynamic.tools).toEqual([testTool, otherTool])
  })

  test('does not close a non-connected stale result', () => {
    expect(
      disableStaleMcpReconnect(
        'test-server',
        { type: 'stdio', command: 'test', args: [], scope: 'dynamic' },
        {
          name: 'test-server',
          type: 'failed',
          config: { type: 'stdio', command: 'test', args: [], scope: 'dynamic' },
        },
        { clients: [], tools: [], commands: [], resources: {}, pluginReconnectKey: 0 },
        { clients: [], tools: [], configs: {} },
      ).mcp.clients,
    ).toEqual([])
  })
})
