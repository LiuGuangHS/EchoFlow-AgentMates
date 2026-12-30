import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { SdkControlClientTransport } from './SdkControlTransport.js'
import {
  notifyMcpConnectionClosed,
  setMcpConnectionClosedHandler,
} from './client.js'

const client = {} as Client

afterEach(() => {
  setMcpConnectionClosedHandler(undefined)
})

describe('MCP connection close handler', () => {
  test('a late unsubscribe leaves the new close handler active', () => {
    const unregister = setMcpConnectionClosedHandler(mock(() => {}))
    const replacement = mock(() => {})
    const stop = setMcpConnectionClosedHandler(replacement)
    unregister()
    notifyMcpConnectionClosed('board', client)
    stop()
    notifyMcpConnectionClosed('board', client)
    expect(replacement).toHaveBeenCalledTimes(1)
  })

  test('a late control reply cannot reach a closed SDK transport', async () => {
    const pending = Promise.withResolvers<void>()
    const transport = new SdkControlClientTransport('board', async () => {
      await pending.promise
      return { jsonrpc: '2.0', id: 3, result: { tools: [] } }
    })
    const receive = mock(() => {})
    transport.onmessage = receive
    const sent = transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    await transport.close()
    pending.resolve()
    await sent
    expect(receive).not.toHaveBeenCalled()
  })

  test('notifies the registered session handler', () => {
    const handler = mock(() => {})
    setMcpConnectionClosedHandler(handler)

    notifyMcpConnectionClosed('test-server', client)

    expect(handler).toHaveBeenCalledWith('test-server', client)
  })

  test('uses the latest handler and stops notifying after unregister', () => {
    const staleHandler = mock(() => {})
    const activeHandler = mock(() => {})
    setMcpConnectionClosedHandler(staleHandler)
    setMcpConnectionClosedHandler(activeHandler)

    notifyMcpConnectionClosed('test-server', client)
    // Existing React cleanup functions return this expression directly.
    expect(setMcpConnectionClosedHandler(undefined)).toBeUndefined()
    notifyMcpConnectionClosed('test-server', client)

    expect(staleHandler).not.toHaveBeenCalled()
    expect(activeHandler).toHaveBeenCalledTimes(1)
  })
})
