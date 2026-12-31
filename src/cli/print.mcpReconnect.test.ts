import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { z } from 'zod/v4'
import type { Command } from '../commands.js'
import type { SDKControlResponse, StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import type { Tool } from '../Tool.js'
import { MCPTool } from '../tools/MCPTool/MCPTool.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
  McpSdkServerConfig,
  ScopedMcpServerConfig,
} from '../services/mcp/types.js'
import { Stream } from '../utils/stream.js'
import { StructuredIO } from './structuredIO.js'
import { streamJsonOptions } from './__tests__/headlessFixtures.js'

const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY
process.env.ANTHROPIC_API_KEY = 'test-key'

const mcpClient = { ...await import('../services/mcp/client.js') }
const mcpConfig = { ...await import('../services/mcp/config.js') }
const configUtils = { ...await import('../utils/config.js') }
const contextModule = { ...await import('../commands/context/context-noninteractive.js') }
mock.module('../commands/context/context-noninteractive.js', () => ({
  ...contextModule,
  collectContextData: async ({ options }: { options: { tools: Tool[] } }) => ({ toolNames: options.tools.map(tool => tool.name) }),
}))

let isDisabled = false
let sdkSetupEnabled = false
let resolveSdkSetup: (() => void) | undefined
const sdkCleanup = mock(async () => {})
let hasConfig = true
let externallyAddedConfig = false
type ReconnectResult = Awaited<ReturnType<typeof mcpClient.reconnectMcpServerImpl>>
let resolveReconnect: ((result: ReconnectResult) => void) | undefined
const cleanup = mock(async () => {})
const clearServerCache = mock(async () => {})
const serverConfig = {
  type: 'sse',
  url: 'https://example.com/mcp',
  scope: 'user',
} satisfies ScopedMcpServerConfig
const sdkConfig = { type: 'sdk', name: 'test-server' } satisfies McpSdkServerConfig

function promptCommand(name: string): Command {
  return {
    type: 'prompt',
    name,
    description: 'Echo the prompt arguments',
    source: 'mcp',
    isMcp: true,
    progressMessage: 'running',
    contentLength: 0,
    async getPromptForCommand(args) {
      return [{ type: 'text', text: args }]
    },
  }
}

function reconnectResult(
  client: MCPServerConnection = connectedClient(),
  withAssets = false,
): ReconnectResult {
  return {
    client,
    tools: withAssets ? [{ ...MCPTool, name: 'mcp__test-server__lookup' }] : [],
    commands: withAssets
      ? [promptCommand('mcp__test-server__prompt')]
      : [],
    resources: withAssets
      ? [{
          server: 'test-server',
          uri: 'test://resource',
          name: 'resource',
        }]
      : [],
  }
}

function connectedClient(): ConnectedMCPServer {
  return {
    name: 'test-server',
    type: 'connected',
    client: new Client({ name: 'test-server', version: '1' }),
    capabilities: {},
    config: serverConfig,
    cleanup,
  }
}

function failedClient(): MCPServerConnection {
  return {
    name: 'test-server',
    type: 'failed',
    config: serverConfig,
    error: 'reconnect failed',
  }
}

mock.module('../services/mcp/client.js', () => ({
  ...mcpClient,
  reconnectMcpServerImpl: () =>
    new Promise<ReconnectResult>(resolve => {
      resolveReconnect = resolve
    }),
  clearServerCache,
  setupSdkMcpClients: async (): ReturnType<typeof mcpClient.setupSdkMcpClients> => {
    await new Promise<void>(resolve => { resolveSdkSetup = resolve })
    return {
      clients: [{
        ...connectedClient(),
        config: { ...sdkConfig, scope: 'dynamic' },
        cleanup: sdkCleanup,
      }],
      tools: [{
        ...MCPTool,
        name: 'unprefixed-sdk-tool',
        mcpInfo: { serverName: 'test-server', toolName: 'sdk' },
      }],
    }
  },
}))

mock.module('../services/mcp/config.js', () => ({
  ...mcpConfig,
  getMcpConfigByName: () => hasConfig ? serverConfig : null,
  isMcpServerDisabled: () => isDisabled,
  isMcpServerDisabledForExecution: () => isDisabled,
  setMcpServerEnabled: (_name: string, enabled: boolean) => {
    isDisabled = !enabled
  },
}))

mock.module('../utils/config.js', () => ({
  ...configUtils,
  refreshGlobalConfigFromDisk: () => {
    if (externallyAddedConfig) hasConfig = true
    return externallyAddedConfig
  },
}))

const { __runHeadlessStreamingForTests } = await import('./print.js')

function startHeadless(input: Stream<string>, initialClient?: MCPServerConnection, initialTools: Tool[] = []) {
  const io = new StructuredIO(input)
  let state = getDefaultAppState()
  state = {
    ...state,
    mcp: {
      ...state.mcp,
      pluginReconnectKey: 11,
      clients: [
        initialClient ?? {
          name: 'test-server',
          type: 'disabled',
          config: serverConfig,
        },
        {
          name: 'other-server',
          type: 'pending',
          config: { type: 'stdio', command: 'other', args: [], scope: 'dynamic' },
        },
      ],
      tools: [{ ...MCPTool, name: 'mcp__test-server__old', isReadOnly: () => true }],
      commands: [promptCommand('mcp__test-server__old')],
      resources: { 'test-server': [] },
    },
  }
  const output = __runHeadlessStreamingForTests(
    io,
    [],
    [],
    initialTools,
    [],
    async () => { throw new Error('MCP controls must not invoke tools') },
    sdkSetupEnabled ? { 'test-server': sdkConfig } : {},
    () => state,
    update => {
      state = update(state)
    },
    [],
    streamJsonOptions,
  )
  return { io, output, getState: () => state, setState: (next: typeof state) => { state = next } }
}

async function nextControlResponse(output: AsyncIterable<StdoutMessage>) {
  for await (const message of output) {
    if (message.type === 'control_response') return message
  }
  throw new Error('Missing control response')
}

afterEach(() => {
  hasConfig = true
  externallyAddedConfig = false
  isDisabled = false
  sdkSetupEnabled = false
  resolveSdkSetup = undefined
  sdkCleanup.mockClear()
  resolveReconnect = undefined
  clearServerCache.mockClear()
  cleanup.mockClear()
})

afterAll(() => {
  mock.module('../services/mcp/client.js', () => mcpClient)
  mock.module('../services/mcp/config.js', () => mcpConfig)
  mock.module('../utils/config.js', () => configUtils)
  mock.module('../commands/context/context-noninteractive.js', () => contextModule)
  if (originalAnthropicApiKey === undefined) {
    delete process.env.ANTHROPIC_API_KEY
  } else {
    process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey
  }
})

describe('headless MCP reconnect races', () => {
  test('mcp_clear_auth reports failure without reconnecting and accepts a successful retry', async () => {
    const auth = await import('../services/mcp/auth.js')
    const client = await import('../services/mcp/client.js')
    using revoke = spyOn(auth, 'revokeServerTokens').mockResolvedValueOnce(false).mockResolvedValue(true)
    using reconnect = spyOn(client, 'reconnectMcpServerImpl').mockResolvedValue(reconnectResult(connectedClient(), true))
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input, connectedClient())
    const next = await controlReader(output)
    const original = getState().mcp
    const request = { subtype: 'mcp_clear_auth', serverName: 'test-server' }
    try {
      enqueueControl(input, 'clear', request)
      expect(await next()).toMatchObject({
        response: {
          request_id: 'clear', subtype: 'error',
          error: 'Could not clear authentication for test-server.',
        },
      })
      expect(revoke).toHaveBeenCalledWith('test-server', serverConfig)
      expect(reconnect).not.toHaveBeenCalled()
      expect(getState().mcp).toBe(original)

      enqueueControl(input, 'retry', request)
      expect(await next()).toMatchObject({ response: { request_id: 'retry', subtype: 'success' } })
      expect(revoke).toHaveBeenCalledTimes(2)
      expect(reconnect).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledWith('test-server', serverConfig)
      expect(getState().mcp.tools.map(tool => tool.name)).toEqual(['mcp__test-server__lookup'])
    } finally {
      input.done()
    }
  })

  test('mcp_status reports both legacy and explicit stdio without exposing the environment', async () => {
    const input = new Stream<string>()
    const { output } = startHeadless(input, {
      name: 'legacy',
      type: 'pending',
      config: {
        command: 'legacy',
        args: ['--stdio'],
        scope: 'project',
        env: { FIXTURE: 'private' },
      },
    })
    try {
      enqueueControl(input, 'stdio-status', { subtype: 'mcp_status' })
      const status = await nextControlResponse(output)
      expect(status).toHaveProperty('response.response.mcpServers.0.config', {
        type: 'stdio', command: 'legacy', args: ['--stdio'],
      })
      expect(status).toHaveProperty('response.response.mcpServers.1.config', {
        type: 'stdio', command: 'other', args: [],
      })
    } finally {
      input.done()
    }
  })

  test('mcp_status keeps IDE config private even with leftover stdio fields', async () => {
    const input = new Stream<string>()
    const ide = {
      type: 'ws-ide',
      url: 'ws://localhost',
      ideName: 'fixture',
      scope: 'local',
    } satisfies ScopedMcpServerConfig
    const config = { ...ide, command: 'previous-command', args: ['--stdio'] }
    const { output } = startHeadless(input, { name: 'ide', type: 'pending', config })
    try {
      enqueueControl(input, 'ide-status', { subtype: 'mcp_status' })
      const status = await nextControlResponse(output)
      expect(status).toHaveProperty('response.response.mcpServers.0.name', 'ide')
      expect(status).toHaveProperty('response.response.mcpServers.0.config', undefined)
    } finally {
      input.done()
    }
  })

  test('reconnect sees a config added externally after this CLI started', async () => {
    hasConfig = false
    externallyAddedConfig = true
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input, {
      name: 'unrelated-server',
      type: 'pending',
      config: { type: 'stdio', command: 'unrelated', args: [], scope: 'project' },
    })
    input.enqueue(`${JSON.stringify({
      type: 'control_request',
      request_id: 'external-config',
      request: { subtype: 'mcp_reconnect', serverName: 'test-server' },
    })}\n`)
    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(connectedClient(), true))
    await expect(nextControlResponse(output)).resolves.toMatchObject({
      response: { request_id: 'external-config', subtype: 'success' },
    })
    expect(getState().mcp.tools.some(tool => tool.name === 'mcp__test-server__lookup')).toBe(true)
    input.done()
  })

  test('keeps a server disabled when reconnect resolves after disable', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'reconnect-1',
        request: { subtype: 'mcp_reconnect', serverName: 'test-server' },
      })}\n`,
    )

    await Bun.sleep(0)
    isDisabled = true
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'reconnect-1', subtype: 'success' },
    })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(clearServerCache).not.toHaveBeenCalled()
    expect(getState().mcp.pluginReconnectKey).toBe(11)
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test('keeps a server disabled when enable reconnect loses to disable', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'toggle-1',
        request: {
          subtype: 'mcp_toggle',
          serverName: 'test-server',
          enabled: true,
        },
      })}\n`,
    )

    await Bun.sleep(0)
    isDisabled = true
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'toggle-1', subtype: 'success' },
    })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(clearServerCache).not.toHaveBeenCalled()
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'missing-reconnect'],
    ['mcp_toggle', 'missing-toggle'],
  ] as const)('rejects %s when the server config is missing', async (subtype, requestId) => {
    hasConfig = false
    const input = new Stream<string>()
    const { output } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'missing-server' }
          : { subtype, serverName: 'missing-server', enabled: false },
      })}\n`,
    )

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: {
        request_id: requestId,
        subtype: 'error',
        error: 'Server not found: missing-server',
      },
    })
    input.done()
  })

  test('disables and clears a connected server', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input, connectedClient())
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'toggle-disable',
        request: {
          subtype: 'mcp_toggle',
          serverName: 'test-server',
          enabled: false,
        },
      })}\n`,
    )

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'toggle-disable', subtype: 'success' },
    })
    expect(clearServerCache).toHaveBeenCalledWith('test-server', serverConfig)
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'reconnect-success'],
    ['mcp_toggle', 'toggle-success'],
  ] as const)('stores a successful %s result', async (subtype, requestId) => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`,
    )

    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: requestId, subtype: 'success' },
    })
    expect(getState().mcp.clients[0]?.type).toBe('connected')
    expect(getState().mcp.pluginReconnectKey).toBe(11)
    expect(getState().mcp.tools).toHaveLength(1)
    expect(getState().mcp.commands).toHaveLength(1)
    expect(getState().mcp.resources['test-server']).toHaveLength(1)
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'reconnect-failed'],
    ['mcp_toggle', 'toggle-failed'],
  ] as const)('reports a failed %s result', async (subtype, requestId) => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`,
    )

    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(failedClient()))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: {
        request_id: requestId,
        subtype: 'error',
        error: 'reconnect failed',
      },
    })
    expect(getState().mcp.clients[0]?.type).toBe('failed')
    expect(getState().mcp.pluginReconnectKey).toBe(11)
    input.done()
  })
})

test.each(['mcp_reconnect', 'mcp_toggle'] as const)(
  'preserves a later enable while stale %s cleanup is pending',
  async subtype => {
    let finishCleanup!: () => void
    const cleanupFinished = new Promise<void>(resolve => { finishCleanup = resolve })
    cleanup.mockImplementationOnce(() => cleanupFinished)
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    const nextResponse = await controlReader(output)
    try {
      input.enqueue(`${JSON.stringify({
        type: 'control_request',
        request_id: 'old-reconnect',
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`)
      await Bun.sleep(0)
      isDisabled = true
      resolveReconnect?.(reconnectResult())
      // Cleanup may wait on transport shutdown. It must not postpone the
      // disabled state write into a future enable operation.
      const response = nextResponse()
      const responded = await Promise.race([
        response.then(() => true),
        Bun.sleep(100).then(() => false),
      ])
      expect(responded).toBe(true)
      expect(getState().mcp.clients[0]?.type).toBe('disabled')
      input.enqueue(`${JSON.stringify({
        type: 'control_request',
        request_id: 'new-enable',
        request: { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true },
      })}\n`)
      await Bun.sleep(0)
      const newer = connectedClient()
      resolveReconnect?.(reconnectResult(newer, true))
      await nextResponse()
      expect(isDisabled).toBe(false)
      expect(getState().mcp.clients[0]).toBe(newer)
      finishCleanup()
      await cleanupFinished
      await Bun.sleep(0)
      expect(getState().mcp.pluginReconnectKey).toBe(11)
      expect(getState().mcp.clients[0]).toBe(newer)
      expect(getState().mcp.tools).toHaveLength(1)
      expect(getState().mcp.commands).toHaveLength(1)
      expect(getState().mcp.resources['test-server']).toHaveLength(1)
    } finally {
      finishCleanup()
      input.done()
    }
  },
)

async function controlReader(output: AsyncIterable<StdoutMessage>) {
  const iterator = output[Symbol.asyncIterator]()
  return async () => {
    while (true) {
      const next = await iterator.next()
      if (next.done === true) throw new Error('Missing control response')
      if (next.value.type === 'control_response') return next.value
    }
  }
}

function toolNames({ response }: SDKControlResponse) {
  if (response.subtype === 'error') throw new Error(response.error)
  return z.array(z.string()).parse(response.response?.toolNames)
}

function enqueueControl(input: Stream<string>, requestId: string, request: Record<string, unknown>) {
  input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`)
}

test('a reconnect releases the new transport when its enablement check fails', async () => {
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input, connectedClient())
  const config = await import('../services/mcp/config.js')
  try {
    enqueueControl(input, 'check', { subtype: 'mcp_reconnect', serverName: 'test-server' })
    await Bun.sleep(0)
    using check = spyOn(config, 'isMcpServerDisabledForExecution').mockImplementationOnce(() => {
      throw new Error('Cannot read MCP settings')
    })
    resolveReconnect?.(reconnectResult(connectedClient(), true))
    expect(await nextControlResponse(output)).toMatchObject({ response: { subtype: 'error' } })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(getState().mcp.clients[0]?.type).toBe('failed')
    expect(getState().mcp.tools).toEqual([])
  } finally {
    input.done()
  }
})

test('direct reconnect replaces the startup pool and keeps a longer server name intact', async () => {
  const input = new Stream<string>()
  const startup = { ...MCPTool, name: 'mcp__test-server__startup' }
  const { output, getState, setState } = startHeadless(input, connectedClient(), [startup])
  const state = getState()
  const peer = {
    ...MCPTool, name: 'mcp__test-server__peer__lookup',
    mcpInfo: { serverName: 'test-server__peer', toolName: 'lookup' },
  }
  setState({ ...state, mcp: { ...state.mcp, tools: [...state.mcp.tools, peer] } })
  const next = await controlReader(output)
  try {
    for (const withAssets of [true, false]) {
      enqueueControl(input, 'reconnect', { subtype: 'mcp_reconnect', serverName: 'test-server' })
      await Bun.sleep(0)
      resolveReconnect?.(reconnectResult(connectedClient(), withAssets))
      expect(await next()).toMatchObject({ response: { subtype: 'success' } })
      enqueueControl(input, 'pool', { subtype: 'get_context_usage', estimateOnly: true })
      const names = toolNames(await next()).filter(name => name.startsWith('mcp__test-server__'))
      expect(names).toEqual(withAssets ? ['mcp__test-server__lookup', peer.name] : [peer.name])
      expect(getState().mcp.tools).toContain(peer)
    }
  } finally {
    input.done()
  }
})

test('removes startup and dynamic tools after disable and restores only fresh tools on enable', async () => {
  const input = new Stream<string>()
  const { output } = startHeadless(input, connectedClient(), [{ ...MCPTool, name: 'mcp__test-server__startup' }])
  const next = await controlReader(output)
  try {
    enqueueControl(input, 'reconnect', { subtype: 'mcp_reconnect', serverName: 'test-server' })
    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(connectedClient(), true))
    await next()
    enqueueControl(input, 'disable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
    await next()
    enqueueControl(input, 'disabled-pool', { subtype: 'get_context_usage', estimateOnly: true })
    const disabled = toolNames(await next())
    expect(disabled.filter(name => name.startsWith('mcp__test-server__'))).toEqual([])
    enqueueControl(input, 'enable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true })
    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(connectedClient(), true))
    await next()
    enqueueControl(input, 'enabled-pool', { subtype: 'get_context_usage', estimateOnly: true })
    const enabled = toolNames(await next())
    expect(enabled.filter(name => name.startsWith('mcp__test-server__'))).toEqual(['mcp__test-server__lookup'])
  } finally { input.done() }
})

test('invalidates a pending connection when disabling without a connected client', async () => {
  const input = new Stream<string>()
  const { output } = startHeadless(input, { name: 'test-server', type: 'pending', config: serverConfig })
  enqueueControl(input, 'disable-pending', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
  await nextControlResponse(output)
  expect(clearServerCache).toHaveBeenCalledTimes(1)
  input.done()
})

test('does not overwrite a newer persisted disable with a delayed enable control', async () => {
  isDisabled = true
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input)
  enqueueControl(input, 'stale-enable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true, alreadyPersisted: true })
  await Bun.sleep(0)
  // Resolve the buggy reconnect so this assertion fails without timing out.
  resolveReconnect?.(reconnectResult(connectedClient(), true))
  await nextControlResponse(output)
  expect(isDisabled).toBe(true)
  expect(resolveReconnect).toBeUndefined()
  expect(getState().mcp.clients[0]?.type).toBe('disabled')
  input.done()
})

test('filters a late initialization result from tool assembly and status after persisted disable', async () => {
  const input = new Stream<string>()
  const { output, getState, setState } = startHeadless(input, connectedClient())
  const next = await controlReader(output)
  const lateState = getState()
  enqueueControl(input, 'disable-before-init', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
  await next()
  setState(lateState)
  enqueueControl(input, 'late-pool', { subtype: 'get_context_usage', estimateOnly: true })
  const pool = toolNames(await next())
  expect(pool.filter(name => name.startsWith('mcp__test-server__'))).toEqual([])
  enqueueControl(input, 'late-status', { subtype: 'mcp_status' })
  expect(await next()).toMatchObject({ response: { response: { mcpServers: [
    { name: 'test-server', status: 'disabled' }, { name: 'other-server' },
  ] } } })
  input.done()
})

test.each([false, true])('cleans SDK tools and transports when initialization finishes after disable: %s', async late => {
  sdkSetupEnabled = true
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input, connectedClient())
  const next = await controlReader(output)
  if (!late) {
    resolveSdkSetup?.()
    await Bun.sleep(0)
  }
  enqueueControl(input, 'disable-sdk', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
  await next()
  if (late) {
    resolveSdkSetup?.()
    await Bun.sleep(0)
  }
  expect(sdkCleanup).toHaveBeenCalledTimes(1)
  expect(getState().mcp.tools.some(tool => tool.mcpInfo?.serverName === 'test-server')).toBe(false)
  enqueueControl(input, 'sdk-pool', { subtype: 'get_context_usage', estimateOnly: true })
  expect(toolNames(await next())).not.toContain('unprefixed-sdk-tool')
  input.done()
})

test('idle stream EOF retires its SDK transport and pending deliveries without consuming unrelated input', async () => {
  const { dequeueAllMatching, enqueue, getCommandQueue } = await import('../utils/messageQueueManager.js')
  const { isPendingSessionMessage, sessionMessageUuid } = await import('../utils/sessionMessageInbox.js')
  const input = new Stream<string>()
  const messageId = crypto.randomUUID()
  const uuid = sessionMessageUuid(messageId)
  const other = crypto.randomUUID()
  sdkSetupEnabled = true
  const { output } = startHeadless(input)
  try {
    resolveSdkSetup?.()
    enqueueControl(input, 'peer', {
      subtype: 'enqueue_session_message', text: 'Work from peer', sender_session_id: 'source', message_id: messageId,
    })
    const frames: Extract<StdoutMessage, { subtype: 'session_message_receipt' }>[] = []
    for await (const frame of output) {
      if (frame.type === 'control_response' && frame.response.request_id === 'peer') {
        expect(frame.response).toMatchObject({ subtype: 'success', response: { status: 'queued' } })
        expect(isPendingSessionMessage(uuid)).toBe(true)
        enqueue({ mode: 'prompt', value: 'Unrelated draft', uuid: other })
        input.done()
      }
      if (frame.type === 'system' && frame.subtype === 'session_message_receipt') frames.push(frame)
    }
    expect(sdkCleanup).toHaveBeenCalledTimes(1)
    expect(frames).toEqual([])
    expect(isPendingSessionMessage(uuid)).toBe(false)
    expect(getCommandQueue().some(command => command.uuid === uuid)).toBe(false)
    expect(getCommandQueue().some(command => command.uuid === other)).toBe(true)
  } finally {
    input.done()
    dequeueAllMatching(command => command.uuid === other || command.uuid === uuid)
  }
})
