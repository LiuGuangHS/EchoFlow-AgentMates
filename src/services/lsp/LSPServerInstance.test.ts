import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Location, LocationLink } from 'vscode-languageserver-types'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { formatGoToDefinitionResult } from '../../tools/LSPTool/formatters.js'
import { LSPTool } from '../../tools/LSPTool/LSPTool.js'
import { getCleanupTimeoutMs } from '../../utils/cleanupRegistry.js'
import { AbortError } from '../../utils/errors.js'
import * as commands from '../../utils/execFileNoThrow.js'
import { addPluginScopeToLspServers } from '../../utils/plugins/lspPluginIntegration.js'
import { LspServerConfigSchema } from '../../utils/plugins/schemas.js'
import { withTimeout } from '../../utils/sleep.js'
import * as config from './config.js'
import { createLSPServerInstance, type LSPServerInstance } from './LSPServerInstance.js'
import { createLSPServerManager } from './LSPServerManager.js'
import * as lsp from './manager.js'
import { formatDiagnosticsForAttachment } from './passiveFeedback.js'

test('published diagnostics retain text and ranges from both plain and markup messages', () => {
  const range = { start: { line: 1, character: 3 }, end: { line: 1, character: 6 } }
  const [file] = formatDiagnosticsForAttachment({
    uri: 'sample.ts',
    diagnostics: [
      { message: 'missing name', range, source: 'ts', code: 2304 },
      { message: { kind: 'markdown', value: 'Unused **name**' }, range, severity: 2 },
    ],
  })
  expect(file.uri).toBe('sample.ts')
  expect(file.diagnostics).toMatchObject([
    { message: 'missing name', range, severity: 'Error', source: 'ts', code: '2304' },
    { message: 'Unused **name**', range, severity: 'Warning' },
  ])
})

test('server requests and notifications registered before and after start survive a restart', async () => {
  const workspaceFolder = await mkdtemp(join(tmpdir(), 'lsp-restart-'))
  const script = `
    const rpc = require(process.argv[1])
    const client = rpc.createMessageConnection(process.stdin, process.stdout)
    client.onRequest('initialize', () => ({ capabilities: {} }))
    client.onRequest('check', async () => {
      await client.sendNotification('progress', { stage: 'ready' })
      return client.sendRequest('workspace/configuration', { items: [{ section: 'typescript' }] })
    })
    client.onRequest('shutdown', () => null)
    client.onNotification('exit', () => process.exit(0))
    client.listen()
  `
  const server = createLSPServerInstance('fixture', {
    command: 'node',
    args: ['-e', script, require.resolve('vscode-jsonrpc/node')],
    workspaceFolder,
    extensionToLanguage: { '.ts': 'typescript' },
    transport: 'stdio',
    scope: 'dynamic',
    source: 'fixture',
    startupTimeout: 5000,
  })
  const progress: unknown[] = []
  try {
    server.onRequest('workspace/configuration', (params: { items: { section: string }[] }) =>
      params.items.map(item => item.section))
    await server.start()
    server.onNotification('progress', value => progress.push(value))
    expect(await server.sendRequest('check', {})).toEqual(['typescript'])
    await server.restart()
    expect(await server.sendRequest('check', {})).toEqual(['typescript'])
    expect(progress).toEqual([{ stage: 'ready' }, { stage: 'ready' }])
  } finally {
    try {
      await server.stop()
    } finally {
      await rm(workspaceFolder, { recursive: true, force: true })
    }
  }
}, 15_000)

async function lifecycleFixture(blockInitialization = false) {
  const workspaceFolder = await mkdtemp(join(tmpdir(), 'lsp-lifecycle-'))
  const script = `
    const rpc = require(process.argv[1])
    const client = rpc.createMessageConnection(process.stdin, process.stdout)
    const files = []
    const events = []
    let ready = false
    client.onRequest('initialize', async ({ initializationOptions }) => {
      await client.sendNotification('pending', { pid: process.pid })
      if (initializationOptions.fail) throw new Error('invalid initialization options')
      if (initializationOptions.block) return new Promise(() => {})
      if (initializationOptions.gate) await client.sendRequest('ready')
      if (initializationOptions.delay) await new Promise(resolve => setTimeout(resolve, initializationOptions.delay))
      return { capabilities: {} }
    })
    client.onNotification('initialized', () => { ready = true })
    client.onNotification('textDocument/didOpen', ({ textDocument }) => {
      files.push(textDocument.text)
      events.push(['open', textDocument.version, textDocument.text])
    })
    client.onNotification('textDocument/didChange', ({ textDocument, contentChanges }) => {
      events.push(['change', textDocument.version, contentChanges[0].text])
    })
    client.onNotification('textDocument/didSave', () => events.push(['save']))
    client.onNotification('textDocument/didClose', () => events.push(['close']))
    client.onRequest('events', () => events)
    client.onRequest('files', () => files)
    client.onRequest('quit', () => process.exit(0))
    client.onRequest('stopReading', ({ resumeAfter }) => {
      process.stdin.pause()
      if (resumeAfter) setTimeout(() => process.stdin.resume(), resumeAfter)
      else setTimeout(() => process.exit(0), 8000)
      return process.pid
    })
    client.onRequest('retry', () => {
      events.push(['attempt'])
      if (events.length === 1) return new rpc.ResponseError(-32801, 'content modified')
      return events.length
    })
    client.onRequest('textDocument/hover', async ({ replyOnCancel }, token) => {
      events.push(['hover'])
      const reply = Promise.withResolvers()
      token.onCancellationRequested(() => {
        if (replyOnCancel) reply.resolve(null)
        return client.sendNotification('cancelled', {})
      })
      await client.sendNotification('waiting', {})
      return reply.promise
    })
    client.onRequest('textDocument/definition', ({ textDocument, position }) => [{
      uri: textDocument.uri, range: { start: position, end: position },
    }])
    client.onRequest('textDocument/documentSymbol', async ({ workDoneToken }) => {
      if (!workDoneToken) throw new Error('missing progress token')
      for (const value of [
        { kind: 'begin', title: 'Indexing' }, { kind: 'report', percentage: 25 },
        { kind: 'report', percentage: 75 }, { kind: 'end' },
      ]) {
        await client.sendNotification('$/progress', { token: workDoneToken, value })
        await new Promise(resolve => setTimeout(resolve, 180))
      }
      return []
    })
    let ignoreExit = false
    let ignoreShutdown = false
    client.onRequest('ignoreExit', ({ blockShutdown }) => {
      ignoreExit = true
      ignoreShutdown = blockShutdown
      process.on('SIGTERM', () => {})
      setTimeout(() => process.exit(0), 8000)
      return process.pid
    })
    client.onRequest('shutdown', () => {
      if (!ready) throw new Error('shutdown before initialization')
      if (ignoreShutdown) return new Promise(() => {})
      return null
    })
    client.onNotification('exit', () => {
      if (!ignoreExit) process.exit(0)
    })
    client.listen()
  `
  const manager = createLSPServerManager()
  using configs = spyOn(config, 'getAllLspServers').mockResolvedValue({
    servers: { fixture: {
      command: 'node',
      args: ['-e', script, require.resolve('vscode-jsonrpc/node')],
      workspaceFolder,
      extensionToLanguage: { '.ts': 'typescript' },
      transport: 'stdio',
      scope: 'dynamic',
      source: 'fixture',
      initializationOptions: { block: blockInitialization },
      startupTimeout: blockInitialization ? 1500 : 5000,
    } },
  })
  const file = join(workspaceFolder, 'fixture.ts')
  async function dispose() {
    try {
      await manager.shutdown()
    } finally {
      await rm(workspaceFolder, { recursive: true, force: true })
    }
  }
  try {
    await manager.initialize()
    const server = manager.getServerForFile(file)
    if (!server) throw new Error('fixture server missing')
    return { manager, server, file, [Symbol.asyncDispose]: dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

test('concurrent callers wait for the same initialization and reopen documents after a restart', async () => {
  await using fixture = await lifecycleFixture()
  const { server, manager, file } = fixture
  const starts: unknown[] = []
  server.onNotification('pending', params => starts.push(params))
  const [first, second] = await Promise.all([
    manager.ensureServerStarted(file),
    manager.sendRequest(file, 'files', {}),
    server.start().then(() => expect(server.isHealthy()).toBe(true)),
  ])
  expect(first).toBe(server)
  expect(second).toEqual([])
  expect(starts).toHaveLength(1)
  await manager.openFile(file, 'original')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['original'])
  await server.restart()
  expect(manager.isFileOpen(file)).toBe(false)
  await manager.changeFile(file, 'updated')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['updated'])
  expect(starts).toHaveLength(2)
}, 15_000)

test('concurrent reads and writes open once and preserve save order during startup', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, file } = fixture
  // FileEditTool and FileWriteTool call changeFile and saveFile back to back.
  await Promise.all([
    manager.changeFile(file, 'first'),
    manager.saveFile(file),
    manager.openFile(file, 'first'),
    manager.changeFile(file, 'second'),
    manager.changeFile(file, 'third'),
    manager.saveFile(file),
  ])
  await Promise.all([manager.closeFile(file), manager.closeFile(file)])
  expect(manager.isFileOpen(file)).toBe(false)
  await manager.openFile(file, 'new')
  expect(await manager.sendRequest(file, 'events', {})).toEqual([
    ['open', 1, 'first'], ['save'], ['change', 2, 'second'],
    ['change', 3, 'third'], ['save'], ['close'], ['open', 1, 'new'],
  ])
})

test('an immediate stop before the spawn event can be followed by a clean start', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  const pending = Promise.allSettled([server.start(), server.stop(), server.stop()])
  expect((await withTimeout(pending, 2000, 'start did not settle')).map(item => item.status))
    .toEqual(['rejected', 'fulfilled', 'fulfilled'])
  expect(server.state).toBe('stopped')
  await server.start()
  expect(server.isHealthy()).toBe(true)
})

test('shutdown interrupts initialization and settles all waiting callers', async () => {
  await using fixture = await lifecycleFixture(true)
  const { manager, server, file } = fixture
  const pending = Promise.withResolvers<void>()
  server.onNotification('pending', () => pending.resolve())
  const result = Promise.allSettled([manager.ensureServerStarted(file), server.start()])
  await withTimeout(pending.promise, 1400, 'server failed to start')
  await manager.shutdown()
  expect(server.state).toBe('stopped')
  expect((await result).map(item => item.status)).toEqual(['rejected', 'rejected'])
  expect(manager.getServerForFile(file)).toBeUndefined()
})

test('stop waits for an unresponsive child to exit before resolving', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  await server.start()
  const pid = await server.sendRequest<number>('ignoreExit', {})
  await server.stop()
  expect(() => process.kill(pid, 0)).toThrow()
  expect(server.state).toBe('stopped')
}, 10_000)

test('an initialization timeout releases the connection before an immediate retry', async () => {
  await using fixture = await lifecycleFixture(true)
  const { server } = fixture
  await expect(server.start()).rejects.toThrow('timed out')
  expect(server.state).toBe('error')
  server.config.initializationOptions = { block: false }
  await server.start()
  expect(await server.sendRequest('files', {})).toEqual([])
  expect(server.lastError).toBeUndefined()
}, 10_000)

test('unexpected clean process exit rejects the pending request and allows a fresh start', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await manager.ensureServerStarted(file)
  await expect(withTimeout(manager.sendRequest(file, 'quit', {}), 2000, 'hung request'))
    .rejects.toThrow('LSP request')
  expect(server.state).toBe('error')
  expect(await manager.sendRequest(file, 'files', {})).toEqual([])
}, 10_000)

// Keep real timers and stdio, accelerating only the long production deadlines.
function shortenLongDeadlines() {
  const original = globalThis.setTimeout
  return spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(original, {
    apply(target, receiver, [callback, delay, ...args]) {
      const ms = delay === 60_000 || delay === 300_000 ? 500 : delay
      return Reflect.apply(target, receiver, [callback, ms, ...args])
    },
  }))
}

test('a missing startup timeout still bounds the shared handshake and permits recovery', async () => {
  await using fixture = await lifecycleFixture(true)
  const { manager, server, file } = fixture
  delete server.config.startupTimeout
  using clock = shortenLongDeadlines()
  const pending = Promise.allSettled([
    manager.changeFile(file, 'draft'), manager.saveFile(file), manager.sendRequest(file, 'files', {}),
  ])
  const results = await withTimeout(pending, 2000, 'unbounded initialization')
  expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
  expect(server.lastError?.message).toContain('timed out')
  server.config.initializationOptions = {}
  await manager.changeFile(file, 'recovered')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['recovered'])
})

test('a longer explicit startup timeout takes precedence over the default', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  server.config.startupTimeout = 90_000
  server.config.initializationOptions = { delay: 700 }
  using clock = shortenLongDeadlines()
  await server.start()
  expect(server.isHealthy()).toBe(true)
})

test('queued edits share one startup failure and subsequent attempts honor maxRestarts', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  server.config.maxRestarts = 1
  server.config.initializationOptions = { fail: true }
  const starts: unknown[] = []
  server.onNotification('pending', params => starts.push(params))
  const edits = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => [
    manager.changeFile(file, String(i)), manager.saveFile(file),
  ]).flat())
  expect(starts).toHaveLength(1)
  expect(edits.every(edit => edit.status === 'rejected')).toBe(true)
  expect(server.lastError?.message).toContain('invalid initialization options')
  expect(LSPTool.isEnabled()).toBe(true)
  // Bun's .rejects matcher waits synchronously and can stall the stdio
  // handshake. Let the request settle before checking its original rejection.
  const retry = manager.changeFile(file, 'retry')
  await Promise.allSettled([retry])
  await expect(retry).rejects.toThrow('invalid initialization options')
  await expect(manager.changeFile(file, 'again')).rejects.toThrow('exceeded max')
  expect(starts).toHaveLength(2)
  expect(LSPTool.isEnabled()).toBe(false)
})

test('a recoverable clean exit keeps the LSP tool available for the next read', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  server.config.maxRestarts = 1
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  expect(LSPTool.isEnabled()).toBe(true)
  const quit = manager.sendRequest(file, 'quit', {})
  await Promise.allSettled([quit])
  await expect(quit).rejects.toThrow('LSP request')
  expect(server.state).toBe('error')
  expect(LSPTool.isEnabled()).toBe(true)
  await manager.openFile(file, 'fresh')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['fresh'])
})

test('a previously cancelled open never queues stale content or starts a server', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await expect(manager.openFile(file, 'stale', AbortSignal.abort())).rejects.toBeInstanceOf(AbortError)
  expect(server.state).toBe('stopped')
  await manager.openFile(file, 'current')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['current'])
})

test('cancelling a live LSP tool request sends cancellation and frees only its caller', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  await writeFile(file, 'const value = 1')
  const waiting = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  server.onNotification('waiting', () => waiting.resolve())
  server.onNotification('cancelled', () => cancelled.resolve())
  const context = createToolUseContext(getDefaultAppState())
  const call = await loadToolCaller()
  const request = call(LSPTool, { operation: 'hover', filePath: file, line: 1, character: 7 }, context)
  await withTimeout(waiting.promise, 2000, 'hover never arrived')
  context.abortController.abort()
  await expect(withTimeout(request, 1000, 'tool hung')).rejects.toBeInstanceOf(AbortError)
  await withTimeout(cancelled.promise, 1000, 'server never received cancellation')
  expect(await manager.sendRequest(file, 'events', {})).toEqual([
    ['open', 1, 'const value = 1'], ['hover'],
  ])
})

test('a cancelled tool stops waiting without interrupting a shared handshake', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  await writeFile(file, 'const value = 1')
  const gate = Promise.withResolvers<null>()
  server.config.initializationOptions = { gate: true }
  server.onRequest('ready', () => gate.promise)
  const pending = Promise.withResolvers<void>()
  server.onNotification('pending', () => pending.resolve())
  const context = createToolUseContext(getDefaultAppState())
  const call = await loadToolCaller()
  const request = call(LSPTool, { operation: 'hover', filePath: file, line: 1, character: 7 }, context)
  await withTimeout(pending.promise, 1200, 'no initialize request')
  const other = Promise.allSettled([manager.sendRequest(file, 'events', {})])
  context.abortController.abort()
  try {
    await expect(withTimeout(request, 500, 'waiting for shared start')).rejects.toBeInstanceOf(AbortError)
    expect(server.state).toBe('starting')
  } finally {
    gate.resolve(null)
  }
  expect(await other).toEqual([
    { status: 'fulfilled', value: [['open', 1, 'const value = 1']] },
  ])
})

test('cancelling a tool during result filtering aborts the git check and discards the result', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  await writeFile(file, 'const value = 1')
  await server.start()
  const context = createToolUseContext(getDefaultAppState())
  const call = await loadToolCaller()
  const run = commands.execFileNoThrowWithCwd
  using check = spyOn(commands, 'execFileNoThrowWithCwd').mockImplementationOnce((cmd, args, options) => {
    const pending = run(cmd, args, { ...options, cwd: dirname(file) })
    context.abortController.abort()
    return pending
  })
  await expect(call(LSPTool, {
    operation: 'goToDefinition', filePath: file, line: 1, character: 7,
  }, context)).rejects.toBeInstanceOf(AbortError)
  expect(check.mock.calls[0]?.[2]?.abortSignal).toBe(context.abortController.signal)
})

test('a long LSP tool request can report progress past the idle deadline', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  await writeFile(file, 'const value = 1')
  await server.start()
  const call = await loadToolCaller()
  using clock = shortenLongDeadlines()
  const result = await call(LSPTool, {
    operation: 'documentSymbol', filePath: file, line: 1, character: 1,
  }, createToolUseContext(getDefaultAppState()))
  expect(result.data.result).toContain('No symbols found in document')
})

test('a silent request times out once without replaying it or blocking later requests', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await server.start()
  const cancelled = Promise.withResolvers<void>()
  server.onNotification('cancelled', () => cancelled.resolve())
  using clock = shortenLongDeadlines()
  const request = manager.sendRequest(file, 'textDocument/hover', {})
  await expect(withTimeout(request, 2000, 'unbounded request')).rejects.toThrow('timed out')
  await withTimeout(cancelled.promise, 1000, 'missing timeout cancellation')
  expect(await manager.sendRequest(file, 'events', {})).toEqual([['hover']])
  await Bun.sleep(650)
  expect(server.state).toBe('error')
})

async function cancelHover(server: LSPServerInstance, replyOnCancel = false) {
  const waiting = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  server.onNotification('waiting', () => waiting.resolve())
  server.onNotification('cancelled', () => cancelled.resolve())
  const controller = new AbortController()
  const request = server.sendRequest('textDocument/hover', { replyOnCancel }, controller.signal)
  await withTimeout(waiting.promise, 1000, 'hover never arrived')
  controller.abort()
  await expect(request).rejects.toBeInstanceOf(AbortError)
  await withTimeout(cancelled.promise, 1000, 'missing hover cancellation')
}

test('a partial set of late replies preserves concurrent work and the next tool reopens the file', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  using current = spyOn(lsp, 'getLspServerManager').mockReturnValue(manager)
  const call = await loadToolCaller()
  await writeFile(file, 'const value = 2')
  await manager.openFile(file, 'original')
  const pid = await server.sendRequest<number>('ignoreExit', {})
  using clock = shortenLongDeadlines()
  const [symbols] = await Promise.all([
    server.sendRequest('textDocument/documentSymbol', { workDoneToken: 'busy' }),
    cancelHover(server),
  ])
  expect(symbols).toEqual([])
  await cancelHover(server, true)
  await Bun.sleep(650)
  expect(server.state).toBe('error')
  expect(manager.isFileOpen(file)).toBe(false)
  const result = await call(LSPTool, {
    operation: 'documentSymbol', filePath: file, line: 1, character: 1,
  }, createToolUseContext(getDefaultAppState()))
  expect(result.data.result).toContain('No symbols found in document')
  expect(await manager.sendRequest(file, 'events', {})).toEqual([['open', 1, 'const value = 2']])
  expect(() => process.kill(pid, 0)).toThrow()
})

test('an unanswered cancellation lets a blocked change and queued save finish before recovery', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await manager.openFile(file, 'original')
  {
    using clock = shortenLongDeadlines()
    await cancelHover(server)
    await server.sendRequest('stopReading', { resumeAfter: 750 })
  }
  const change = manager.changeFile(file, 'x'.repeat(1024 * 1024))
  const save = manager.saveFile(file)
  const events = manager.sendRequest<Array<[string, ...unknown[]]>>(file, 'events', {})
  const [, , received] = await Promise.all([change, save, events])
  expect(received?.map(event => event[0])).toEqual(['open', 'hover', 'change', 'save'])
})

test('a late response keeps the connection alive and cleanup cannot cross a restart', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  await server.start()
  using clock = shortenLongDeadlines()
  await cancelHover(server, true)
  await Bun.sleep(650)
  expect(await server.sendRequest('events', {})).toEqual([['hover']])
  await cancelHover(server)
  await server.stop()
  expect(server.state).toBe('stopped')
  await server.start()
  await Bun.sleep(650)
  expect(await server.sendRequest('events', {})).toEqual([])
})

test('a stalled document write releases queued saves and reads and can recover', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await server.start()
  const pid = await server.sendRequest<number>('stopReading', {})
  using clock = shortenLongDeadlines()
  const pending = Promise.allSettled([
    manager.changeFile(file, 'x'.repeat(1024 * 1024)),
    manager.saveFile(file),
    manager.sendRequest(file, 'files', {}),
  ])
  const results = await withTimeout(pending, 2000, 'stalled document queue')
  expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
  expect(server.state).toBe('error')
  await server.stop()
  expect(() => process.kill(pid, 0)).toThrow()
  await manager.changeFile(file, 'new')
  expect(await manager.sendRequest(file, 'files', {})).toEqual(['new'])
})

test.each([false, true])('automatic recovery reaps the failed child before proceeding (shutdown=%p)', async shutdown => {
  await using fixture = await lifecycleFixture()
  const { manager, server, file } = fixture
  await server.start()
  await server.sendRequest('ignoreExit', {})
  const pid = await server.sendRequest<number>('stopReading', {})
  using clock = shortenLongDeadlines()
  await expect(manager.changeFile(file, 'x'.repeat(1024 * 1024))).rejects.toThrow('timed out')

  const starts: unknown[] = []
  server.onNotification('pending', params => starts.push(params))
  const recovery = manager.sendRequest(file, 'events', {})
  if (shutdown) {
    const results = await Promise.allSettled([recovery, manager.shutdown()])
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(server.state).toBe('stopped')
  } else {
    expect(await recovery).toEqual([])
  }
  expect(starts).toHaveLength(shutdown ? 0 : 1)
  expect(() => process.kill(pid, 0)).toThrow()
})

test('ContentModified still retries on the same connection', async () => {
  await using fixture = await lifecycleFixture()
  const { manager, file } = fixture
  expect(await manager.sendRequest(file, 'retry', {})).toBe(2)
})

test('ContentModified backoff never replays a request on a replacement server', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  await server.start()
  const pending = Promise.allSettled([server.sendRequest('retry', {})])
  expect(await server.sendRequest('events', {})).toEqual([['attempt']])
  await server.restart()
  expect((await pending)[0].status).toBe('rejected')
  expect(await server.sendRequest('events', {})).toEqual([])
})

test('an unanswered shutdown reaps the child within the CLI cleanup budget', async () => {
  await using fixture = await lifecycleFixture()
  const { server } = fixture
  await server.start()
  const pid = await server.sendRequest<number>('ignoreExit', { blockShutdown: true })
  const stopping = server.stop()
  try {
    await expect(withTimeout(stopping, getCleanupTimeoutMs(), 'missed cleanup budget'))
      .rejects.toThrow('timed out during shutdown')
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    await stopping.catch(() => {})
  }
}, 10_000)

test.each([true, false])('manager shutdown wins concurrent restarts (running=%p)', async running => {
  await using fixture = await lifecycleFixture()
  const { manager, server } = fixture
  const starts: unknown[] = []
  server.onNotification('pending', params => starts.push(params))
  if (running) await server.start()
  try {
    const results = await Promise.allSettled([server.restart(), manager.shutdown(), server.restart()])
    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'rejected'])
    expect(starts).toHaveLength(running ? 1 : 0)
    expect(server.state).toBe('stopped')
    expect(manager.getAllServers().size).toBe(0)
  } finally {
    await server.stop()
  }
})

test.each([false, true])('global shutdown owns all children across plugin refresh (refresh first=%p)', async refreshFirst => {
  await using fixture = await lifecycleFixture()
  const { file } = fixture
  using configs = spyOn(config, 'getAllLspServers').mockResolvedValue({
    servers: { fixture: fixture.server.config },
  })
  lsp.initializeLspServerManager()
  await lsp.waitForInitialization()
  const server = lsp.getLspServerManager()?.getServerForFile(file)
  try {
    if (!server) throw new Error('missing global fixture server')
    await server.start()
    const pid = await server.sendRequest<number>('ignoreExit', {})
    if (refreshFirst) {
      lsp.reinitializeLspServerManager()
      await lsp.waitForInitialization()
      expect(lsp.isLspConnected()).toBe(true)
    }
    const closing = lsp.shutdownLspServerManager()
    if (!refreshFirst) lsp.reinitializeLspServerManager()
    await lsp.waitForInitialization()
    const replacement = lsp.getLspServerManager()
    try {
      await replacement?.changeFile(file, 'during shutdown')
      await withTimeout(closing, getCleanupTimeoutMs(), 'missed cleanup budget')
      expect(() => process.kill(pid, 0)).toThrow()
      expect(replacement).toBeUndefined()
      expect(lsp.getInitializationStatus().status).toBe('not-started')
    } finally {
      await replacement?.shutdown()
      await closing
    }
  } finally {
    await lsp.shutdownLspServerManager()
    await server?.stop()
  }
})

test('a plugin can query the installed TypeScript language server over stdio', async () => {
  const workspaceFolder = await mkdtemp(join(tmpdir(), 'typescript-lsp-'))
  try {
    const path = join(workspaceFolder, 'sample.ts')
    const text = 'const count = 42\nexport const total = count\n'
    await writeFile(path, text)
    await writeFile(join(workspaceFolder, 'tsconfig.json'), '{"files":["sample.ts"]}')
    const compiler = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')
    const config = LspServerConfigSchema().parse({
      command: 'node',
      args: [compiler, '--lsp', '--stdio'],
      extensionToLanguage: { '.ts': 'typescript' },
      workspaceFolder,
      startupTimeout: 10_000,
    })
    const servers = addPluginScopeToLspServers({ ts: config }, 'example')
    const name = 'plugin:example:ts'
    const server = createLSPServerInstance(name, servers[name])
    expect(server.config).toMatchObject({ transport: 'stdio', scope: 'dynamic', source: 'example' })
    expect(server.state).toBe('stopped')
    try {
      await server.start()
      expect(server.isHealthy()).toBe(true)
      const uri = pathToFileURL(path).href
      await server.sendNotification('textDocument/didOpen', {
        textDocument: { uri, languageId: 'typescript', version: 1, text },
      })
      const locations = await server.sendRequest<Location | Location[] | LocationLink[] | null>('textDocument/definition', {
        textDocument: { uri },
        position: { line: 1, character: 22 },
      })
      expect(formatGoToDefinitionResult(locations, workspaceFolder)).toBe('Defined in sample.ts:1:7')
      await server.sendNotification('textDocument/didClose', { textDocument: { uri } })
    } finally {
      await server.stop()
    }
    expect(server.state).toBe('stopped')
    expect(server.isHealthy()).toBe(false)
  } finally {
    await rm(workspaceFolder, { recursive: true, force: true })
  }
}, 20_000)
