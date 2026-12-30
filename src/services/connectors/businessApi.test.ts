import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import dns from 'node:dns/promises'
import https from 'node:https'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { getGlobalClaudeFile } from '../../utils/env.js'
import { loadPluginOptions } from '../../utils/plugins/pluginOptionsStorage.js'
import * as secrets from '../../utils/plugins/pluginConfigStorage.js'
import { clearServerCache, connectToServer, fetchToolsForClient } from '../mcp/client.js'
import { customConnectorDefinition } from './customConnector.js'
import { buildRemotePlugin, createRemoteConnectorBridge } from './remoteConnector.js'
import { remoteRecipeFor } from './remoteCatalog.js'
import { connectorToolPolicy } from './toolPolicy.js'
import { readBusinessJson } from './businessApi.js'

const id = 'custom-0123456789abcdef01234567'
const custom = { name: 'Orders', transport: 'json', endpoint: 'https://orders.example/recent' }
const definition = customConnectorDefinition(id, custom, 'api-key')!
const recipe = remoteRecipeFor(definition)!
const bridge = createRemoteConnectorBridge(recipe)
const name = bridge.serverName
const config = { ...buildRemotePlugin(recipe).mcpConfig.mcpServers.service, pluginSource: recipe.pluginId, scope: 'dynamic' as const }
const previous = process.env.CLAUDE_CONFIG_DIR
let root: string
let response: { status: number; type: string; body: string }
const requests: https.RequestOptions[] = []

function update(changes: object = {}) {
  const record = { custom, authMode: 'api-key', pluginId: recipe.pluginId, installed: true, enabled: true, ...changes }
  writeFileSync(join(root, 'connectors', 'state.json'), JSON.stringify({ schemaVersion: 1, connectors: { [id]: record } }))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'business-api-'))
  process.env.CLAUDE_CONFIG_DIR = root
  getGlobalClaudeFile.cache.clear?.()
  mkdirSync(join(root, 'connectors'))
  update()
  requests.length = 0
  response = { status: 200, type: 'application/json', body: '[{"id":7,"total":12}]' }
  loadPluginOptions.cache.set(recipe.pluginId, { apiKey: 'fixture-key' })
  spyOn(secrets, 'loadPluginSecrets').mockReturnValue({ apiKey: 'fixture-key' })
  spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never)
  spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, callback: (stream: unknown) => void) => {
    requests.push(options)
    const outgoing = new PassThrough()
    outgoing.on('finish', () => {
      const incoming = Object.assign(new PassThrough(), {
        statusCode: response.status, headers: { 'content-type': response.type, location: 'https://other.example/' },
      })
      callback(incoming)
      incoming.end(response.body)
    })
    return outgoing
  }) as never)
})

afterEach(async () => {
  try {
    await clearServerCache(name, config)
  } finally {
    mock.restore()
    loadPluginOptions.cache.delete(recipe.pluginId)
    getGlobalClaudeFile.cache.clear?.()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('connector permissions honor a BOM and reject damaged or unrecognized tool state', () => {
  const file = join(root, 'connectors', 'state.json')
  const state = { schemaVersion: 0, connectors: { [id]: { pluginId: recipe.pluginId, enabled: false, disabledTools: ['read_json'] } } }
  writeFileSync(file, '\uFEFF' + JSON.stringify(state))
  expect(connectorToolPolicy(name, recipe.pluginId)).toEqual({ enabled: false, disabled: new Set(['read_json']) })
  for (const invalid of [
    Buffer.from(JSON.stringify({ ...state, extension: '\xff' }), 'latin1'),
    JSON.stringify({ ...state, schemaVersion: 2 }),
    JSON.stringify({ ...state, connectors: 'invalid' }),
    JSON.stringify({ ...state, connectors: { [id]: 1 } }),
    '{"schemaVersion":2,"schemaVersion":1,"connectors":{}}',
    '{"schemaVersion":1.0000000000000001,"connectors":{}}',
  ]) {
    writeFileSync(file, invalid)
    expect(() => connectorToolPolicy(name, recipe.pluginId)).toThrow('Cannot read connector tool settings')
  }
  expect(requests).toHaveLength(0)
})

test('the real tool inventory exposes a fixed GET, supports local projection and respects changed grants', async () => {
  expect(JSON.stringify(config)).not.toContain('fixture-key')
  const connection = await connectToServer(name, config)
  if (connection.type !== 'connected') throw new Error(connection.type)
  const [tool] = await fetchToolsForClient(connection)
  expect(tool?.mcpInfo?.toolName).toBe('read_json')
  expect(requests).toHaveLength(0)
  const invoke = (input: Record<string, unknown>) => tool!.call(input, { abortController: new AbortController() } as never,
    undefined as never, { message: { content: [] } } as never)
  const result = await invoke({ fields: ['total'] })
  expect(JSON.stringify(result)).toContain('total')
  expect(JSON.stringify(result)).not.toContain('id')
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    hostname: '93.184.216.34', servername: 'orders.example', path: '/recent', method: 'GET',
    headers: { Host: 'orders.example', Authorization: 'Bearer fixture-key' },
  })
  for (const args of [{ url: 'https://other.example' }, { method: 'POST' }, { headers: {} }, { body: 'data' }]) {
    const reply = await connection.client.callTool({ name: 'read_json', arguments: args })
    expect(reply.isError).toBe(true)
  }
  update({ disabledTools: ['read_json'] })
  expect(await fetchToolsForClient(connection)).toHaveLength(0)
  await expect(invoke({})).rejects.toThrow('disabled')
  update({ custom: { ...custom, endpoint: 'https://other.example/' } })
  expect((await connection.client.callTool({ name: 'read_json', arguments: {} })).isError).toBe(true)
  update({ enabled: false })
  await expect(invoke({})).rejects.toThrow('disabled')
  expect(requests).toHaveLength(1)
})

test('verification uses the candidate only, hides errors and refuses redirects, invalid JSON and oversize responses', async () => {
  const signal = new AbortController().signal
  expect(await bridge.check(signal, 'candidate')).toMatchObject({ authenticated: true, tools: ['read_json'] })
  expect(requests[0]?.headers).toMatchObject({ Authorization: 'Bearer candidate' })
  for (const change of [
    { status: 302 }, { status: 401 }, { body: 'invalid' }, { body: '"fixture-key"' },
    { type: 'text/html' }, { body: JSON.stringify('x'.repeat(256 * 1024)) },
  ]) {
    response = { status: 200, type: 'application/json', body: '{}', ...change }
    await expect(bridge.check(signal)).rejects.toThrow('Business API request failed')
  }
  expect(requests).toHaveLength(7)
  await expect(readBusinessJson(custom.endpoint, () => undefined, AbortSignal.abort())).rejects.toThrow()
  spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.1', family: 4 }] as never)
  await expect(bridge.check(signal)).rejects.toThrow()
  expect(requests).toHaveLength(7)
})

test('retained tools read rotated secrets and do not send a request after removal', async () => {
  const connection = await connectToServer(name, config)
  if (connection.type !== 'connected') throw new Error(connection.type)
  const call = () => connection.client.callTool({ name: 'read_json', arguments: {} })
  const saved = spyOn(secrets, 'loadPluginSecrets').mockReturnValue({ apiKey: 'rotated-fixture' })
  expect((await call()).isError).not.toBe(true)
  expect(requests[0]?.headers).toMatchObject({ Authorization: 'Bearer rotated-fixture' })
  saved.mockReturnValue(undefined)
  expect((await call()).isError).toBe(true)
  saved.mockReturnValue({ apiKey: 'rotated-fixture' })
  update({ installed: false })
  expect((await call()).isError).toBe(true)
  expect(requests).toHaveLength(1)
})

test('rechecks the grant after DNS and stops waiting on cancellation', async () => {
  const connection = await connectToServer(name, config)
  if (connection.type !== 'connected') throw new Error(connection.type)
  spyOn(dns, 'lookup').mockImplementationOnce((async () => {
    update({ enabled: false })
    return [{ address: '93.184.216.34', family: 4 }]
  }) as never)
  expect((await connection.client.callTool({ name: 'read_json', arguments: {} })).isError).toBe(true)
  const controller = new AbortController()
  spyOn(dns, 'lookup').mockImplementationOnce(() => new Promise<never>(() => {}))
  const pending = bridge.check(controller.signal)
  await Bun.sleep(1)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(requests).toHaveLength(0)
})
