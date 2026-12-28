import { describe, expect, mock, test } from 'bun:test'
import type { Command } from '../commands.js'
import type { Tool } from '../Tool.js'
import type { ConnectedMCPServer } from '../services/mcp/types.js'
import { disableStaleMcpReconnect, type DynamicMcpState } from './mcpReconnectState.js'

describe('disableStaleMcpReconnect', () => {
  test('closes only the stale connection and removes its state', () => {
    const cleanup = mock(async () => {})
    const staleClient: ConnectedMCPServer = {
      name: 'test-server',
      type: 'connected',
      client: {} as ConnectedMCPServer['client'],
      capabilities: {},
      config: { type: 'sse', url: 'https://old.example.com/mcp', scope: 'dynamic' },
      cleanup,
    }
    const otherClient = {
      name: 'other',
      type: 'pending' as const,
      config: { type: 'stdio' as const, command: 'other', args: [], scope: 'dynamic' as const },
    }
    const testTool = { name: 'mcp__test-server__lookup' } as Tool
    const otherTool = { name: 'mcp__other__lookup' } as Tool
    const testCommand = { name: 'mcp__test-server__prompt' } as Command
    const otherCommand = { name: 'mcp__other__prompt' } as Command

    const dynamic: DynamicMcpState = {
      clients: [staleClient, otherClient],
      tools: Object.freeze([testTool, otherTool]),
      configs: { other: otherClient.config },
    }

    const result = disableStaleMcpReconnect(
      'test-server',
      { type: 'sse', url: 'https://new.example.com/mcp', scope: 'dynamic' },
      staleClient,
      {
        clients: [staleClient, otherClient],
        tools: [testTool, otherTool],
        commands: [testCommand, otherCommand],
        resources: { 'test-server': [], other: [] },
      },
      dynamic,
    )

    expect(cleanup).toHaveBeenCalledTimes(1)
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
        { clients: [], tools: [], commands: [], resources: {} },
        { clients: [], tools: [], configs: {} },
      ).mcp.clients,
    ).toEqual([])
  })
})
