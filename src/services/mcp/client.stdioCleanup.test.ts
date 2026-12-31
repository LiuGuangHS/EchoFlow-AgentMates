import '../../../preload.ts'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import {
  __setStdioProcessTreeKillForTests,
  clearServerCache,
  connectToServer,
} from './client.js'
import type { McpStdioServerConfig, ScopedMcpServerConfig } from './types.js'
import type { WindowsTaskkillSpawn } from '../../utils/windowsProcessTree.js'
import { runCleanupFunctions } from '../../utils/cleanupRegistry.js'
import * as stdioEnvironment from '../../utils/mcpStdioEnvironment.js'

// Far above any real pid_max, so a call that escaped the spy could not hit a
// real process.
const SERVER_PID = 99_999_999

let root: string
let previousConfigDir: string | undefined
let restorePid: (() => void) | undefined
const connected: Array<{ name: string; config: ScopedMcpServerConfig }> = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-stdio-cleanup-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
})

function mockStdioProcess() {
  // No real server is started: connect() is stubbed and the transport reports
  // a fixed child pid — until it is closed, when the SDK forgets its process.
  spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
  const closedTransports = new WeakSet<object>()
  const originalClose = StdioClientTransport.prototype.close
  spyOn(StdioClientTransport.prototype, 'close').mockImplementation(async function (this: StdioClientTransport) {
    closedTransports.add(this)
    return originalClose.call(this)
  })
  const original = Object.getOwnPropertyDescriptor(StdioClientTransport.prototype, 'pid')
  if (!original) throw new Error('Missing StdioClientTransport.pid descriptor')
  Object.defineProperty(StdioClientTransport.prototype, 'pid', {
    configurable: true,
    get(this: object) {
      return closedTransports.has(this) ? null : SERVER_PID
    },
  })
  restorePid = () => Object.defineProperty(StdioClientTransport.prototype, 'pid', original)
}

afterEach(async () => {
  for (const { name, config } of connected.splice(0)) {
    await clearServerCache(name, config)
  }
  __setStdioProcessTreeKillForTests()
  restorePid?.()
  restorePid = undefined
  mock.restore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await rm(root, { recursive: true, force: true })
})

/** Records signals; the server is gone as soon as anything checks for it. */
function recordProcessKills() {
  const kill = spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 0) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    }
    return true
  })
  return {
    signalsTo(pid: number) {
      return kill.mock.calls
        .filter(([target, signal]) => target === pid && signal !== 0)
        .map(([, signal]) => signal)
    },
  }
}

function startStdio(name: string, server: McpStdioServerConfig) {
  const config: ScopedMcpServerConfig = { ...server, scope: 'project' }
  connected.push({ name, config })
  return connectToServer(name, config)
}

async function connectStdio(name: string, config: McpStdioServerConfig) {
  const result = await startStdio(name, config)
  if (result.type !== 'connected') throw new Error(`Fixture failed: ${result.type}`)
  return result
}

describe('stdio MCP server cleanup', () => {
  beforeEach(mockStdioProcess)

  test('a stdio server configured without `type` gets the same signal escalation as an explicit one', async () => {
    const kills = recordProcessKills()
    const result = await connectStdio('untyped-stdio-cleanup', {
      command: 'node',
      args: ['server.js'],
    })

    const close = spyOn(result.client, 'close')
    await Promise.all([result.cleanup(), clearServerCache(result.name, result.config)])
    await result.cleanup()

    expect(result.config).not.toHaveProperty('type')
    expect(result.config.scope).toBe('project')
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGINT'])
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('a process that exited before SIGINT still releases the SDK client', async () => {
    __setStdioProcessTreeKillForTests({ platform: 'linux' })
    const result = await connectStdio('exited-stdio-cleanup', {
      command: 'node', args: ['server.js'],
    })
    const close = spyOn(result.client, 'close')
    const kill = spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    })
    await result.cleanup()

    expect(kill).toHaveBeenCalledWith(SERVER_PID, 'SIGINT')
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('an explicit stdio server is signalled on cleanup', async () => {
    const kills = recordProcessKills()
    const result = await connectStdio('typed-stdio-cleanup', {
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
    })

    await result.cleanup()

    expect(result.config).toMatchObject({ type: 'stdio', scope: 'project' })
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGINT'])
  })

  test('a live child still owned by the transport receives the full escalation', async () => {
    __setStdioProcessTreeKillForTests({ platform: 'linux' })
    const kill = spyOn(process, 'kill').mockReturnValue(true)
    const result = await connectStdio('signal-escalation', { command: 'node', args: ['server.js'] })
    await result.cleanup()
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([
      [SERVER_PID, 'SIGINT'], [SERVER_PID, 'SIGTERM'], [SERVER_PID, 'SIGKILL'],
    ])
  })
})

describe('stdio MCP server still connecting when the CLI shuts down', () => {
  beforeEach(mockStdioProcess)

  // The connected cleanup is registered only after the handshake. A runtime
  // stopped while it starts (or one the server stopped recognising, #1485)
  // used to exit without touching the servers it had just spawned.
  async function startHandshakeThatNeverFinishes(name: string, config: McpStdioServerConfig) {
    const started = Promise.withResolvers<void>()
    spyOn(Client.prototype, 'connect').mockImplementation(() => {
      started.resolve()
      return new Promise<void>(() => {})
    })
    void startStdio(name, config)
    await started.promise
  }

  test('graceful shutdown stops the server process, once', async () => {
    const kills = recordProcessKills()
    await startHandshakeThatNeverFinishes('connecting-at-shutdown', {
      command: 'node',
      args: ['server.js'],
    })

    await runCleanupFunctions()
    await runCleanupFunctions()

    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGTERM'])
  })

  test('clearing a stuck handshake settles the caller before the SDK returns', async () => {
    const kills = recordProcessKills()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const close = spyOn(Client.prototype, 'close')
    const open = spyOn(Client.prototype, 'connect').mockImplementation(() => {
      started.resolve()
      return finish.promise
    })
    const config: McpStdioServerConfig = { command: 'node', args: ['server.js'] }
    const name = 'cancel-stuck-handshake'
    const connecting = startStdio(name, config)
    try {
      await started.promise
      await clearServerCache(name, { ...config, scope: 'project' })
      const result = await Promise.race([connecting, Bun.sleep(0).then(() => 'still waiting')])
      expect(result).toMatchObject({ type: 'failed', error: 'MCP connection superseded' })
      const transport = open.mock.calls[0]?.[0]
      if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
      expect(transport.stderr?.listenerCount('data')).toBe(0)
    } finally {
      finish.resolve()
      await connecting
    }
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGTERM'])
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('a shutdown before the server is spawned keeps it from being spawned', async () => {
    const environmentReady = Promise.withResolvers<void>()
    const environmentRequested = Promise.withResolvers<void>()
    spyOn(stdioEnvironment, 'getMcpStdioEnvironment').mockImplementation(async () => {
      environmentRequested.resolve()
      await environmentReady.promise
      return {}
    })
    const handshake = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const connecting = startStdio('shutdown-before-spawn', { command: 'node', args: ['server.js'] })
    await environmentRequested.promise

    await runCleanupFunctions()
    environmentReady.resolve()
    const result = await connecting

    expect(result.type).toBe('failed')
    expect(handshake).not.toHaveBeenCalled()
  })

  test('on Windows it stops the server tree, not just the cmd.exe wrapper', async () => {
    const kills = recordProcessKills()
    const commands: string[][] = []
    __setStdioProcessTreeKillForTests({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      spawn: (cmd) => {
        commands.push(cmd)
        return { exited: Promise.resolve(0) }
      },
    })
    await startHandshakeThatNeverFinishes('windows-connecting-at-shutdown', {
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    await runCleanupFunctions()

    expect(commands).toEqual([['C:\\Windows\\System32\\taskkill.exe', '/PID', String(SERVER_PID), '/T', '/F']])
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })
})

describe('stdio MCP server that fails to connect on Windows', () => {
  beforeEach(mockStdioProcess)

  // The SDK's close() would end only the cmd.exe wrapper and forget the pid, so
  // a server still starting (a slow first `npx -y`) kept running unowned.
  const TASKKILL_COMMAND = ['C:\\Windows\\System32\\taskkill.exe', '/PID', String(SERVER_PID), '/T', '/F']
  let previousTimeout: string | undefined

  beforeEach(() => {
    previousTimeout = process.env.MCP_TIMEOUT
  })

  afterEach(() => {
    if (previousTimeout === undefined) delete process.env.MCP_TIMEOUT
    else process.env.MCP_TIMEOUT = previousTimeout
  })

  function windowsTaskkill() {
    const commands: string[][] = []
    __setStdioProcessTreeKillForTests({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      spawn: (cmd) => {
        commands.push(cmd)
        return { exited: Promise.resolve(0) }
      },
    })
    return commands
  }

  test('a connection that times out stops the whole server tree', async () => {
    recordProcessKills()
    const commands = windowsTaskkill()
    process.env.MCP_TIMEOUT = '30'
    spyOn(Client.prototype, 'connect').mockImplementation(() => new Promise<void>(() => {}))
    const result = await startStdio('windows-connect-timeout', {
      command: 'npx', args: ['-y', 'example-mcp'],
    })
    await Bun.sleep(0)

    expect(result.type).toBe('failed')
    expect(commands).toEqual([TASKKILL_COMMAND])
  })

  test('a late SDK close after timeout shares the in-flight tree stop with cancellation', async () => {
    const kills = recordProcessKills()
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const close = spyOn(Client.prototype, 'close')
    const handshake = Promise.withResolvers<void>()
    let handshakeClient: Client | undefined
    spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client) {
      handshakeClient = this
      return handshake.promise
    })
    process.env.MCP_TIMEOUT = '30'
    const result = await startStdio('late-close-after-timeout', { command: 'node', args: ['server.js'] })
    const closing = handshakeClient?.close()
    const beforeTreeStop = close.mock.calls.length
    const clearing = clearServerCache(result.name, result.config)
    stopped.resolve(0)
    handshake.resolve()
    await Promise.all([closing, clearing])
    expect(result).toMatchObject({ type: 'failed', error: expect.stringContaining('timed out after 30ms') })
    expect(handshakeClient).toBeDefined()
    expect(beforeTreeStop).toBe(0)
    expect(close).toHaveBeenCalledTimes(1)
    expect(commands).toEqual([TASKKILL_COMMAND])
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })

  test('shutdown joins a failed handshake while its tree stop is still pending', async () => {
    const kills = recordProcessKills()
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const close = spyOn(Client.prototype, 'close')
    spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('failed handshake'))
    const result = await startStdio('failed-at-shutdown', { command: 'node', args: ['server.js'] })
    const shutdown = runCleanupFunctions()
    const returnedEarly = await Promise.race([shutdown.then(() => true), Bun.sleep(0).then(() => false)])
    stopped.resolve(1)
    await shutdown
    await clearServerCache(result.name, result.config)
    expect(result).toMatchObject({ type: 'failed', error: 'failed handshake' })
    expect(returnedEarly).toBe(false)
    expect(commands).toEqual([TASKKILL_COMMAND])
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGTERM'])
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('a connection that fails stops the whole server tree', async () => {
    recordProcessKills()
    const commands = windowsTaskkill()
    const open = spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('server exited during initialize'))
    const result = await startStdio('windows-connect-failure', {
      command: 'npx', args: ['-y', 'example-mcp'],
    })
    await Bun.sleep(0)

    expect(result.type).toBe('failed')
    expect(result).toMatchObject({ error: 'server exited during initialize' })
    const transport = open.mock.calls[0]?.[0]
    if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
    expect(transport.stderr?.listenerCount('data')).toBe(0)
    expect(commands).toEqual([TASKKILL_COMMAND])
  })

  test('a failed tree stop skips the startup signal when the transport has released its PID', async () => {
    const kills = recordProcessKills()
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const open = spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('initialization failed'))
    const result = await startStdio('windows-startup-exit', { command: 'node', args: ['server.js'] })
    const transport = open.mock.calls[0]?.[0]
    if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
    await transport.close()
    stopped.resolve(1)
    await clearServerCache(result.name, result.config)

    expect(result).toMatchObject({ type: 'failed', error: 'initialization failed' })
    expect(commands).toEqual([TASKKILL_COMMAND])
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })
})

const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe'

function useTaskkill(platform: NodeJS.Platform, exited: () => Promise<number>) {
  const commands: string[][] = []
  const spawn: WindowsTaskkillSpawn = (cmd) => {
    commands.push(cmd)
    return { exited: exited() }
  }
  __setStdioProcessTreeKillForTests({ platform, env: { SystemRoot: 'C:\\Windows' }, spawn })
  return commands
}

describe('cleanup with the SDK stdio handshake', () => {
  beforeEach(() => {
    // Only stdin EOF or the fixture's own deadline may stop the child.
    spyOn(ChildProcess.prototype, 'kill').mockReturnValue(true)
  })

  async function server(mode: 'invalid' | 'exit' | 'ready' | 'stall'): Promise<McpStdioServerConfig> {
    const script = join(root, 'server.cjs')
    await writeFile(script, String.raw`
      const fs = require('node:fs')
      const input = require('node:readline').createInterface({ input: process.stdin })
      const [mode, pidFile] = process.argv.slice(2)
      setTimeout(() => process.exit(2), 5000)
      input.on('close', () => process.exit(0))
      input.on('line', line => {
        const request = JSON.parse(line)
        if (request.method !== 'initialize') return
        fs.writeFileSync(pidFile, String(process.pid))
        if (mode === 'exit') process.exit(0)
        if (mode === 'stall') return
        const result = {
          protocolVersion: mode === 'invalid' ? 'unsupported-fixture' : request.params.protocolVersion,
          capabilities: {},
          serverInfo: { name: 'fixture', version: '1' },
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
      })
    `)
    return {
      command: process.execPath,
      args: ['--no-env-file', '--no-install', '--cwd', root, script, mode, join(root, 'pid')],
      env: createSandboxedTestEnvironment(root, { PATH: process.env.PATH! }),
    }
  }

  test('cancelling a live handshake releases the child and its listeners before a late SDK reply', async () => {
    const kills = recordProcessKills()
    const commands = useTaskkill('linux', () => Promise.resolve(0))
    const open = spyOn(Client.prototype, 'connect')
    const close = spyOn(StdioClientTransport.prototype, 'close')
    const config = await server('stall')
    const name = 'cancel-during-initialize'
    const connecting = startStdio(name, config)
    const deadline = performance.now() + 1500
    const pidFile = join(root, 'pid')
    let pid = 0
    while (!pid && performance.now() < deadline) {
      pid = Number(await readFile(pidFile, 'utf8').catch(() => ''))
      if (!pid) await Bun.sleep(5)
    }
    expect(pid).toBeGreaterThan(0)
    const transport = open.mock.calls[0]?.[0]
    if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
    expect(transport.pid).toBe(pid)
    await clearServerCache(name, { ...config, scope: 'project' })
    expect((await connecting).type).toBe('failed')
    expect(kills.signalsTo(pid)).toEqual(['SIGTERM'])
    expect(commands).toEqual([])
    expect(close).toHaveBeenCalledTimes(1)
    expect(transport.pid).toBeNull()
    expect(transport.stderr?.listenerCount('data')).toBe(0)
  })

  test('invalid initialization stops the live tree once before the SDK closes stdin', async () => {
    const kills = recordProcessKills()
    const open = spyOn(Client.prototype, 'connect')
    const close = spyOn(StdioClientTransport.prototype, 'close')
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const result = await startStdio('invalid-initialize', await server('invalid'))
    const transport = open.mock.calls[0]?.[0]
    if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
    const livePid = transport.pid
    const stopsBeforeClear = commands.length
    const clearing = clearServerCache(result.name, result.config)
    stopped.resolve(0)
    await clearing

    expect(result).toMatchObject({
      type: 'failed', error: "Server's protocol version is not supported: unsupported-fixture",
    })
    const pid = await readFile(join(root, 'pid'), 'utf8')
    expect(stopsBeforeClear).toBe(1)
    expect(commands).toEqual([[TASKKILL, '/PID', pid, '/T', '/F']])
    expect(kills.signalsTo(Number(pid))).toEqual([])
    expect(livePid).toBe(Number(pid))
    expect(close).toHaveBeenCalledTimes(1)
    expect(transport.pid).toBeNull()
    expect(transport.stderr?.listenerCount('data')).toBe(0)
  })

  test('exiting during initialize retires the PID before cancellation', async () => {
    const kills = recordProcessKills()
    const commands = useTaskkill('win32', () => Promise.resolve(0))
    const result = await startStdio('exited-initialize', await server('exit'))
    await clearServerCache(result.name, result.config)
    expect(result).toMatchObject({ type: 'failed', error: expect.stringContaining('Connection closed') })
    const pid = await readFile(join(root, 'pid'), 'utf8')
    expect(pid).toMatch(/^[1-9]\d*$/)
    expect(commands).toEqual([])
    expect(kills.signalsTo(Number(pid))).toEqual([])
  })

  test('a late tree stop leaves the replacement connection alive until its own cleanup', async () => {
    const kills = recordProcessKills()
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const config = await server('ready')
    const first = await connectStdio('replace-stdio', config)
    const firstPid = await readFile(join(root, 'pid'), 'utf8')
    const clearing = clearServerCache(first.name, first.config)
    const current = await connectStdio(first.name, config).finally(() => stopped.resolve(0))
    await clearing

    const currentPid = await readFile(join(root, 'pid'), 'utf8')
    expect(currentPid).not.toBe(firstPid)
    expect(first.client.transport).toBeUndefined()
    expect(current.client.transport).toHaveProperty('pid', Number(currentPid))
    expect(await connectToServer(current.name, current.config)).toBe(current)
    expect(commands).toEqual([[TASKKILL, '/PID', firstPid, '/T', '/F']])

    await Promise.all([current.cleanup(), clearServerCache(current.name, current.config)])
    expect(current.client.transport).toBeUndefined()
    expect(commands).toEqual([firstPid, currentPid].map(pid => [TASKKILL, '/PID', pid, '/T', '/F']))
    expect(kills.signalsTo(Number(firstPid))).toEqual([])
    expect(kills.signalsTo(Number(currentPid))).toEqual([])
  })

  test('a failed tree stop cannot signal a PID released during connected cleanup', async () => {
    const kills = recordProcessKills()
    const close = spyOn(StdioClientTransport.prototype, 'close')
    const stopped = Promise.withResolvers<number>()
    const commands = useTaskkill('win32', () => stopped.promise)
    const result = await connectStdio('close-while-stopping', await server('ready'))
    const pid = await readFile(join(root, 'pid'), 'utf8')
    const cleanup = result.cleanup()
    const closing = result.client.close()
    stopped.resolve(1)
    await Promise.all([closing, cleanup])
    expect(commands).toEqual([[TASKKILL, '/PID', pid, '/T', '/F']])
    expect(close).toHaveBeenCalledTimes(1)
    expect(kills.signalsTo(Number(pid))).toEqual([])
    expect(result.client.transport).toBeUndefined()
  })

  test('a peer exit releases the stderr listener and unregisters shutdown cleanup', async () => {
    const kills = recordProcessKills()
    const commands = useTaskkill('win32', () => Promise.resolve(0))
    const result = await connectStdio('peer-exit', await server('ready'))
    const transport = result.client.transport
    if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
    const pid = transport.pid!
    await transport.close()
    const close = spyOn(result.client, 'close')
    expect(transport.stderr?.listenerCount('data')).toBe(0)
    await runCleanupFunctions()
    expect(close).not.toHaveBeenCalled()
    expect(commands).toEqual([])
    expect(kills.signalsTo(pid)).toEqual([])
  })

  test('a concurrent close after SIGINT ends monitoring even if the PID is reused', async () => {
    const interrupted = Promise.withResolvers<void>()
    const kill = spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGINT') interrupted.resolve()
      return true
    })
    const commands = useTaskkill('win32', () => Promise.resolve(1))
    const result = await connectStdio('close-after-interrupt', await server('ready'))
    const pid = await readFile(join(root, 'pid'), 'utf8')
    const cleanup = result.cleanup()
    await Promise.race([interrupted.promise, cleanup])
    await result.client.close()
    await cleanup

    expect(commands).toEqual([[TASKKILL, '/PID', pid, '/T', '/F']])
    expect(kill.mock.calls).toEqual([[Number(pid), 'SIGINT']])
  })
})

describe('stdio MCP server cleanup on Windows', () => {
  beforeEach(mockStdioProcess)

  test.each([{ exitCode: 0, signalCode: null }, { exitCode: null, signalCode: 'SIGTERM' }])(
    'an exited child with open stdio no longer owns its PID (%j)',
    async status => {
      const kills = recordProcessKills()
      const taskkill = useTaskkill('win32', () => Promise.resolve(1))
      const open = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
      const result = await connectStdio('exited-before-stream-close', { command: 'node', args: ['server.js'] })
      const transport = open.mock.calls[0]?.[0]
      if (!(transport instanceof StdioClientTransport)) throw new Error('Expected a stdio transport')
      // SDK 1.32 retains this handle until 'close', which can lag behind 'exit'.
      Reflect.set(transport, '_process', { pid: SERVER_PID, ...status })
      await result.cleanup()
      expect(taskkill).toEqual([])
      expect(kills.signalsTo(SERVER_PID)).toEqual([])
    },
  )

  test('stops the whole server tree instead of terminating only its cmd.exe wrapper', async () => {
    const kills = recordProcessKills()
    const taskkill = useTaskkill('win32', () => Promise.resolve(0))
    const result = await connectStdio('windows-tree-cleanup', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    await result.cleanup()

    expect(taskkill).toEqual([[TASKKILL, '/PID', String(SERVER_PID), '/T', '/F']])
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })

  test('applies to a server configured without `type`', async () => {
    const kills = recordProcessKills()
    const taskkill = useTaskkill('win32', () => Promise.resolve(0))
    const result = await connectStdio('windows-untyped-tree-cleanup', {
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    await result.cleanup()

    expect(taskkill).toEqual([[TASKKILL, '/PID', String(SERVER_PID), '/T', '/F']])
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })

  test('falls back to the per-pid escalation when taskkill fails', async () => {
    const kills = recordProcessKills()
    const taskkill = useTaskkill('win32', () => Promise.resolve(1))
    const result = await connectStdio('windows-tree-fallback', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    await result.cleanup()

    expect(taskkill).toHaveLength(1)
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGINT'])
  })

  test('stays within the cleanup budget and leaves an unfinished taskkill alone', async () => {
    const kills = recordProcessKills()
    const taskkill = useTaskkill('win32', () => new Promise<number>(() => {}))
    const result = await connectStdio('windows-tree-pending', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    const startedAt = Date.now()
    await result.cleanup()
    const elapsedMs = Date.now() - startedAt

    expect(taskkill).toHaveLength(1)
    expect(elapsedMs).toBeLessThan(1_500)
    // Terminating cmd.exe while taskkill is still walking would orphan the
    // node server below it.
    expect(kills.signalsTo(SERVER_PID)).toEqual([])
  })

  test('POSIX keeps the per-pid signal escalation and never runs taskkill', async () => {
    const kills = recordProcessKills()
    const taskkill = useTaskkill('linux', () => Promise.resolve(0))
    const result = await connectStdio('posix-no-tree-cleanup', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'example-mcp'],
    })

    await result.cleanup()

    expect(taskkill).toEqual([])
    expect(kills.signalsTo(SERVER_PID)).toEqual(['SIGINT'])
  })
})
