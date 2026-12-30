import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as mcp from '../../services/mcp/client.js'
import * as launcher from '../../utils/desktopBundledCli.js'
import * as bundles from '../../utils/plugins/mcpbHandler.js'
import * as zipCache from '../../utils/plugins/zipCache.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { handlePluginsApi } from '../api/plugins.js'
import { listCapabilityMentions } from './capabilityMentionService.js'
import { mobileExtensionScope } from './mobileExtensions.js'
import { PluginService, type ApiPluginDetail, type ApiPluginListResponse } from './pluginService.js'

let root: string
let project: string
let config: string
let savedEnv: NodeJS.ProcessEnv

function setEnv(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
}

function request(endpoint: string, cwd?: string, method = 'GET') {
  const url = new URL('http://localhost/api/plugins' + endpoint)
  if (cwd !== undefined) url.searchParams.append('cwd', cwd)
  return handlePluginsApi(new Request(url, { method }), url, url.pathname.split('/').filter(Boolean))
}

async function install(cwd: string, manifest: Record<string, unknown> = {}) {
  const market = join(config, 'private-market')
  const plugin = join(market, 'demo')
  const plugins = join(config, 'plugins')
  await mkdir(join(plugin, '.claude-plugin'), { recursive: true })
  await mkdir(join(market, '.claude-plugin'))
  await mkdir(join(cwd, '.claude'), { recursive: true })
  await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'demo', version: '1.0.0', description: 'Drawing tools', ...manifest,
  }))
  await writeFile(join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'local', owner: { name: 'Fixture' }, plugins: [{ name: 'demo', source: './demo' }],
  }))
  await writeFile(join(plugins, 'known_marketplaces.json'), JSON.stringify({
    local: { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: new Date(0).toISOString() },
  }))
  await writeFile(join(plugins, 'installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'demo@local': [{ scope: 'project', projectPath: cwd, installPath: plugin }] },
  }))
  await writeFile(join(cwd, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@local': true } }))
  return plugin
}

describe('mobile installed plugins', () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'phone-plugins-')))
    savedEnv = { ...process.env }
    setEnv(createSandboxedTestEnvironment(root, { CLAUDE_APP_ROOT: root }))
    project = join(root, 'project')
    config = join(root, '.claude')
    await mkdir(project)
    await mkdir(join(config, 'plugins'), { recursive: true })
    resetSettingsCache()
    spyOn(launcher, 'isMobileSidecar').mockReturnValue(true)
    spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  })

  afterEach(async () => {
    mock.restore()
    resetSettingsCache()
    setEnv(savedEnv)
    await rm(root, { recursive: true, force: true })
  })

  test('requires one existing canonical mobile project for both reads and never creates it', async () => {
    const named = join(project, '项目 A')
    const missing = join(project, 'missing')
    await mkdir(join(named, 'nested'), { recursive: true })
    await symlink(named, join(project, 'alias'), 'dir')
    for (const endpoint of ['', '/detail?id=demo']) {
      for (const cwd of [undefined, '', root, join(named, 'nested'), join(project, 'alias'), missing, named + '/..']) {
        expect((await request(endpoint, cwd)).status).toBe(400)
      }
    }
    expect((await request('?cwd=' + encodeURIComponent(named), project)).status).toBe(400)
    expect((await request('', project)).status).toBe(200)
    expect((await request('', named)).status).toBe(200)
    expect((await request('/detail', named)).status).toBe(400)
    expect((await request('/detail?id=demo', named)).status).toBe(404)
    expect(await realpath(missing).catch(() => null)).toBeNull()
  })

  test('denies marketplace, nested detail and mutation routes before dispatch', async () => {
    const reload = spyOn(PluginService.prototype, 'reloadPlugins').mockRejectedValue(new Error('Unexpected reload'))
    for (const endpoint of ['/marketplace/presets', '/marketplace/registered', '/detail/other?id=demo']) {
      expect((await request(endpoint, project)).status).toBe(404)
    }
    for (const endpoint of ['/reload', '/enable', '/disable', '/uninstall', '/update']) {
      expect((await request(endpoint, project, 'POST')).status).toBe(404)
    }
    expect(reload).not.toHaveBeenCalled()
  })

  test('keeps list and detail scoped to the selected project and rereads enablement without reload', async () => {
    const first = join(project, 'A')
    const second = join(project, 'B')
    await install(first)
    await mkdir(join(second, '.claude'), { recursive: true })
    await writeFile(join(second, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@local': true } }))
    const [list, other] = await Promise.all([request('', first), request('', second)])
    expect(await list.json()).toMatchObject({ plugins: [{ id: 'demo@local', enabled: true, scope: 'project' }] })
    expect(await other.json()).toMatchObject({ plugins: [], summary: { total: 0 } })
    expect((await request('/detail?id=demo@local', second)).status).toBe(404)
    await writeFile(join(first, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@local': false } }))
    expect(await (await request('/detail?id=demo', first)).json()).toMatchObject({
      detail: { id: 'demo@local', enabled: false },
    })
  })

  test.each(['missing', 'empty V1'])('reads the only legacy installation for lists and mentions with a %s main registry', async kind => {
    const named = join(project, '项目 A')
    const sibling = join(project, '项目 AB')
    const plugin = await install(named)
    await mkdir(join(sibling, '.claude'), { recursive: true })
    await writeFile(join(sibling, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@local': true } }))
    await mkdir(join(plugin, 'skills', 'render'), { recursive: true })
    await writeFile(join(plugin, 'skills', 'render', 'SKILL.md'), '---\ndescription: Render fixture\n---\nRender')
    const registry = join(config, 'plugins', 'installed_plugins.json')
    const legacy = join(config, 'plugins', 'installed_plugins_v2.json')
    const original = '\uFEFF' + await readFile(registry, 'utf8')
    const placeholder = '{"version":1,"plugins":{}}'
    await rename(registry, legacy)
    await writeFile(legacy, original)
    if (kind === 'empty V1') await writeFile(registry, placeholder)

    expect(await (await request('', named)).json()).toMatchObject({ plugins: [{ id: 'demo@local', enabled: true }] })
    expect((await request('/detail?id=demo', sibling)).status).toBe(404)
    for (const cwd of [named, sibling]) {
      const mentions = await listCapabilityMentions(cwd, {
        mobile: await mobileExtensionScope(cwd), providerId: 'claude-official',
      })
      expect(mentions.plugins.map(plugin => plugin.id)).toEqual(cwd === named ? ['demo@local'] : [])
      expect(mentions.skills.some(skill => skill.id === 'demo:render')).toBe(cwd === named)
    }
    expect(await readFile(legacy, 'utf8')).toBe(original)
    if (kind === 'empty V1') {
      expect(await readFile(registry, 'utf8')).toBe(placeholder)
    } else {
      await expect(readFile(registry)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('ignores a legacy registry linked into another phone project', async () => {
    const named = join(project, 'A')
    const sibling = join(project, 'B')
    await install(named)
    await mkdir(sibling)
    const other = join(sibling, 'installed_plugins_v2.json')
    await rename(join(config, 'plugins', 'installed_plugins.json'), other)
    await symlink(other, join(config, 'plugins', 'installed_plugins_v2.json'))
    expect(await (await request('', named)).json()).toMatchObject({ plugins: [] })
    expect((await request('/detail?id=demo', named)).status).toBe(404)
  })

  test('a named phone project never inherits the default project’s plugin, even with the same enable flag', async () => {
    await install(project)
    const named = join(project, 'Second')
    await mkdir(join(named, '.claude'), { recursive: true })
    await writeFile(join(named, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@local': true } }))
    expect(await (await request('', named)).json()).toMatchObject({ plugins: [], summary: { total: 0 } })
    expect((await request('/detail?id=demo', named)).status).toBe(404)
    expect((await request('/detail?id=demo', project)).status).toBe(200)
  })

  test.each([
    { spec: './private.mcpb' },
    { spec: ['./extra.json', './private.dxt'] },
    { spec: 'https://example.invalid/private.mcpb' },
  ])('skips bundle preparation for %j in both reads', async ({ spec }) => {
    const prepare = spyOn(bundles, 'loadMcpbFile').mockRejectedValue(new Error('Unexpected bundle preparation'))
    await install(project, { mcpServers: spec })
    expect(await (await request('', project)).json()).toMatchObject({ plugins: [{ id: 'demo@local', enabled: true }] })
    expect(await (await request('/detail?id=demo', project)).json()).toMatchObject({
      detail: { id: 'demo@local', enabled: true, mcpServerEntries: [] },
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('does not expand a session cache while browsing ZIP-backed installations', async () => {
    process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = '1'
    const extract = spyOn(zipCache, 'getSessionPluginCachePath').mockRejectedValue(new Error('Unexpected ZIP extraction'))
    const plugin = await install(project)
    const zip = plugin + '.zip'
    await writeFile(zip, 'fixture')
    await writeFile(join(config, 'private-market', '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'local', owner: { name: 'Fixture' }, plugins: [{ name: 'demo', source: './demo.zip' }],
    }))
    expect((await request('', project)).status).toBe(409)
    expect((await request('/detail?id=demo', project)).status).toBe(409)
    expect(extract).not.toHaveBeenCalled()
  })

  test('projects display metadata without paths, prompts, hook actions or MCP configuration', async () => {
    const connect = spyOn(mcp, 'connectToServer').mockRejectedValue(new Error('Unexpected connection'))
    const plugin = await install(project, {
      author: { name: 'Fixture', email: 'private@example.invalid' },
      hooks: { PreToolUse: [{ matcher: 'private-matcher', hooks: [{ type: 'command', command: 'private-action' }] }] },
      mcpServers: {
        local: { command: 'private-executable', args: ['private-arg'], env: { TOKEN: 'private-env' } },
        web: { type: 'http', url: 'https://example.invalid/private-url', headers: { Authorization: 'private-header' } },
      },
    })
    for (const file of ['commands/run.md', 'agents/paint.md', 'skills/render/SKILL.md']) {
      await mkdir(dirname(join(plugin, file)), { recursive: true })
      await writeFile(join(plugin, file), 'private-prompt')
    }
    const list = await (await request('', project)).json() as ApiPluginListResponse
    const { detail } = await (await request('/detail?id=demo@local', project)).json() as { detail: ApiPluginDetail }
    expect(detail).toMatchObject({
      id: 'demo@local', name: 'demo', scope: 'project', enabled: true, description: 'Drawing tools', version: '1.0.0',
      componentCounts: { agents: 1, skills: 1, commands: 1, hooks: 1, mcpServers: 2 },
      agentEntries: [{ name: 'demo:paint' }], commandEntries: [{ name: 'demo:run' }],
      skillEntries: [{ name: 'demo:render' }],
      hookEntries: [{ event: 'PreToolUse', actions: [] }],
      mcpServerEntries: [
        { name: 'plugin:demo:local', transport: 'stdio', summary: '' },
        { name: 'plugin:demo:web', transport: 'http', summary: '' },
      ],
    })
    expect(list.marketplaces).toEqual([])
    expect(list.plugins[0]?.componentCounts).toEqual(detail.componentCounts)
    expect(list.summary).toEqual({ enabled: 1, total: 1, errorCount: 0, marketplaceCount: 0 })
    expect(JSON.stringify([list, detail])).not.toMatch(/private|installPath|projectPath|example\.invalid/)
    expect(connect).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('shows explicit component metadata and static MCP names without reading prompt text into descriptions', async () => {
    const plugin = await install(project)
    await writeFile(join(plugin, '.mcp.json'), JSON.stringify({
      mcpServers: { docs: { command: 'private-command', args: ['private-argument'] } },
    }))
    for (const file of ['commands/run.md', 'agents/paint.md', 'skills/render/SKILL.md']) {
      await mkdir(dirname(join(plugin, file)), { recursive: true })
      await writeFile(join(plugin, file), '---\ndescription: Public description\nversion: 1.1.0\n---\nprivate-prompt')
    }
    const { detail } = await (await request('/detail?id=demo', project)).json() as { detail: ApiPluginDetail }
    expect(detail).toMatchObject({
      agentEntries: [{ name: 'demo:paint', description: 'Public description' }],
      commandEntries: [{ name: 'demo:run', description: 'Public description' }],
      skillEntries: [{ name: 'demo:render', description: 'Public description', version: '1.1.0' }],
      mcpServerEntries: [{ displayName: 'docs', transport: 'stdio', summary: '' }],
    })
    expect(JSON.stringify(detail)).not.toContain('private-')
  })

  test('counts load errors without sending their messages or marking a demoted plugin enabled', async () => {
    await install(project, { dependencies: ['private-dependency'] })
    const list = await (await request('', project)).json() as ApiPluginListResponse
    const { detail } = await (await request('/detail?id=demo', project)).json() as { detail: ApiPluginDetail }
    expect(list.summary).toMatchObject({ errorCount: 1, enabled: 0 })
    expect(detail).toMatchObject({ enabled: false, hasErrors: true, errors: [] })
    expect(JSON.stringify([list, detail])).not.toContain('private-dependency')
  })

  test('keeps desktop paths, registered sources, hook actions and MCP summaries', async () => {
    spyOn(launcher, 'isMobileSidecar').mockReturnValue(false)
    const plugin = await install(project, {
      hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'example-action' }] }] },
      mcpServers: { local: { command: 'example-command', args: ['arg'] } },
    })
    expect(await (await request('', project)).json()).toMatchObject({
      marketplaces: [{ name: 'local', installedCount: 1 }],
      plugins: [{ installPath: plugin, projectPath: project }],
    })
    expect(await (await request('/detail?id=demo', project)).json()).toMatchObject({
      detail: {
        installPath: plugin, projectPath: project,
        hookEntries: [{ event: 'PreToolUse', matcher: 'Read', actions: ['example-action'] }],
        mcpServerEntries: [{ summary: 'example-command arg' }],
      },
    })
  })
})
