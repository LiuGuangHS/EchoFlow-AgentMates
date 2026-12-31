import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as chromeMcp from '@ant/claude-for-chrome-mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ListPromptsRequestSchema, ListResourcesRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { CLAUDE_IN_CHROME_MCP_SERVER_NAME as chromeName } from '../../utils/claudeInChrome/common.js'
import { runCleanupFunctions } from '../../utils/cleanupRegistry.js'
import * as linked from './InProcessTransport.js'
import { SdkControlClientTransport } from './SdkControlTransport.js'
import {
  clearServerCache,
  connectToServer,
  fetchToolsForClient,
  getServerCacheKey,
  getMcpClientCacheKey,
  getMcpToolsCommandsAndResources,
  reconnectMcpServerImpl,
  setMcpConnectionClosedHandler,
  setupSdkMcpClients,
} from './client.js'
import type { ScopedMcpServerConfig } from './types.js'

const config: ScopedMcpServerConfig = {
  type: 'sse', url: 'http://127.0.0.1:1/mcp', scope: 'dynamic',
}
const name = 'lifecycle-test'
let root: string
let previousConfigDir: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-lifecycle-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
})

async function connect() {
  const result = await connectToServer(name, config)
  if (result.type !== 'connected') throw new Error(`Fixture failed: ${result.type}`)
  return result
}

afterEach(async () => {
  setMcpConnectionClosedHandler(undefined)
  await clearServerCache(name, config)
  mock.restore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await rm(root, { recursive: true, force: true })
})

describe('MCP connection ownership', () => {
  test.each(['acknowledged', 'stalled'])('a close during initialized stops the SDK handshake (%s)', async delivery => {
    const send = SdkControlClientTransport.prototype.send
    const closed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    spyOn(SdkControlClientTransport.prototype, 'send').mockImplementation(async function (
      this: SdkControlClientTransport, message,
    ) {
      await send.call(this, message)
      if ('method' in message && message.method === 'notifications/initialized') {
        await this.close()
        closed.resolve()
        if (delivery === 'stalled') await release.promise
      }
    })
    const connecting = setupSdkMcpClients({ [name]: { type: 'sdk', name } }, async (_name, message) => {
      if (!('method' in message) || message.method !== 'initialize' || !('id' in message)) return undefined
      return {
        jsonrpc: '2.0', id: message.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name, version: '1' } },
      }
    })
    try {
      await closed.promise
      const result = await Promise.race([connecting, Bun.sleep(0).then(() => undefined)])
      if (!result) throw new Error('SDK still waiting for initialized after close')
      expect(result.clients.map(({ name, type }) => ({ name, type }))).toEqual([{ name, type: 'failed' }])
      expect(result.tools).toEqual([])
    } finally {
      release.resolve()
      const result = await connecting
      for (const client of result.clients) if (client.type === 'connected') await client.cleanup()
    }
  })

  test('clearing an absent connection does not start a server', async () => {
    const open = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    await clearServerCache(name, config)
    expect(open).not.toHaveBeenCalled()
  })

  test('a remote close while finishing setup cannot return a live connection', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    spyOn(Client.prototype, 'getServerCapabilities').mockImplementation(function (this: Client) {
      queueMicrotask(() => this.onclose?.())
      return {}
    })
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    const result = await connectToServer(name, config)
    expect(result.type).toBe('failed')
    expect(closed).not.toHaveBeenCalled()
    expect(connectToServer.cache.has(getServerCacheKey(name, config))).toBe(false)
  })

  test('an old close preserves a newer connection and its tools', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const old = await connect()
    const finishClose = Promise.withResolvers<void>()
    old.client.close = async () => {
      await finishClose.promise
      old.client.onclose?.()
    }
    const closing = old.cleanup()
    connectToServer.cache.delete(getServerCacheKey(name, config))
    const newer = await connect()
    const newTools = fetchToolsForClient(newer)
    await newTools
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    finishClose.resolve()
    await closing
    expect(await connectToServer(name, config) === newer).toBe(true)
    expect(fetchToolsForClient(newer)).toBe(newTools)
    expect(closed).not.toHaveBeenCalled()
  })

  test('a clear that finishes late does not evict a new connection', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const old = await connect()
    const finishClose = Promise.withResolvers<void>()
    old.client.close = async () => {
      await finishClose.promise
      old.client.onclose?.()
    }
    const clearing = clearServerCache(name, config)
    await Bun.sleep(0)
    // Re-enable creates its own connection while the old cleanup is pending.
    const newer = await connect()
    finishClose.resolve()
    await clearing
    expect(newer === old).toBe(false)
    expect(newer.config).toMatchObject({ type: 'sse', scope: 'dynamic' })
    expect(await connectToServer(name, config) === newer).toBe(true)
  })

  test('an active unexpected close invalidates caches and identifies its client', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const active = await connect()
    await fetchToolsForClient(active)
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    active.client.onclose?.()
    expect(connectToServer.cache.has(getServerCacheKey(name, config))).toBe(false)
    expect(fetchToolsForClient.cache.has(getMcpClientCacheKey(active))).toBe(false)
    expect(closed).toHaveBeenCalledWith(name, active.client)
  })

  test('intentional cleanup does not request automatic reconnection', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const active = await connect()
    active.client.close = async () => { active.client.onclose?.() }
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    await clearServerCache(name, config)
    expect(closed).not.toHaveBeenCalled()
  })
})

const discoveryCase = 'keeps MCP prompts and resources through discovery and reconnect'

if (!feature('MCP_SKILLS')) {
  test('MCP_SKILLS with the shipped placeholder preserves connections and SDK list updates', () => {
    // Bun folds feature() at load time. Exercise the same client and hook with the flag enabled.
    const child = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install',
      '--feature=MCP_SKILLS', '--feature=TRANSCRIPT_CLASSIFIER',
      'test', '--isolate', '--preload', './preload.ts', '--timeout=20000',
      import.meta.path, join(import.meta.dir, 'useManageMCPConnections.lifecycle.test.tsx'),
      '-t', [discoveryCase, 'an active unexpected close', 'MCP list change notification cache isolation'].join('|'),
    ], {
      cwd: join(import.meta.dir, '../../..'),
      env: createSandboxedTestEnvironment(root, { ENABLE_CLAUDEAI_MCP_SERVERS: '0' }),
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  })
}

describe('in-process Chrome MCP connection ownership', () => {
  const chromeConfig: ScopedMcpServerConfig = {
    type: 'stdio', command: 'fixture-chrome', args: ['--claude-in-chrome-mcp'], scope: 'dynamic',
  }

  afterEach(async () => {
    await clearServerCache(chromeName, chromeConfig)
  })

  test('a peer closing on initialized cannot publish a dead connection or start a reconnect', async () => {
    const server = new Server({ name: 'close-on-initialized', version: '1' })
    server.oninitialized = () => { void server.close() }
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue(server)
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    try {
      const result = await connectToServer(chromeName, chromeConfig)
      expect(server.transport).toBeUndefined()
      expect(result.type).toBe('failed')
      expect(result).toMatchObject({ type: 'failed', error: expect.stringContaining('closed') })
      expect(closed).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  test(discoveryCase, async () => {
    const server = new Server({ name: 'fixture', version: '1' }, {
      capabilities: { prompts: {}, resources: {} },
    })
    let item = 'first'
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: item }] }))
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ name: item, uri: `fixture://${item}` }],
    }))
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue(server)
    const results: Awaited<ReturnType<typeof reconnectMcpServerImpl>>[] = []
    try {
      await getMcpToolsCommandsAndResources(result => results.push(result), { [chromeName]: chromeConfig })
      item = 'second'
      results.push(await reconnectMcpServerImpl(chromeName, chromeConfig))
      expect(results).toMatchObject(['first', 'second'].map(name => ({
        client: { type: 'connected' },
        commands: [{ name: `mcp__${chromeName}__${name}` }],
        resources: [{ server: chromeName, uri: `fixture://${name}` }],
      })))
      await clearServerCache(chromeName, chromeConfig)
      expect(server.transport).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  test('the bundled connect-only server reports the real handshake timeout and closes both endpoints', async () => {
    const pair = linked.createLinkedTransportPair()
    spyOn(linked, 'createLinkedTransportPair').mockReturnValue(pair)
    const previousTimeout = process.env.MCP_TIMEOUT
    process.env.MCP_TIMEOUT = '30'
    try {
      const result = await connectToServer(chromeName, chromeConfig)
      expect(result).toMatchObject({
        type: 'failed',
        error: `MCP server "${chromeName}" connection timed out after 30ms`,
      })
      for (const endpoint of pair) {
        await expect(endpoint.send({ jsonrpc: '2.0', method: 'notifications/initialized' }))
          .rejects.toThrow('Transport is closed')
      }
    } finally {
      if (previousTimeout === undefined) delete process.env.MCP_TIMEOUT
      else process.env.MCP_TIMEOUT = previousTimeout
      await pair[0].close()
    }
  })

  test('a server that fails after attaching is disconnected before the client starts', async () => {
    const server = new Server({ name: 'fixture', version: '1' })
    const open = spyOn(Client.prototype, 'connect')
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue({
      async connect(transport: Transport) {
        await server.connect(transport)
        throw new Error('chrome startup failed')
      },
    })
    try {
      const result = await connectToServer(chromeName, chromeConfig)
      expect(result).toMatchObject({ type: 'failed', error: 'chrome startup failed' })
      expect(open).not.toHaveBeenCalled()
      expect(server.transport).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  test('clearing the attempt while Chrome loads prevents a late server start', async () => {
    const server = new Server({ name: 'fixture', version: '1' })
    const start = spyOn(server, 'connect')
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue(server)

    const pending = connectToServer(chromeName, chromeConfig)
    await clearServerCache(chromeName, chromeConfig)
    expect(await pending).toMatchObject({ type: 'failed', error: 'MCP connection superseded' })
    expect(start).not.toHaveBeenCalled()
    expect(server.transport).toBeUndefined()
  })

  test('handshake failure and cache invalidation close the server only once', async () => {
    const server = new Server({ name: 'fixture', version: '1' })
    const close = spyOn(server, 'close')
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue(server)
    spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('initialize failed'))

    const result = await connectToServer(chromeName, chromeConfig)
    await clearServerCache(chromeName, chromeConfig)
    expect(result).toMatchObject({ type: 'failed', error: 'initialize failed' })
    expect(close).toHaveBeenCalledTimes(1)
    expect(server.transport).toBeUndefined()
  })

  test('shutdown releases a connect-only server still starting with implicit stdio', async () => {
    const config: ScopedMcpServerConfig = {
      command: 'fixture-chrome', args: ['--claude-in-chrome-mcp'], scope: 'dynamic',
    }
    const server = new Server({ name: 'fixture', version: '1' })
    const attached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const open = spyOn(Client.prototype, 'connect')
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue({
      async connect(transport: Transport) {
        await server.connect(transport)
        attached.resolve()
        await resume.promise
      },
    })
    const pending = connectToServer(chromeName, config)
    try {
      await attached.promise
      await runCleanupFunctions()
      const detached = server.transport === undefined
      resume.resolve()
      const result = await pending
      expect(detached).toBe(true)
      expect(result).toMatchObject({ type: 'failed', error: 'MCP connection superseded' })
      expect(open).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      await server.close()
      await clearServerCache(chromeName, config)
    }
  })

  test('shutdown and explicit cleanup share one close even if the server rejects it', async () => {
    const server = new Server({ name: 'fixture', version: '1' })
    const close = spyOn(server, 'close').mockRejectedValue(new Error('chrome close failed'))
    spyOn(chromeMcp, 'createClaudeForChromeMcpServer').mockReturnValue(server)
    const closed = mock(() => {})
    setMcpConnectionClosedHandler(closed)
    const result = await connectToServer(chromeName, chromeConfig)
    if (result.type !== 'connected') throw new Error(`Fixture failed: ${result.type}`)
    const closeClient = spyOn(result.client, 'close')

    await Promise.all([runCleanupFunctions(), result.cleanup(), clearServerCache(chromeName, chromeConfig)])
    expect(close).toHaveBeenCalledTimes(1)
    expect(closeClient).toHaveBeenCalledTimes(1)
    expect(server.transport).toBeUndefined()
    expect(result.client.transport).toBeUndefined()
    expect(closed).not.toHaveBeenCalled()
  })
})
