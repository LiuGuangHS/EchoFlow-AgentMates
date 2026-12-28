import '../../preload.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { getCwdState, setCwdState } from '../bootstrap/state.js'
import { FileReadTool } from '../tools/FileReadTool/FileReadTool.js'
import { startMCPServer } from './mcp.js'

async function withServer(run: (client: Client, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-cache-'))
  const cwd = getCwdState()
  const simple = process.env.CLAUDE_CODE_SIMPLE
  const client = new Client({ name: 'read-cache', version: '1' })
  // Substitute the stdio connection only. Use the SDK handshake and production request handlers.
  const [peer, transport] = InMemoryTransport.createLinkedPair()
  const connect = Server.prototype.connect
  const attach = spyOn(Server.prototype, 'connect').mockImplementation(function (this: Server) {
    return connect.call(this, transport)
  })
  try {
    process.env.CLAUDE_CODE_SIMPLE = '1'
    await startMCPServer(dir, false, false)
    await client.connect(peer)
    await run(client, dir)
  } finally {
    attach.mockRestore()
    setCwdState(cwd)
    if (simple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
    else process.env.CLAUDE_CODE_SIMPLE = simple
    await client.close()
    await transport.close()
    removeTestSandbox(dir, 'mcp-cache')
  }
}

async function read(client: Client, path: string) {
  const result = await client.callTool({ name: 'Read', arguments: { file_path: path } })
  const response = CallToolResultSchema.parse(result)
  expect(response.isError).toBeUndefined()
  const block = response.content[0]
  if (block?.type !== 'text') throw new Error('Expected an MCP text response')
  return JSON.parse(block.text)
}

test('MCP exposes Read and rejects invalid, disabled and ambiguous requests before returning any file data', () =>
  withServer(async (client, dir) => {
    const { tools } = await client.listTools()
    const reader = tools.find(tool => tool.name === 'Read')
    expect(reader?.inputSchema.required).toEqual(['file_path'])
    // A union at the root is not a valid MCP output object schema.
    expect(reader?.outputSchema).toBeUndefined()
    expect(tools.find(tool => tool.name === 'Edit')?.outputSchema?.type).toBe('object')
    await expect(client.callTool({ name: 'UnknownTool' })).rejects.toThrow(/^MCP error -32603: Tool UnknownTool not found$/)
    expect(await client.callTool({
      name: 'Read',
      arguments: { file_path: join(dir, 'missing.pdf'), pages: 'invalid' },
    })).toEqual({
      isError: true,
      content: [{
        type: 'text',
        text: 'Tool Read input is invalid: Invalid pages parameter: "invalid". Use formats like "1-5", "3", or "10-20". Pages are 1-indexed.',
      }],
    })

    const file = join(dir, 'report.txt')
    writeFileSync(file, 'summary')
    const request = { name: 'Read', arguments: { file_path: file } }
    const enabled = spyOn(FileReadTool, 'isEnabled').mockReturnValue(false)
    try {
      expect(await client.callTool(request)).toEqual({
        isError: true,
        content: [{ type: 'text', text: 'Tool Read is not enabled' }],
      })
    } finally {
      enabled.mockRestore()
    }
    // A truthy string returned by a misbehaving validator must not authorize a read or prime the cache.
    const validate = spyOn(FileReadTool, 'validateInput')
    try {
      validate.mockResolvedValueOnce({ result: 'false', message: 'invalid decision' } as never)
      expect(await client.callTool(request)).toEqual({
        isError: true,
        content: [{ type: 'text', text: 'Tool Read input is invalid: invalid decision' }],
      })
    } finally {
      validate.mockRestore()
    }
    expect(await read(client, file)).toEqual({
      type: 'text',
      file: { filePath: file, content: 'summary', numLines: 1, startLine: 1, totalLines: 1 },
    })
  }))

test('MCP keeps refreshed reads at capacity and requires a fresh read before editing an evicted file', () =>
  withServer(async (client, dir) => {
    const file = (index: number) => join(dir, index + '.txt')
    for (let i = 0; i < 100; i++) {
      writeFileSync(file(i), String(i))
      expect((await read(client, file(i))).file.content).toBe(String(i))
    }
    // Refresh file 0 at capacity. The next distinct read should displace file 1.
    const cached = { type: 'file_unchanged', file: { filePath: file(0) } }
    expect(await read(client, file(0))).toEqual(cached)
    writeFileSync(file(100), 'last')
    expect((await read(client, file(100))).file.content).toBe('last')
    expect(await read(client, file(0))).toEqual(cached)
    expect(await client.callTool({
      name: 'Edit',
      arguments: { file_path: file(1), old_string: '1', new_string: 'replacement' },
    })).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'Tool Edit input is invalid: File has not been read yet. Read it first before writing to it.' }],
    })
    expect(readFileSync(file(1), 'utf8')).toBe('1')
    expect((await read(client, file(1))).file.content).toBe('1')
  }))
