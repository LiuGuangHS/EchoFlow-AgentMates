import { describe, expect, mock, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { ConnectedMCPServer, DisabledMCPServer } from './types.js'
import { discardConnectionAttemptIfDisabled } from './useManageMCPConnections.js'

function connectedServer(cleanup: () => Promise<void>): ConnectedMCPServer {
  return {
    name: 'test-server',
    type: 'connected',
    client: new Client({ name: 'test-client', version: '1' }),
    capabilities: {},
    config: { type: 'sse', scope: 'project', url: 'https://example.com/mcp' },
    cleanup,
  }
}

describe('discardConnectionAttemptIfDisabled', () => {
  test('closes a reconnect that resolves after the server is disabled', async () => {
    const reconnect = Promise.withResolvers<ConnectedMCPServer>()
    const cleanup = mock(async () => {})
    const updateServer = mock((_update: DisabledMCPServer) => {})

    const completion = reconnect.promise.then(client =>
      discardConnectionAttemptIfDisabled(client, true, updateServer),
    )

    reconnect.resolve(connectedServer(cleanup))

    await expect(completion).resolves.toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(updateServer).toHaveBeenCalledWith({
      name: 'test-server',
      type: 'disabled',
      config: { type: 'sse', scope: 'project', url: 'https://example.com/mcp' },
    })
  })

  test('leaves the active reconnect result untouched after re-enable', () => {
    const cleanup = mock(async () => {})
    const updateServer = mock((_update: DisabledMCPServer) => {})

    const discarded = discardConnectionAttemptIfDisabled(
      connectedServer(cleanup),
      false,
      updateServer,
    )

    expect(discarded).toBe(false)
    expect(cleanup).not.toHaveBeenCalled()
    expect(updateServer).not.toHaveBeenCalled()
  })
})
