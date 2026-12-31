import '../../preload.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { expect, mock, spyOn, test } from 'bun:test'
import * as mcp from '../services/mcp/client.js'
import * as config from '../services/mcp/config.js'
import type { PendingMCPServer } from '../services/mcp/types.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createStore } from '../state/store.js'
import { MCPTool } from '../tools/MCPTool/MCPTool.js'
import { bindHeadlessMcp, bindSdkMcp } from './headlessMcp.js'

const name = 'board'
const sdkConfig = { type: 'sdk', name } as const

function fixture(beforeRefresh?: () => Promise<void>) {
  const store = createStore(getDefaultAppState())
  const pool = bindHeadlessMcp(store)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reads = 0
  let handshakes = 0
  const io = {
    async sendMcpMessage(server: string, message: JSONRPCMessage, signal?: AbortSignal): Promise<JSONRPCMessage | undefined> {
      if (!('method' in message) || !('id' in message)) return
      if (message.method === 'initialize') {
        if (++handshakes === 1) {
          started.resolve()
          await release.promise
        }
        signal?.throwIfAborted()
        return {
          jsonrpc: '2.0', id: message.id,
          result: {
            protocolVersion: '2024-11-05', serverInfo: { name: server, version: '1' },
            capabilities: { tools: { listChanged: true }, resources: {}, prompts: { listChanged: true } },
          },
        }
      }
      if (message.method === 'tools/list') {
        const tool = { name: 'version' + (++reads), inputSchema: { type: 'object' } }
        if (reads > 1 && beforeRefresh) await beforeRefresh()
        return { jsonrpc: '2.0', id: message.id, result: { tools: [tool] } }
      }
      if (message.method === 'resources/list') {
        return { jsonrpc: '2.0', id: message.id, result: { resources: [{ name: 'file', uri: 'fixture://file' }] } }
      }
      return { jsonrpc: '2.0', id: message.id, result: { prompts: [{ name: 'lookup' }] } }
    },
  }
  const sdk = bindSdkMcp(pool, { [name]: sdkConfig }, io)
  return { store, pool, sdk, started, release, handshakes: () => handshakes }
}

test.each([
  ['updated', ['mcp__board__version2']],
  ['coalesced', ['mcp__board__version3']],
  ['failed', ['mcp__board__version1']],
  ['disabled', []],
] as const)('the next SDK turn uses the accepted list after an acknowledged change: %s', async (outcome, expected) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const f = fixture(async () => {
    started.resolve()
    await release.promise
    if (outcome === 'failed') throw new Error('tools unavailable')
  })
  const notify = () => f.sdk.receive(name, { jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  let disabled = false
  using policy = spyOn(config, 'isMcpServerDisabledForExecution').mockImplementation(() => disabled)
  try {
    f.release.resolve()
    await f.sdk.update()
    const versions = () => f.store.getState().mcp.tools.map(tool => tool.name).filter(tool => tool.startsWith('mcp__'))
    expect(versions()).toEqual(['mcp__board__version1'])
    notify()
    await started.promise
    if (outcome === 'coalesced') notify()
    const nextTurn = f.sdk.update().then(versions)
    await Bun.sleep(0)
    expect(versions()).toEqual(['mcp__board__version1'])
    if (outcome === 'disabled') {
      disabled = true
      await f.sdk.update()
    } else {
      release.resolve()
    }
    expect(await nextTurn).toEqual([...expected])
    expect(policy).toHaveBeenCalled()
  } finally {
    release.resolve()
    f.sdk.dispose()
  }
})

test('headless SDK buffers early lists and retires tools, commands and resources on disable', async () => {
  const f = fixture()
  let disabled = false
  using policy = spyOn(config, 'isMcpServerDisabledForExecution').mockImplementation(() => disabled)
  try {
    const ready = f.sdk.ensure(name)
    await f.started.promise
    expect(f.pool.getClient(name)?.type).toBe('pending')
    for (let i = 0; i < 3; i++) {
      f.sdk.receive(name, { jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    }
    f.release.resolve()
    const client = await ready
    if (client?.type !== 'connected') throw new Error('Missing SDK connection')
    await Bun.sleep(0)
    const current = f.store.getState().mcp
    expect(current.tools.map(tool => tool.name)).toEqual([
      'ListMcpResourcesTool', 'ReadMcpResourceTool', 'mcp__board__version2',
    ])
    expect(current.commands[0]).toMatchObject({ name: 'mcp__board__lookup', mcpServerName: name })
    expect(current.resources[name]?.[0]?.uri).toBe('fixture://file')
    disabled = true
    await f.sdk.update()
    expect(mcp.isMcpConnectionClosed(client)).toBe(true)
    expect(f.store.getState().mcp).toMatchObject({ clients: [{ type: 'disabled' }], tools: [], resources: {}, commands: [] })
    disabled = false
    await f.sdk.update()
    expect(f.pool.getClient(name)?.type).toBe('connected')
    expect(f.handshakes()).toBe(2)
    expect(policy).toHaveBeenCalled()
  } finally {
    f.release.resolve()
    f.sdk.dispose()
  }
})

test.each(['disabled', 'unreadable'] as const)('headless SDK releases a handshake if policy becomes %s and permits a fresh retry', async mode => {
  const f = fixture()
  try {
    const ready = f.sdk.ensure(name)
    await f.started.promise
    using policy = spyOn(config, 'isMcpServerDisabledForExecution').mockImplementationOnce(() => {
      if (mode === 'unreadable') throw new Error('Unreadable policy')
      return true
    })
    f.release.resolve()
    await ready
    expect(policy).toHaveBeenCalled()
    expect(f.pool.getClient(name)?.type).toBe(mode === 'disabled' ? 'disabled' : 'failed')
    expect(f.store.getState().mcp.tools).toEqual([])
    expect((await f.sdk.ensure(name))?.type).toBe('connected')
    expect(f.handshakes()).toBe(2)
  } finally {
    f.release.resolve()
    f.sdk.dispose()
  }
})

test('headless SDK late answer cannot replace a newer registration', async () => {
  const f = fixture()
  try {
    const pending = f.sdk.ensure(name)
    await f.started.promise
    f.sdk.retire(name)
    const newer = await f.sdk.ensure(name)
    expect(newer?.type).toBe('connected')
    f.release.resolve()
    await pending
    expect(f.pool.getClient(name)).toBe(newer)
    expect(f.handshakes()).toBe(2)
  } finally {
    f.release.resolve()
    f.sdk.dispose()
  }
})

test.each(['stale', 'disabled', 'unreadable'] as const)('headless process startup rejects a %s result before publication', mode => {
  const store = createStore(getDefaultAppState())
  const pool = bindHeadlessMcp(store)
  const pending: PendingMCPServer = {
    name, type: 'pending', config: { type: 'stdio', command: 'fixture', args: [], scope: 'dynamic' },
  }
  const cleanup = mock(async () => {})
  const result = {
    client: {
      ...pending, type: 'connected' as const, client: new Client({ name, version: '1' }),
      capabilities: {}, cleanup,
    },
    tools: [{ ...MCPTool, name: 'mcp__board__late' }], commands: [],
  }
  try {
    pool.publish({ client: pending, tools: [], commands: [] })
    using policy = spyOn(config, 'isMcpServerDisabledForExecution').mockImplementation(() => {
      if (mode === 'unreadable') throw new Error('Unreadable policy')
      return true
    })
    if (mode === 'stale') {
      expect(pool.settle({ ...pending }, result)).toBeUndefined()
      expect(pool.getClient(name)).toBe(pending)
      expect(policy).not.toHaveBeenCalled()
    } else {
      expect(pool.settle(pending, result)?.type).toBe(mode === 'disabled' ? 'disabled' : 'failed')
    }
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(store.getState().mcp.tools).toEqual([])
  } finally {
    pool.dispose()
  }
})
