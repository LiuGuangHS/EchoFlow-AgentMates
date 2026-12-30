import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { expect, test } from 'bun:test'
import { SdkControlClientTransport } from './SdkControlTransport.js'

const ping = { jsonrpc: '2.0', method: 'ping', id: 0 } as const
const result = { jsonrpc: '2.0', id: 0, result: {} } as const
const failure = { jsonrpc: '2.0', id: 0, error: { code: -32603, message: 'fixture' } } as const

test('SDK transport forwards only the matching result or error from an independent callback', async () => {
  let reply: JSONRPCMessage | undefined
  const transport = new SdkControlClientTransport('docs', async () => reply)
  const received: JSONRPCMessage[] = []
  transport.onmessage = message => received.push(message)
  await transport.start()
  try {
    await expect(transport.send(ping)).rejects.toThrow('Missing MCP response')
    for (const invalid of [
      { ...result, id: 1 }, { ...result, id: '0' }, { ...failure, id: '0' },
      { jsonrpc: '2.0', error: failure.error }, ping, { jsonrpc: '2.0', method: 'notifications/initialized' },
    ] satisfies JSONRPCMessage[]) {
      reply = invalid
      await expect(transport.send(ping)).rejects.toThrow('MCP response does not match the request')
    }
    expect(received).toEqual([])
    reply = result
    await transport.send(ping)
    reply = { ...failure, id: '0' }
    await transport.send({ ...ping, id: '0' })
    expect(received).toEqual([result, { ...failure, id: '0' }])
  } finally {
    await transport.close()
  }
})

test('SDK transport accepts empty acknowledgements for reverse results and errors without echoing them', async () => {
  const transport = new SdkControlClientTransport('docs', async () => undefined)
  const received: JSONRPCMessage[] = []
  transport.onmessage = message => received.push(message)
  await transport.start()
  try {
    await transport.send(result)
    await transport.send(failure)
    expect(received).toEqual([])
  } finally {
    await transport.close()
  }
})

test('SDK transport ignores even a mismatched callback response arriving after close', async () => {
  const reply = Promise.withResolvers<JSONRPCMessage>()
  const transport = new SdkControlClientTransport('docs', () => reply.promise)
  const received: JSONRPCMessage[] = []
  transport.onmessage = message => received.push(message)
  await transport.start()
  const pending = transport.send(ping)
  await transport.close()
  reply.resolve({ ...failure, id: '0' })
  await pending
  expect(received).toEqual([])
})
