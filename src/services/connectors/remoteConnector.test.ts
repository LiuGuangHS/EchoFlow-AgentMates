import { describe, expect, test } from 'bun:test'
import { customConnectorDefinition } from './customConnector.js'
import { remoteRecipeFor } from './remoteCatalog.js'
import { buildRemotePlugin, createRemoteConnectorBridge, saveRemoteApiKey, type RemoteConnectorDependencies, type RemoteConnectorRecipe } from './remoteConnector.js'
import { resolvePluginMcpEnvironment, addPluginScopeToServers } from '../../utils/plugins/mcpPluginIntegration.js'

const recipe = (auth: RemoteConnectorRecipe['auth']): RemoteConnectorRecipe => ({ id: 'maps-fixture', pluginId: 'office-maps-fixture@haha-connectors', version: '1.0.0', endpoint: 'https://official.example/mcp?format=0', transport: 'http', auth })
function fixture() {
  const options: Record<string, Record<string, string>> = { 'another-plugin@other': { apiKey: 'keep-other-secret' } }
  const calls: Array<{ kind: string, name: string, config?: unknown }> = []
  const dependencies: RemoteConnectorDependencies = {
    async probe(name, config, signal) { signal.throwIfAborted(); calls.push({ kind: 'probe', name, config }); return { status: 'connected', toolCount: 2 } },
    async oauth(name, config, onUrl, signal) { signal.throwIfAborted(); calls.push({ kind: 'oauth', name, config }); onUrl('https://accounts.example/authorize?state=fixture') },
    async disconnect(name, config) { calls.push({ kind: 'disconnect', name, config }) },
    loadOptions: id => options[id] ?? {},
    saveOptions(id, values, schema) { expect(schema.apiKey?.sensitive).toBe(true); options[id] = values as Record<string, string> },
    deleteOptions(id) { delete options[id]; calls.push({ kind: 'delete', name: id }) },
    clearOAuth(name, config) { calls.push({ kind: 'clearOAuth', name, config }) },
  }
  return { dependencies, calls, options }
}
const signal = () => new AbortController().signal

describe('custom connector transport', () => {
  const id = 'custom-0123456789abcdef01234567'
  const input = { name: 'Reports', endpoint: 'https://reports.invalid/recent' }

  // Simulate untyped input at the remote boundary, independently of the custom form.
  function withUncheckedTransport(base: RemoteConnectorRecipe, transport: unknown): RemoteConnectorRecipe {
    return { ...base, transport: transport as RemoteConnectorRecipe['transport'] }
  }

  test.each(['http', 'sse'])('preserves %s from registration through MCP discovery with OAuth', async transport => {
    const custom = { ...input, transport }
    const definition = customConnectorDefinition(id, custom, 'oauth')!
    expect(definition.transport).toBe('mcp')
    expect(definition.custom).toEqual(custom)
    const remote = remoteRecipeFor(definition)!
    const server = { type: transport, url: input.endpoint, oauth: {} }
    expect(buildRemotePlugin(remote).mcpConfig.mcpServers.service).toEqual(server)

    const f = fixture()
    const bridge = createRemoteConnectorBridge(remote, f.dependencies)
    expect(await bridge.check(signal())).toEqual({ authenticated: true, verification: 'remote', toolCount: 2 })
    const config = { ...server, scope: 'dynamic', pluginSource: definition.pluginId }
    expect(f.calls).toEqual([
      { kind: 'disconnect', name: bridge.serverName, config },
      { kind: 'probe', name: bridge.serverName, config },
    ])
  })

  test.each(['none', 'api-key'])('routes JSON with %s auth to the marked HTTP server', authMode => {
    const custom = { ...input, transport: 'json' } as const
    const definition = customConnectorDefinition(id, custom, authMode)!
    expect(definition.custom).toEqual(custom)
    const remote = remoteRecipeFor(definition)!
    expect(buildRemotePlugin(remote).mcpConfig.mcpServers.service).toEqual({
      type: 'http', url: input.endpoint, headers: { 'X-EchoFlow-Json-Connector': authMode },
    })
  })

  test('rejects unrecognized transports before plugin creation, discovery or key replacement', () => {
    const f = fixture()
    const base = recipe({ type: 'api-key', in: 'header', name: 'Authorization' })
    f.options[base.pluginId] = { apiKey: 'saved' }
    f.dependencies.loadOptions = () => { throw new Error('Unexpected credential lookup') }
    const unsupported = /^Unsupported remote connector transport$/
    for (const transport of ['stdio', 'ws', 'mcp', 'cli', 'skills', 'HTTP', ' sse', 'json ', '', null, undefined, 1, ['http'], {}]) {
      expect(customConnectorDefinition(id, { ...input, transport }, 'api-key')).toBeUndefined()
      const remote = withUncheckedTransport(base, transport)
      expect(() => buildRemotePlugin(remote)).toThrow(unsupported)
      expect(() => createRemoteConnectorBridge(remote, f.dependencies)).toThrow(unsupported)
      expect(() => saveRemoteApiKey(remote, 'replacement', f.dependencies)).toThrow(unsupported)
    }
    expect(f.options[base.pluginId]).toEqual({ apiKey: 'saved' })
    expect(f.calls).toEqual([])
  })

  test('reports identity and HTTPS errors before transport, then credential errors', () => {
    const badField = recipe({ type: 'api-key', in: 'header', name: 'invalid field' })
    const unsupported = withUncheckedTransport(badField, 'stdio')
    expect(() => buildRemotePlugin({ ...unsupported, pluginId: 'foreign@other' }))
      .toThrow(/^Invalid managed remote connector identity$/)
    expect(() => buildRemotePlugin({ ...unsupported, endpoint: 'http://reports.invalid/' }))
      .toThrow(/^Remote connector requires an official HTTPS endpoint$/)
    expect(() => buildRemotePlugin(unsupported)).toThrow(/^Unsupported remote connector transport$/)
    expect(() => buildRemotePlugin(badField)).toThrow(/^Invalid remote connector credential field$/)
    const badPrefix = recipe({ type: 'api-key', in: 'header', name: 'Authorization', prefix: 'Bearer\n' })
    expect(() => buildRemotePlugin(badPrefix)).toThrow(/^Invalid remote connector credential prefix$/)
  })

  test('keeps the additional JSON identity, endpoint and authentication restrictions', () => {
    const custom = { ...input, transport: 'json' }
    const endpoint = 'https://reports.invalid:8443/recent'
    expect(customConnectorDefinition(id, custom, 'oauth')).toBeUndefined()
    expect(customConnectorDefinition(id, { ...custom, endpoint }, 'none')).toBeUndefined()
    const remote = remoteRecipeFor(customConnectorDefinition(id, custom, 'none')!)!
    const invalid = /^Invalid JSON connector$/
    expect(() => buildRemotePlugin({ ...recipe({ type: 'none' }), endpoint: input.endpoint, transport: 'json' })).toThrow(invalid)
    expect(() => buildRemotePlugin({ ...remote, endpoint })).toThrow(invalid)
    expect(() => buildRemotePlugin({ ...remote, auth: { type: 'oauth' } })).toThrow(invalid)
    expect(() => buildRemotePlugin({ ...remote, auth: { type: 'api-key', in: 'query', name: 'key' } })).toThrow(invalid)
    expect(() => buildRemotePlugin({ ...remote, auth: { type: 'api-key', in: 'header', name: 'Authorization' } }))
      .toThrow(invalid)
  })
})

describe('remote connector plugin integration', () => {
  test('rollback restores the encoded query key once and preserves a later replacement', () => {
    const r = recipe({ type: 'api-key', in: 'query', name: 'key' })
    const f = fixture()
    saveRemoteApiKey(r, 'old&encoded', f.dependencies)
    const restore = saveRemoteApiKey(r, 'candidate', f.dependencies)
    if (!restore) throw new Error('Missing rollback')
    restore()
    expect(f.options[r.pluginId]?.apiKey).toBe('old%26encoded')
    saveRemoteApiKey(r, 'later', f.dependencies)
    restore()
    expect(f.options[r.pluginId]?.apiKey).toBe('later')
  })
  test('probes a replacement key in memory without changing the stored key on denial', async () => {
    const r = recipe({ type: 'api-key', in: 'query', name: 'key' })
    const f = fixture()
    saveRemoteApiKey(r, 'prior', f.dependencies)
    const probe = f.dependencies.probe
    f.dependencies.probe = async (...args) => {
      await probe(...args)
      return { status: 'needs-auth', toolCount: 0 }
    }
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    expect((await bridge.check(signal(), 'candidate&more')).authenticated).toBe(false)
    expect(f.calls.at(-1)?.config).toMatchObject({ url: r.endpoint + '&key=candidate%26more' })
    expect(f.options[r.pluginId]).toEqual({ apiKey: 'prior' })
  })
  test('explicit OAuth removal clears only the owned token and client and leaves plugin options intact', async () => {
    const r = recipe({ type: 'oauth' })
    const f = fixture()
    f.options[r.pluginId] = { apiKey: 'other-mode' }
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    await bridge.deactivate(true)
    expect(f.calls.map(call => call.kind)).toEqual(['disconnect', 'clearOAuth'])
    expect(f.options[r.pluginId]).toEqual({ apiKey: 'other-mode' })
  })
  test('query credentials stay in sensitive storage and existing loader resolves the same encoded endpoint', async () => {
    const r = recipe({ type: 'api-key', in: 'query', name: 'key' })
    const f = fixture()
    const plugin = buildRemotePlugin(r)
    saveRemoteApiKey(r, 'secret&other=value#fragment', f.dependencies)
    expect(JSON.stringify(plugin)).not.toContain('secret')
    expect(plugin.manifest.userConfig?.apiKey?.sensitive).toBe(true)
    const resolved = resolvePluginMcpEnvironment(plugin.mcpConfig.mcpServers.service, { path: '/tmp/owned-plugin', source: r.pluginId }, f.options[r.pluginId])
    expect('url' in resolved && resolved.url).toBe('https://official.example/mcp?format=0&key=secret%26other%3Dvalue%23fragment')
    const scoped = addPluginScopeToServers({ service: resolved }, 'office-maps-fixture', r.pluginId)
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    expect(await bridge.check(signal())).toEqual({ authenticated: true, verification: 'remote', toolCount: 2 })
    expect(f.calls[0]?.config).toEqual(scoped[bridge.serverName])
  })
  test('header credentials preserve Bearer prefix without writing API keys into plugin files', async () => {
    const r = recipe({ type: 'api-key', in: 'header', name: 'Authorization', prefix: 'Bearer ' })
    const f = fixture()
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    expect(bridge.isConfigured()).toBe(false)
    await expect(bridge.check(signal())).rejects.toThrow('Configure')
    saveRemoteApiKey(r, 'fake-pat', f.dependencies)
    await bridge.check(signal())
    expect(f.calls[0]?.config).toMatchObject({ headers: { Authorization: 'Bearer fake-pat' }, scope: 'dynamic', pluginSource: r.pluginId })
    expect(JSON.stringify(buildRemotePlugin(r))).not.toContain('fake-pat')
    for (const key of ['bad\nheader', 'bad\rheader', '${USER_SECRET}', '']) expect(() => saveRemoteApiKey(r, key, f.dependencies)).toThrow()
  })
  test.each(['echoflow-connectors', 'haha-connectors'])('the %s identity never borrows or deletes the other alias credential slot', async marketplace => {
    const r = { ...recipe({ type: 'api-key', in: 'header', name: 'Authorization' }), pluginId: `office-maps-fixture@${marketplace}` }
    const otherId = `office-maps-fixture@${marketplace === 'echoflow-connectors' ? 'haha-connectors' : 'echoflow-connectors'}`
    const f = fixture()
    f.options[otherId] = { apiKey: 'fake-other-alias-secret' }
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    expect(bridge.isConfigured()).toBe(false)
    saveRemoteApiKey(r, 'fake-selected-secret', f.dependencies)
    await bridge.check(signal())
    expect(f.calls.at(-1)?.config).toMatchObject({ headers: { Authorization: 'fake-selected-secret' }, pluginSource: r.pluginId })
    await bridge.removeCredentials()
    expect(f.options[r.pluginId]).toBeUndefined()
    expect(f.options[otherId]).toEqual({ apiKey: 'fake-other-alias-secret' })
  })
  test('OAuth uses the plugin loader identity and only cleans its own slots', async () => {
    const r = recipe({ type: 'oauth', clientId: 'public-client' })
    const f = fixture()
    const bridge = createRemoteConnectorBridge(r, f.dependencies)
    const urls: string[] = []
    await bridge.authenticate(signal(), (_phase, url) => { if (url) urls.push(url) })
    expect(urls).toEqual(['https://accounts.example/authorize?state=fixture'])
    expect(f.calls[0]).toMatchObject({ kind: 'oauth', name: 'plugin:office-maps-fixture:service', config: { oauth: { clientId: 'public-client' } } })
    await bridge.removeCredentials()
    expect(f.calls.some(call => call.kind === 'clearOAuth' && call.name === bridge.serverName)).toBe(true)
    expect(f.options['another-plugin@other']).toEqual({ apiKey: 'keep-other-secret' })
  })
  test('discovery must return tools; missing auth, cancellation and failures never report ready or raw secrets', async () => {
    const f = fixture()
    const bridge = createRemoteConnectorBridge(recipe({ type: 'none' }), f.dependencies)
    f.dependencies.probe = async () => ({ status: 'needs-auth', toolCount: 0 })
    expect((await bridge.check(signal())).authenticated).toBe(false)
    f.dependencies.probe = async () => ({ status: 'connected', toolCount: 0 })
    await expect(bridge.check(signal())).rejects.toThrow('Unable to connect')
    f.dependencies.probe = async () => { throw new Error('https://host/?key=do-not-expose') }
    try { await bridge.check(signal()) } catch (error) { expect(String(error)).not.toContain('do-not-expose') }
    const controller = new AbortController()
    controller.abort()
    await expect(bridge.check(controller.signal)).rejects.toThrow()
  })
  test('foreign identities and injected endpoint/header fields are rejected before mutation', () => {
    expect(() => buildRemotePlugin({ ...recipe({ type: 'none' }), pluginId: 'user-owned@other' })).toThrow('identity')
    expect(() => buildRemotePlugin({ ...recipe({ type: 'none' }), endpoint: 'http://example.com/mcp' })).toThrow('HTTPS')
    expect(() => buildRemotePlugin(recipe({ type: 'api-key', in: 'header', name: 'X-Key\r\nInjected' }))).toThrow()
  })
})

test('each explicit remote check clears only its own cached connection before fresh discovery', async () => {
  const f = fixture()
  const bridge = createRemoteConnectorBridge(recipe({ type: 'none' }), f.dependencies)
  await bridge.check(signal())
  await bridge.check(signal())
  expect(f.calls.map(call => call.kind)).toEqual(['disconnect', 'probe', 'disconnect', 'probe'])
  expect(f.calls.every(call => call.name === bridge.serverName)).toBe(true)
  f.dependencies.probe = async () => ({ status: 'needs-auth', toolCount: 0 })
  expect((await bridge.check(signal())).authenticated).toBe(false)
  const count = f.calls.length
  const aborted = new AbortController()
  aborted.abort()
  await expect(bridge.check(aborted.signal)).rejects.toThrow()
  expect(f.calls).toHaveLength(count)
})
