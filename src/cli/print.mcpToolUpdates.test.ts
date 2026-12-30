import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { startMockLlmServer, type RecordedRequest } from '../../scripts/quality-gate/mock-llm/server.js'
import type { SDKControlRequestInner, SDKControlResponse } from '../entrypoints/sdk/controlTypes.js'

// The files only signal when to change state. Discovery, notifications and
// the ping after each response all travel over the real MCP stdio transport.
const fixture = String.raw`
const { existsSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const file = name => join(__dirname, name)
const mark = name => writeFileSync(file(name), '')
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const role = process.argv[2]
let phase = role === 'initial' && existsSync(file('reconnect')) ? 'reconnected' : role
const live = 'running-' + process.pid
mark(live)
process.on('exit', () => {
  if (role === 'slow') mark('slow-closed')
  rmSync(file(live), { force: true })
})

function when(name, action) {
  const timer = setInterval(() => {
    if (!existsSync(file(name))) return
    clearInterval(timer)
    action()
  }, 10)
  timer.unref()
}

function tool(name) {
  return {
    name, description: 'Fixture ' + phase,
    inputSchema: {
      type: 'object', required: ['version'],
      properties: { version: {
        type: 'string', enum: [phase],
        ...(phase === 'large' && { description: ' detailed'.repeat(2400) }),
      } },
    },
  }
}

if (role === 'catalog') {
  when('prompts', () => {
    phase = 'prompts'
    send({ method: 'notifications/prompts/list_changed' })
  })
} else if (role === 'paged') {
  for (const change of ['partial', 'repeated', 'complete']) {
    when(change, () => {
      phase = change
      send({ method: 'notifications/tools/list_changed' })
    })
  }
} else if (phase === 'initial' || phase === 'reconnected') {
  if (phase === 'initial') when('disconnect', () => process.exit(0))
  const changes = phase === 'initial' ? ['updated', 'error', 'large', 'small', 'empty'] : ['empty', 'restored']
  for (const change of changes) {
    when(change, () => {
      phase = change
      send({ method: 'notifications/tools/list_changed' })
    })
  }
}

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, id, params } = JSON.parse(line)
  if (id === undefined) return
  if (!method && id === 'seen-' + phase) {
    mark(id)
  } else if (method === 'initialize') {
    const initialize = () => send({ id, result: {
      protocolVersion: params.protocolVersion,
      capabilities: role === 'catalog' ? { prompts: { listChanged: true } } : { tools: { listChanged: true } },
      serverInfo: { name: role, version: '1' },
    } })
    if (role === 'slow') {
      mark('waiting')
      when('release', initialize)
    } else {
      initialize()
    }
  } else if (method === 'prompts/list' && role === 'catalog') {
    if (!params?.cursor) {
      send({ id, result: { prompts: [], nextCursor: 'page two' } })
    } else {
      send({ id, result: { prompts: [{ name: phase === 'prompts' ? 'current' : 'retired' }] } })
      send({ id: 'seen-' + phase, method: 'ping' })
    }
  } else if (method === 'tools/list' && role === 'paged') {
    const nextCursor = 'opaque/+ token = ' + phase
    if (params?.cursor === undefined) {
      send({ id, result: { tools: [tool('first')], nextCursor } })
      return
    }
    if (params.cursor !== nextCursor || phase === 'partial') {
      send({ id, error: { code: -32603, message: 'Page unavailable' } })
    } else if (phase === 'repeated') {
      send({ id, result: { tools: [], nextCursor } })
    } else {
      send({ id, result: { tools: [tool('last')] } })
    }
    send({ id: 'seen-' + phase, method: 'ping' })
  } else if (method === 'tools/list') {
    if (phase === 'error') {
      send({ id, error: { code: -32603, message: 'Fixture list unavailable' } })
    } else {
      const tools = phase === 'empty' ? [] : [tool('lookup')]
      if (['initial', 'slow', 'large', 'small'].includes(phase)) tools.push(tool('retired'))
      if (phase === 'updated') tools.push(tool('added'))
      send({ id, result: { tools } })
    }
    send({ id: 'seen-' + phase, method: 'ping' })
  } else {
    send({ id, error: { code: -32601, message: 'Unknown fixture method' } })
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
`

type Session = {
  control(request: SDKControlRequestInner): Promise<Record<string, unknown> | undefined>
  turn(label: string, toolName?: string): Promise<string[]>
  notify(phase: string): Promise<boolean>
  signal(name: string): Promise<void>
  waitForFile(...names: string[]): Promise<void>
  server(role: string): { type: 'stdio'; command: string; args: string[] }
  waitForStatus(name: string, status: string): Promise<void>
  sdk: ReturnType<typeof sdkHost>
  requests: RecordedRequest[]
  counts: string[]
}

// Act as the SDK on the other end of stream-json. Holding one initialize
// response lets us distinguish progress on another server from a global wait.
function sdkHost() {
  const versions = new Map<string, string>()
  const held = new Set<string>()
  const pending = new Map<string, () => void>()
  const lists = new Map<string, number>()
  const cancelled = new Set<string>()
  const methods: string[] = []
  function reply(
    request: { server_name: string; message: { method: string; id?: number; params?: { protocolVersion?: string } } },
    respond: (value?: unknown) => void,
  ) {
    const { server_name: name, message } = request
    methods.push(name + '/' + message.method)
    const result = (result: unknown) => respond({ jsonrpc: '2.0', id: message.id, result })
    if (message.method === 'initialize') {
      const initialize = () => result({
        protocolVersion: message.params?.protocolVersion,
        capabilities: name === 'catalog'
          ? { prompts: { listChanged: true }, resources: { listChanged: true } }
          : { tools: { listChanged: true } },
        serverInfo: { name, version: '1' },
      })
      if (held.has(name)) pending.set(name, initialize)
      else initialize()
    } else if (message.method === 'prompts/list') {
      lists.set(name, (lists.get(name) ?? 0) + 1)
      result({ prompts: [{ name: versions.get(name) ?? 'old' }] })
    } else if (message.method === 'resources/list') {
      result({ resources: [{ name: 'sample', uri: 'fixture://sample' }] })
    } else if (message.method === 'tools/list') {
      lists.set(name, (lists.get(name) ?? 0) + 1)
      const version = versions.get(name) ?? name
      result({ tools: [{
        name: 'Read', description: 'Read ' + version,
        inputSchema: { type: 'object', properties: { version: { type: 'string', enum: [version] } } },
      }] })
    } else if (message.id === undefined) {
      respond(name === 'first' ? undefined : {})
    } else {
      respond({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unexpected SDK method' } })
    }
  }
  function release(name: string) {
    held.delete(name)
    pending.get(name)?.()
    pending.delete(name)
  }
  return { versions, held, pending, lists, methods, reply, release, cancelled }
}

async function withPrint(
  mode: 'pipe' | 'desktop' | 'sdk' | 'search' | 'auto' | 'paged' | 'catalog',
  exercise: (session: Session) => Promise<void>,
  denied: string[] = [],
) {
  const home = await mkdtemp(join(tmpdir(), 'print-mcp-tools-'))
  const script = join(home, 'fixture.cjs')
  const server = (role: string) => ({ type: 'stdio' as const, command: process.execPath, args: [script, role] })
  const responses = new Map<string, SDKControlResponse['response']>()
  const results: { is_error: boolean }[] = []
  const sdk = sdkHost()
  let failure = ''
  let stderr = ''
  let send: (message: unknown) => void
  function receive(line: string) {
    if (!line.trim()) return
    try {
      const event = JSON.parse(line)
      if (event.type === 'control_response') responses.set(event.response.request_id, event.response)
      if (event.type === 'control_cancel_request') sdk.cancelled.add(event.request_id)
      if (event.type === 'control_request' && event.request.subtype === 'mcp_message') {
        sdk.reply(event.request, mcp_response => send({
          type: 'control_response',
          response: { request_id: event.request_id, subtype: 'success', response: { mcp_response } },
        }))
      }
      if (event.type === 'result') results.push(event)
    } catch {
      failure = 'Invalid CLI stream-json frame'
    }
  }

  let socket: Bun.ServerWebSocket | undefined
  const searchMode = mode === 'search' ? 'true' : mode === 'auto' ? 'auto:1' : 'false'
  let select = mode === 'search'
  const counts: string[] = []
  const model = startMockLlmServer(request => {
    if (select && request.tools?.some(tool => tool.name === 'ToolSearch')) {
      select = false
      return {
        kind: 'message', stopReason: 'tool_use',
        content: [{ type: 'tool_use', name: 'ToolSearch', id: 'discover', input: { query: 'select:mcp__board__lookup' } }],
      }
    }
    return { kind: 'message', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' }
  }, request => {
    const tool = request.tools?.find(item => item.name === 'mcp__board__lookup')
    if (!tool) return 12
    counts.push(String(tool.input_schema?.properties?.version?.enum?.[0]))
    return JSON.stringify(tool).length > 10_000 ? 18_000 : 1000
  })
  try {
    await writeFile(script, fixture)
    const bridge = mode === 'desktop' ? Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(req, srv) {
        return srv.upgrade(req) ? undefined : new Response('Expected SDK socket', { status: 400 })
      },
      websocket: {
        open(ws) { socket = ws },
        message(_ws, data) { data.toString().split('\n').forEach(receive) },
      },
    }) : undefined
    try {
      const env = createSandboxedTestEnvironment(home, {
        NODE_ENV: 'production', CI: '1', CALLER_DIR: home, ECHOFLOW_SKIP_DOTENV: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: searchMode,
        ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        ...(bridge && { ECHOFLOW_DESKTOP_AWAIT_MCP: '1', ECHOFLOW_DESKTOP_AWAIT_MCP_TIMEOUT_MS: '25' }),
        ...(mode === 'sdk' && { CLAUDE_AGENT_SDK_MCP_NO_PREFIX: '1' }),
      })
      const mcpServers = bridge || mode === 'paged' || mode === 'catalog'
        ? { board: server(bridge ? 'slow' : mode) }
        : { board: server('initial'), board__peer: server('peer') }
      // Use the launcher's entrypoint directly so the timeout owns the CLI
      // process and closing its pipes also ends every fixture's stdin.
      const root = join(import.meta.dir, '../..')
      const child = spawn(process.execPath, [
        '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--preload', join(root, 'preload.ts'), join(root, 'src/entrypoints/cli.tsx'),
        ...(searchMode === 'false' ? ['--bare'] : []),
        '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--no-session-persistence', '--no-computer-use', '--strict-mcp-config',
        ...(mode === 'sdk' ? [] : ['--mcp-config', JSON.stringify({ mcpServers })]),
        ...(denied.length ? ['--disallowedTools', ...denied] : []),
        ...(bridge ? ['--sdk-url', 'ws://127.0.0.1:' + bridge.port + '/sdk/fixture'] : []),
      ], { cwd: home, env })
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      child.on('error', error => { failure = error.message })
      child.stdin.on('error', error => { failure = error.message })
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1000) })
      const output = createInterface({ input: child.stdout })
      output.on('line', receive)
      const deadline = Date.now() + 25_000
      async function waitFor(label: string, ready: () => boolean | Promise<boolean>) {
        const end = Math.min(deadline, Date.now() + 10_000)
        while (!await ready()) {
          if (failure || child.exitCode !== null || child.signalCode || Date.now() >= end) {
            const reason = failure || (child.signalCode ?? child.exitCode ?? 'timeout')
            throw new Error(`CLI waiting for ${label}: ${reason}\n${stderr}\nSDK: ${sdk.methods.join(', ')}`)
          }
          await Bun.sleep(10)
        }
      }
      send = message => {
        const line = JSON.stringify(message) + '\n'
        if (socket) socket.send(line)
        else child.stdin.write(line)
      }
      async function control(request: SDKControlRequestInner) {
        const id = crypto.randomUUID()
        send({ type: 'control_request', request_id: id, request })
        await waitFor(request.subtype, () => responses.has(id))
        const response = responses.get(id)!
        if (response.subtype === 'error') throw new Error(request.subtype + ': ' + response.error)
        return response.response
      }
      try {
        if (bridge) await waitFor('SDK connection', () => !!socket)
        await exercise({
          server, control, sdk, requests: model.requests, counts,
          async waitForStatus(name, status) {
            await waitFor(name + ' ' + status, async () => {
              const response = await control({ subtype: 'mcp_status' })
              const servers = response?.mcpServers as Array<{ name: string; status: string }>
              if (status === 'connected' && servers.some(s => s.name === name && s.status === 'failed')) {
                throw new Error('Unexpected connection failure: ' + JSON.stringify({ servers, methods: sdk.methods }))
              }
              return servers.some(s => s.name === name && s.status === status)
            })
          },
          signal: name => writeFile(join(home, name), ''),
          waitForFile: (...names) => waitFor(names.join(' or '), () => names.some(name => existsSync(join(home, name)))),
          async notify(phase) {
            await writeFile(join(home, phase), '')
            const seen = join(home, 'seen-' + phase)
            // Capture the next model request even on a CLI that ignores the notification.
            const end = Date.now() + 2_000
            await waitFor(phase, () => existsSync(seen) || Date.now() >= end)
            return existsSync(seen)
          },
          async turn(label, toolName) {
            const before = model.requests.length
            const index = results.length
            const content = 'Inspect inventory ' + label
            send({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' })
            await waitFor(label, () => results.length > index)
            expect(results[index]?.is_error).toBe(false)
            const request = model.requests.slice(before).find(({ body }) =>
              body.stream && JSON.stringify(body.messages ?? []).includes(content),
            )
            if (!request?.body.tools) throw new Error('No model tool inventory for ' + label)
            return request.body.tools
              .filter(tool => toolName ? tool.name === toolName : tool.name?.startsWith('mcp__board__'))
              .map(tool => tool.name + ':' + (tool.input_schema?.properties?.version?.enum?.join(',') ?? 'native'))
              .sort()
          },
        })
      } finally {
        const kill = setTimeout(() => child.kill('SIGKILL'), 2_000)
        socket?.close(4001, 'Fixture finished')
        child.stdin.end()
        await closed
        clearTimeout(kill)
        output.close()
        const end = Date.now() + 1_500
        while (readdirSync(home).some(file => file.startsWith('running-'))) {
          if (Date.now() >= end) throw new Error('MCP fixture did not exit with the CLI')
          await Bun.sleep(10)
        }
      }
    } finally {
      await bridge?.stop(true)
    }
  } finally {
    await model.stop()
    await rm(home, { recursive: true, force: true })
  }
}

test('print sends refreshed schemas to the next model turn across RPC failure, reconnect and empty lists', async () => {
  await withPrint('pipe', async ({ turn, signal, notify, control }) => {
    const peer = 'mcp__board__peer__lookup:peer'
    expect(await turn('initial')).toEqual(['mcp__board__lookup:initial', peer, 'mcp__board__retired:initial'])
    async function refresh(phase: string, expected: string[]) {
      const acknowledged = await notify(phase)
      expect(await turn(phase)).toEqual(expected)
      expect(acknowledged).toBe(true)
    }
    const updated = ['mcp__board__added:updated', 'mcp__board__lookup:updated', peer]
    await refresh('updated', updated)
    await refresh('error', updated)
    await signal('reconnect')
    await control({ subtype: 'mcp_reconnect', serverName: 'board' })
    expect(await turn('reconnected')).toEqual(['mcp__board__lookup:reconnected', peer])
    await refresh('empty', [peer])
    await refresh('restored', ['mcp__board__lookup:restored', peer])
  })
}, 35_000)

test('print advertises current multi-page prompts after a metadata-only notification', async () => {
  await withPrint('catalog', async ({ control, notify, waitForStatus }) => {
    await waitForStatus('board', 'connected')
    expect(await notify('prompts')).toBe(true)
    const response = await control({ subtype: 'initialize' })
    const commands = response?.commands as Array<{ name: string }>
    expect(commands.map(command => command.name).filter(name => name.startsWith('board:')))
      .toEqual(['board:current (MCP)'])
  })
}, 35_000)

test('print commits only complete paginated tool inventories to the next turn', async () => {
  await withPrint('paged', async ({ turn, notify }) => {
    const initial = ['mcp__board__first:paged', 'mcp__board__last:paged']
    expect(await turn('initial pages')).toEqual(initial)
    for (const phase of ['partial', 'repeated']) {
      expect(await notify(phase)).toBe(true)
      expect(await turn(phase)).toEqual(initial)
    }
    expect(await notify('complete')).toBe(true)
    expect(await turn('updated pages')).toEqual(['mcp__board__first:complete', 'mcp__board__last:complete'])
  })
}, 35_000)

const sdkServers = {
  first: { type: 'sdk', name: 'first' },
  second: { type: 'sdk', name: 'second' },
} as const

test('SDK discovery reads prompts and resources, coalesces early changes and refreshes after a reconnect', async () => {
  await withPrint('sdk', async ({ control, sdk, waitForStatus, turn }) => {
    sdk.held.add('catalog')
    await control({ subtype: 'mcp_set_servers', servers: { catalog: { type: 'sdk', name: 'catalog' } } })
    await waitForStatus('catalog', 'pending')
    for (let i = 0; i < 2; i++) {
      await control({
        subtype: 'mcp_message', server_name: 'catalog',
        message: { jsonrpc: '2.0', method: 'notifications/prompts/list_changed' },
      })
    }
    sdk.release('catalog')
    await waitForStatus('catalog', 'connected')
    expect(sdk.methods).toContain('catalog/resources/list')
    expect(sdk.lists.get('catalog')).toBe(2)
    sdk.versions.set('catalog', 'current')
    await control({ subtype: 'mcp_reconnect', serverName: 'catalog' })
    const response = await control({ subtype: 'initialize' })
    const commands = response?.commands as Array<{ name: string }>
    expect(commands.map(command => command.name).filter(name => name.startsWith('catalog:')))
      .toEqual(['catalog:current (MCP)'])
    expect(await turn('resources', 'ListMcpResourcesTool')).toHaveLength(1)
    await control({ subtype: 'mcp_set_servers', servers: {} })
    expect(await turn('removed resources', 'ListMcpResourcesTool')).toEqual([])
  })
}, 35_000)

test('SDK removal cancels an in-flight reconnect and a late answer cannot replace a new registration', async () => {
  await withPrint('sdk', async ({ control, sdk, waitForStatus, turn }) => {
    const servers = { first: sdkServers.first }
    await control({ subtype: 'mcp_set_servers', servers })
    await waitForStatus('first', 'connected')
    sdk.held.add('first')
    const result = control({ subtype: 'mcp_reconnect', serverName: 'first' })
      .then(() => 'unexpected success', (error: Error) => error.message)
    await waitForStatus('first', 'pending')
    expect(sdk.pending.has('first')).toBe(true)
    await control({ subtype: 'mcp_set_servers', servers: {} })
    expect(await result).toContain('superseded')
    expect(sdk.cancelled.size).toBe(1)
    sdk.held.clear()
    sdk.versions.set('first', 'fresh')
    await control({ subtype: 'mcp_set_servers', servers })
    await waitForStatus('first', 'connected')
    sdk.release('first')
    expect(await turn('replaced', 'Read')).toEqual(['Read:fresh'])
    expect(sdk.lists.get('first')).toBe(2)
  })
}, 35_000)

test('tool search and context reflect the same discovered definition before use, after refresh and after removal', async () => {
  await withPrint('search', async ({ turn, requests, notify, control }) => {
    const name = 'mcp__board__lookup'
    expect(await turn('discover')).toEqual([])
    const selected = requests.find(request => request.body.tools?.some(tool => tool.name === name))
    expect(selected?.body.tools).toContainEqual(expect.objectContaining({
      name, defer_loading: true,
      input_schema: expect.objectContaining({ properties: { version: { type: 'string', enum: ['initial'] } } }),
    }))
    const messages = selected?.body.messages?.flatMap(message =>
      Array.isArray(message.content) ? message.content : [],
    )
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'tool_result', tool_use_id: 'discover',
      content: expect.arrayContaining([expect.objectContaining({ type: 'tool_reference', tool_name: name })]),
    }))
    expect(await notify('updated')).toBe(true)
    expect(await turn('updated')).toEqual([name + ':updated'])
    const context = await control({ subtype: 'get_context_usage', estimateOnly: true })
    expect(context?.mcpTools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name, serverName: 'board', isLoaded: true }),
      expect.objectContaining({ name: 'mcp__board__peer__lookup', serverName: 'board__peer', isLoaded: false }),
    ]))
    expect(await notify('empty')).toBe(true)
    expect(await turn('withdrawn')).toEqual([])
  })
}, 35_000)

test('automatic tool search rechecks changed schemas with the same names and reuses the unchanged count', async () => {
  await withPrint('auto', async ({ turn, counts, notify, requests }) => {
    const name = 'mcp__board__lookup'
    expect(await turn('small start', name)).toEqual([name + ':initial'])
    expect(await notify('large')).toBe(true)
    expect(await turn('large', name)).toEqual([])
    expect(requests.at(-1)?.body.tools?.some(tool => tool.name === 'ToolSearch')).toBe(true)
    const counted = counts.length
    expect(await turn('same', name)).toEqual([])
    expect(counts.length).toBe(counted)
    expect(await notify('small')).toBe(true)
    expect(await turn('small again', name)).toEqual([name + ':small'])
    expect(counts).toEqual(expect.arrayContaining(['initial', 'large', 'small']))
  })
}, 35_000)

test('SDK reconnect and enable read their own control responses while another handshake waits', async () => {
  await withPrint('sdk', async ({ control, sdk, waitForStatus, turn }) => {
    sdk.held.add('second')
    await control({ subtype: 'mcp_set_servers', servers: sdkServers })
    await waitForStatus('first', 'connected')
    expect(sdk.pending.has('second')).toBe(true)
    sdk.versions.set('first', 'reconnected')
    await control({ subtype: 'mcp_reconnect', serverName: 'first' })
    await waitForStatus('first', 'connected')
    expect(sdk.pending.has('second')).toBe(true)
    await control({ subtype: 'mcp_toggle', serverName: 'first', enabled: false })
    await waitForStatus('first', 'disabled')
    sdk.versions.set('first', 'enabled')
    await control({ subtype: 'mcp_toggle', serverName: 'first', enabled: true })
    expect(sdk.lists.get('first')).toBe(3)
    sdk.release('second')
    await waitForStatus('second', 'connected')
    expect(await turn('enabled', 'Read')).toEqual(['Read:enabled'])
  })
}, 35_000)

test.each([
  [[], 'Read:first'],
  [['mcp__first__Read'], 'Read:second'],
  [['mcp__first__Read', 'mcp__second__Read'], 'Read:native'],
] as const)('SDK overrides use registration order after reverse handshake and refresh, deny %j', async (denied, expected) => {
  await withPrint('sdk', async ({ control, sdk, waitForStatus, turn }) => {
    sdk.held.add('first')
    await control({ subtype: 'mcp_set_servers', servers: sdkServers })
    await waitForStatus('second', 'connected')
    sdk.release('first')
    await waitForStatus('first', 'connected')
    expect(await turn('reverse', 'Read')).toEqual([expected])
    sdk.versions.set('first', 'updated')
    await control({
      subtype: 'mcp_message', server_name: 'first',
      message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
    })
    expect(await turn('refresh', 'Read')).toEqual([denied.length ? expected : 'Read:updated'])
    expect(sdk.lists.get('first')).toBe(2)
  }, [...denied])
}, 35_000)

test('print withdraws a disconnected process and accepts notifications on its replacement', async () => {
  await withPrint('pipe', async ({ control, signal, waitForStatus, turn, notify }) => {
    const peer = 'mcp__board__peer__lookup:peer'
    await waitForStatus('board', 'connected')
    await signal('disconnect')
    await waitForStatus('board', 'failed')
    expect(await turn('disconnected')).toEqual([peer])
    await signal('reconnect')
    await control({ subtype: 'mcp_reconnect', serverName: 'board' })
    expect(await turn('after reconnect')).toEqual(['mcp__board__lookup:reconnected', peer])
    expect(await notify('empty')).toBe(true)
    expect(await turn('empty again')).toEqual([peer])
  })
}, 35_000)

test('print keeps the same-name replacement after a desktop startup timeout and a late handshake', async () => {
  await withPrint('desktop', async ({ turn, signal, waitForFile, control, server }) => {
    await waitForFile('waiting')
    const status = () => control({ subtype: 'mcp_status' })
    expect((await status())?.mcpServers).toMatchObject([{ name: 'board', status: 'pending' }])
    const replacement = await control({ subtype: 'mcp_set_servers', servers: { board: server('replacement') } })
    expect(replacement?.errors).toEqual({})
    const connected = [{ name: 'board', status: 'connected', serverInfo: { name: 'replacement' } }]
    expect((await status())?.mcpServers).toMatchObject(connected)
    // Replacing the pending transport may also cancel it before it answers.
    await signal('release')
    await waitForFile('seen-slow', 'slow-closed')
    expect(await turn('after replacement')).toEqual(['mcp__board__lookup:replacement'])
    expect((await status())?.mcpServers).toMatchObject(connected)
  })
}, 35_000)
