import { expect, it, spyOn } from 'bun:test'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { PassThrough } from 'node:stream'
import { runBrowserMcpStdio } from './browserMcpStdio.js'

it('stops forwarding the rest of a stdio batch after a parse failure', async () => {
  const input = new PassThrough()
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!
  const code = process.exitCode
  const signals = process.listeners('SIGTERM')
  const keys = ['ECHOFLOW_BROWSER_MCP_URL', 'ECHOFLOW_BROWSER_MCP_AUTH']
  const previous = keys.map(key => process.env[key])
  using send = spyOn(StreamableHTTPClientTransport.prototype, 'send').mockResolvedValue(undefined)
  try {
    Object.defineProperty(process, 'stdin', { configurable: true, value: input })
    process.env.ECHOFLOW_BROWSER_MCP_URL = 'http://127.0.0.1:4242/mcp'
    process.env.ECHOFLOW_BROWSER_MCP_AUTH = 'Bearer fixture'
    const running = runBrowserMcpStdio()
    const ping = JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 })
    input.end(`invalid\n${ping}\n`)
    await running
    expect(process.exitCode).toBe(1)
    expect(send).not.toHaveBeenCalled()
    expect(input.listenerCount('data')).toBe(0)
    expect(process.listeners('SIGTERM')).toEqual(signals)
  } finally {
    process.exitCode = code ?? 0
    Object.defineProperty(process, 'stdin', stdin)
    input.destroy()
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
  }
})
