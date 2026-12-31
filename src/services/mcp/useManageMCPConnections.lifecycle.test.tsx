import '../../../preload.ts'
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as chromeMcp from '@ant/claude-for-chrome-mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  ListResourcesRequestSchema,
  ToolListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { CLAUDE_IN_CHROME_MCP_SERVER_NAME as chromeName } from '../../utils/claudeInChrome/common.js'
import type { AppState } from '../../state/AppState.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ConnectedMCPServer, ScopedMcpServerConfig } from './types.js'

const appStateModule = { ...await import('../../state/AppState.js') }
const clientModule = { ...await import('./client.js') }
const configModule = { ...await import('./config.js') }

let state: AppState
let closeHandler: ((name: string, client: ConnectedMCPServer['client']) => void) | undefined
let isDisabled = true
let transportType: 'sse' | 'stdio' = 'sse'
const reconnectMcpServerImpl = mock<typeof clientModule.reconnectMcpServerImpl>(async () => ({
  client: connectedServer(),
  tools: [],
  commands: [],
  resources: [],
}))

const store = {
  getState: () => state,
  setState: (updater: (previous: AppState) => AppState) => {
    state = updater(state)
  },
  subscribe: () => () => {},
}

mock.module('../../state/AppState.js', () => ({
  ...appStateModule,
  useAppStateStore: () => store,
  useSetAppState: () => store.setState,
  useAppState: (selector: (current: AppState) => unknown) => selector(state),
}))

mock.module('./client.js', () => ({
  ...clientModule,
  setMcpConnectionClosedHandler: (handler: typeof closeHandler) => {
    closeHandler = handler
    return () => {
      if (closeHandler === handler) closeHandler = undefined
    }
  },
  getMcpToolsCommandsAndResources: async () => {},
  reconnectMcpServerImpl,
}))

mock.module('./config.js', () => ({
  ...configModule,
  getClaudeCodeMcpConfigs: async () => ({ servers: {}, errors: [] }),
  fetchClaudeAIMcpConfigsIfEligible: async () => ({}),
  doesEnterpriseMcpConfigExist: () => false,
  isMcpServerDisabled: () => isDisabled,
}))

const { useManageMCPConnections } = await import('./useManageMCPConnections.js')

let actions: ReturnType<typeof useManageMCPConnections>

function Harness({ configs }: { configs?: Record<string, ScopedMcpServerConfig> }) {
  actions = useManageMCPConnections(configs)
  return null
}

function connectedServer(): ConnectedMCPServer {
  const client = new Client({ name: 'lifecycle-test', version: '1' })
  return {
    name: 'test-server',
    type: 'connected',
    client,
    capabilities: {},
    config:
      transportType === 'sse'
        ? { type: 'sse', scope: 'project', url: 'https://example.com/mcp' }
        : { type: 'stdio', scope: 'project', command: 'test', args: [] },
    cleanup: () => client.close(),
  }
}

function currentConnection() {
  const connection = state.mcp.clients[0]
  if (connection?.type !== 'connected') throw new Error('Expected a connected MCP client')
  return connection
}

function reportClose(connection = currentConnection()) {
  if (!closeHandler) throw new Error('MCP close handler was not registered')
  closeHandler(connection.name, connection.client)
}

beforeEach(() => {
  closeHandler = undefined
  isDisabled = true
  transportType = 'sse'
  reconnectMcpServerImpl.mockClear()
  reconnectMcpServerImpl.mockImplementation(async () => ({
    client: connectedServer(),
    tools: [],
    commands: [],
    resources: [],
  }))
  state = getDefaultAppState()
  state = {
    ...state,
    mcp: {
      ...state.mcp,
      clients: [connectedServer()],
    },
  }
})

afterAll(() => {
  mock.module('../../state/AppState.js', () => appStateModule)
  mock.module('./client.js', () => clientModule)
  mock.module('./config.js', () => configModule)
})

afterEach(() => {
  closeHandler = undefined
})

describe('useManageMCPConnections close lifecycle', () => {
  test('marks a disabled server after its connection closes', async () => {
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)

    expect(closeHandler).toBeDefined()
    reportClose()
    await Bun.sleep(20)

    expect(state.mcp.clients).toContainEqual({
      name: 'test-server',
      type: 'disabled',
      config: { type: 'sse', scope: 'project', url: 'https://example.com/mcp' },
    })
  })

  test('reconnects an enabled remote server after its connection closes', async () => {
    isDisabled = false
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)

    reportClose()
    await Bun.sleep(20)

    expect(reconnectMcpServerImpl).toHaveBeenCalledWith(
      'test-server',
      { type: 'sse', scope: 'project', url: 'https://example.com/mcp' },
    )
    expect(state.mcp.clients[0]?.type).toBe('connected')
  })

  test('marks local transports failed without reconnecting', async () => {
    isDisabled = false
    transportType = 'stdio'
    state = {
      ...state,
      mcp: { ...state.mcp, clients: [connectedServer()] },
    }
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)

    reportClose()
    await Bun.sleep(20)

    expect(reconnectMcpServerImpl).not.toHaveBeenCalled()
    expect(state.mcp.clients[0]?.type).toBe('failed')
  })

  test('stops automatic reconnect when disable wins before the attempt', async () => {
    isDisabled = false
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)

    isDisabled = true
    reportClose()
    await Bun.sleep(20)

    expect(state.mcp.clients[0]?.type).toBe('disabled')
    expect(reconnectMcpServerImpl).not.toHaveBeenCalled()
  })

  test.each(['failure', 'exception'] as const)('records the final automatic reconnect %s', async kind => {
    isDisabled = false
    const failedClient = {
      name: 'test-server',
      type: 'failed' as const,
      config: connectedServer().config,
      error: 'reconnect failed',
    }
    if (kind === 'exception') {
      reconnectMcpServerImpl.mockRejectedValue(new Error('network failed'))
    } else {
      reconnectMcpServerImpl.mockImplementation(async () => ({
        client: failedClient, tools: [], commands: [], resources: [],
      }))
    }
    const app = renderTestTerminal(<Harness />)
    const nativeSetTimeout = globalThis.setTimeout
    const nativeClearTimeout = globalThis.clearTimeout
    const backoffs = [1000, 2000, 4000, 8000]
    const scheduledDelays: number[] = []
    const pending = new Map<ReturnType<typeof setTimeout>, { delay: number; run: () => void }>()
    // Retry timers are controlled below, but Ink publishes client state in a
    // separate batch. Wait for that batch before releasing the next retry.
    async function waitForReconnect(expected: number | 'failed') {
      const deadline = performance.now() + 1500
      while (performance.now() < deadline) {
        const client = state.mcp.clients[0]
        if (expected === 'failed' && client?.type === 'failed') return
        if (client?.type === 'pending' && client.reconnectAttempt === expected) return
        await Bun.sleep(5)
      }
      throw new Error(`MCP did not publish reconnect state ${expected}`)
    }
    let timerSpy: ReturnType<typeof spyOn> | undefined
    let clearSpy: ReturnType<typeof spyOn> | undefined
    try {
      await Bun.sleep(0)
      const previous = currentConnection()
      expect(closeHandler).toBeDefined()
      // shortcut: match retry delays after mount; narrow capture if another timer shares them. Ink/state batch timers stay real.
      const schedule = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === undefined || !backoffs.includes(delay)) return nativeSetTimeout(callback, delay, ...args)
        const timer = nativeSetTimeout(() => {}, delay)
        nativeClearTimeout(timer)
        scheduledDelays.push(delay)
        pending.set(timer, { delay, run: () => callback(...args) })
        return timer
      }
      timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(
        schedule as typeof setTimeout,
      )
      clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(timer => {
        pending.delete(timer as ReturnType<typeof setTimeout>)
        nativeClearTimeout(timer)
      })

      reportClose(previous)
      for (const [index, delay] of backoffs.entries()) {
        await waitForReconnect(index + 1)
        expect(reconnectMcpServerImpl).toHaveBeenCalledTimes(index + 1)
        expect(state.mcp.clients[0]).toMatchObject({
          type: 'pending', reconnectAttempt: index + 1, maxReconnectAttempts: 5,
        })
        expect(scheduledDelays).toEqual(backoffs.slice(0, index + 1))
        expect([...pending.values()].map(task => task.delay)).toEqual([delay])
        // Yield without releasing the retry: neither another attempt nor failure may publish.
        await Bun.sleep(0)
        expect(reconnectMcpServerImpl).toHaveBeenCalledTimes(index + 1)
        expect(state.mcp.clients[0]?.type).toBe('pending')
        const [timer, task] = [...pending.entries()][0]!
        pending.delete(timer)
        task.run()
      }
      await waitForReconnect('failed')

      expect(reconnectMcpServerImpl).toHaveBeenCalledTimes(5)
      expect(scheduledDelays).toEqual(backoffs)
      expect(pending.size).toBe(0)
      expect(state.mcp.clients[0]).toEqual(kind === 'failure'
        ? failedClient
        : { ...previous, type: 'failed' })
    } finally {
      try {
        await app.unmount()
      } finally {
        pending.clear()
        clearSpy?.mockRestore()
        timerSpy?.mockRestore()
      }
    }
    expect(globalThis.setTimeout).toBe(nativeSetTimeout)
    expect(globalThis.clearTimeout).toBe(nativeClearTimeout)
  }, 20_000)

  test('unregisters the close handler on unmount', async () => {
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)
    expect(closeHandler).toBeDefined()

    await app.unmount()
    await Bun.sleep(0)

    expect(closeHandler).toBeUndefined()
  })

  test('unmount leaves a newer close handler registered', async () => {
    await using app = renderTestTerminal(<Harness />)
    await Bun.sleep(0)
    expect(closeHandler).toBeDefined()
    const replacement = mock(() => {})
    closeHandler = replacement
    await app.unmount()
    expect(closeHandler).toBe(replacement)
    reportClose()
    expect(replacement).toHaveBeenCalledTimes(1)
  })
})


test('ignores a previous connection close after an explicit reconnect', async () => {
  isDisabled = false
  const previous = currentConnection()
  const app = renderTestTerminal(<Harness />)
  try {
    await Bun.sleep(0)
    await actions.reconnectMcpServer('test-server')
    await Bun.sleep(20)
    const current = currentConnection()
    expect(current.type).toBe('connected')
    expect(current.client).not.toBe(previous.client)
    expect(reconnectMcpServerImpl).toHaveBeenCalledTimes(1)
    reportClose(previous)
    await Bun.sleep(20)
    expect(reconnectMcpServerImpl).toHaveBeenCalledTimes(1)
    expect(state.mcp.clients[0]).toBe(current)
  } finally {
    await app.unmount()
  }
})


describe('MCP list change notification cache isolation', () => {
  test('notifications during cleanup cannot seed the replacement connection cache', async () => {
    isDisabled = false
    const config: ScopedMcpServerConfig = {
      type: 'stdio', command: 'fixture-chrome', args: ['--claude-in-chrome-mcp'], scope: 'dynamic',
    }
    const capabilities = { resources: { listChanged: true } }
    const old = new Server({ name: 'old', version: '1' }, { capabilities })
    const next = new Server({ name: 'next', version: '1' }, { capabilities })
    const listOld = mock(async () => ({ resources: [{ name: 'old', uri: 'fixture://old' }] }))
    const listNew = mock(async () => ({ resources: [{ name: 'new', uri: 'fixture://new' }] }))
    old.setRequestHandler(ListResourcesRequestSchema, listOld)
    next.setRequestHandler(ListResourcesRequestSchema, listNew)
    using factory = spyOn(chromeMcp, 'createClaudeForChromeMcpServer')
      .mockReturnValueOnce(old)
      .mockReturnValueOnce(next)
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const close = old.close.bind(old)
    using stop = spyOn(old, 'close').mockImplementation(async () => {
      closing.resolve()
      await release.promise
      await close()
    })
    reconnectMcpServerImpl.mockImplementation(clientModule.reconnectMcpServerImpl)
    state = {
      ...state,
      mcp: { ...state.mcp, clients: [{ name: chromeName, type: 'pending', config }] },
    }
    await using app = renderTestTerminal(<Harness configs={{ [chromeName]: config }} />)
    let reconnect: ReturnType<typeof actions.reconnectMcpServer> | undefined
    try {
      await Bun.sleep(0)
      const first = await actions.reconnectMcpServer(chromeName)
      expect(first.resources).toMatchObject([{ name: 'old' }])
      await Bun.sleep(20)
      reconnect = actions.reconnectMcpServer(chromeName)
      await closing.promise
      await old.sendResourceListChanged()
      await Bun.sleep(0)
      release.resolve()
      const result = await reconnect
      await Bun.sleep(20)
      if (!result.resources) throw new Error('Missing replacement connection resources')
      expect(result.resources).toMatchObject([{ name: 'new' }])
      expect(state.mcp.resources[chromeName]).toEqual(result.resources)
      expect(listOld).toHaveBeenCalledTimes(1)
      expect(listNew).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await reconnect
      await clientModule.clearServerCache(chromeName, config)
      await Promise.all([old.close(), next.close()])
    }
  })

  test.each(['tools', 'prompts', 'resources'] as const)(
    '%s notification refreshes only the originating project for same-name servers',
    async (kind) => {
      isDisabled = false
      const root = mkdtempSync(join(tmpdir(), 'qa005-notification-'))
      const firstProject = join(root, 'first')
      const secondProject = join(root, 'second')
      mkdirSync(firstProject)
      mkdirSync(secondProject)
      const connections: ConnectedMCPServer[] = []
      const fetchers = {
        tools: clientModule.fetchToolsForClient,
        prompts: clientModule.fetchCommandsForClient,
        resources: clientModule.fetchResourcesForClient,
      }
      const schemas = {
        tools: ToolListChangedNotificationSchema,
        prompts: PromptListChangedNotificationSchema,
        resources: ResourceListChangedNotificationSchema,
      }
      let notificationSpy: ReturnType<typeof spyOn> | undefined
      try {
        async function createFixture(project: string, label: string) {
          let version = 1
          const requests: string[] = []
          const result = await runWithCwdOverride(project, () => clientModule.setupSdkMcpClients(
            { 'test-server': { type: 'sdk', name: 'test-server' } },
            async (_name, message) => {
              if (!('method' in message) || !('id' in message)) return message
              const method = message.method
              requests.push(method)
              const itemName = `${label}-v${version}`
              const result = method === 'initialize'
                ? {
                    protocolVersion: '2024-11-05',
                    capabilities: {
                      tools: { listChanged: true },
                      prompts: { listChanged: true },
                      resources: { listChanged: true },
                    },
                    serverInfo: { name: 'notification-fixture', version: '1' },
                  }
                : method === 'tools/list'
                  ? { tools: [{ name: itemName, inputSchema: { type: 'object' } }] }
                  : method === 'prompts/list'
                    ? { prompts: [{ name: itemName }] }
                    : { resources: [{ name: itemName, uri: `fixture://${itemName}` }] }
              return { jsonrpc: '2.0', id: message.id, result }
            },
          ))
          const client = result.clients[0]
          if (!client || client.type !== 'connected') throw new Error(`Fixture must connect: ${JSON.stringify(client)}`)
          connections.push(client)
          return { client, requests, advance: () => { version++ } }
        }

        const first = await createFixture(firstProject, 'first')
        const second = await createFixture(secondProject, 'second')
        const fetchList = fetchers[kind]
        const firstBefore = await fetchList(first.client)
        const secondBefore = await fetchList(second.client)
        const firstRequestsBefore = first.requests.filter(method => method === `${kind}/list`).length
        const secondRequestsBefore = second.requests.filter(method => method === `${kind}/list`).length
        expect(firstBefore).not.toBe(secondBefore)

        let notify: (() => Promise<void>) | undefined
        const setNotificationHandler = first.client.client.setNotificationHandler.bind(first.client.client)
        notificationSpy = spyOn(first.client.client, 'setNotificationHandler').mockImplementation((schema, handler) => {
          if (Object.is(schema, schemas[kind])) notify = handler as () => Promise<void>
          setNotificationHandler(schema, handler)
        })
        state = { ...state, mcp: { ...state.mcp, clients: [first.client] } }
        reconnectMcpServerImpl.mockResolvedValue({
          client: first.client, tools: [], commands: [], resources: [],
        })
        await using app = renderTestTerminal(<Harness configs={{ 'test-server': first.client.config }} />)
        await Bun.sleep(0)
        await actions.reconnectMcpServer('test-server')
        expect(notify).toBeDefined()

        first.advance()
        second.advance()
        // Delivery can occur while a different project is active. The client
        // that registered the handler still owns this notification's cache.
        await runWithCwdOverride(secondProject, () => notify!())
        await Bun.sleep(20)
        const firstAfter = await fetchList(first.client)
        const secondAfter = await fetchList(second.client)
        expect(firstAfter).not.toBe(firstBefore)
        expect(firstAfter[0]?.name).toContain('first-v2')
        expect(secondAfter).toBe(secondBefore)
        expect(secondAfter[0]?.name).toContain('second-v1')
        expect(first.requests.filter(method => method === `${kind}/list`)).toHaveLength(firstRequestsBefore + 1)
        expect(second.requests.filter(method => method === `${kind}/list`)).toHaveLength(secondRequestsBefore)
        const published = kind === 'tools'
          ? state.mcp.tools
          : kind === 'prompts'
            ? state.mcp.commands
            : state.mcp.resources['test-server']
        expect(published?.[0]?.name).toContain('first-v2')
        if (kind === 'prompts') {
          expect(firstBefore[0]).toMatchObject({ mcpServerName: first.client.name })
          expect(published?.[0]).toMatchObject({ mcpServerName: first.client.name })
        }
      } finally {
        notificationSpy?.mockRestore()
        await Promise.all(connections.map(connection => connection.cleanup()))
        for (const fetchList of Object.values(fetchers)) fetchList.cache.clear()
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})
