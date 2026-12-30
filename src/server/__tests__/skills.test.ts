import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { getCwdState, setCwdState } from '../../bootstrap/state.js'
import { enableConfigs } from '../../utils/config.js'
import { invalidateComputerUseSkillGate } from '../../utils/computerUse/skillGate.js'
import * as bundledCli from '../../utils/desktopBundledCli.js'
import { clearInstalledPluginsCache } from '../../utils/plugins/installedPluginsManager.js'
import * as pluginLoader from '../../utils/plugins/pluginLoader.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { getAgentProfile, isAgentProfileCommandSupported, setAgentProfile } from '../../utils/agentProfile.js'
import type { Command } from '../../types/command.js'
import { handlePluginsApi } from '../api/plugins.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { handleComputerUseApi } from '../api/computer-use.js'
import { handleSkillsApi, listSkillSlashCommands, type SkillSlashCommand } from '../api/skills.js'
import * as installations from '../services/market/installationIdentity.js'
import { legacyEnvName } from '../../shared/brandCompatibility.js'

let tmpHome: string
let originalHome: string | undefined
let originalUserProfile: string | undefined
let originalClaudeConfigDir: string | undefined
let originalCwdState: string

function makeRequest(urlStr: string, cwd?: string): { req: Request; url: URL; segments: string[] } {
  const url = new URL(urlStr, 'http://localhost:3456')
  if (cwd !== undefined) url.searchParams.append('cwd', cwd)
  const req = new Request(url.toString(), { method: 'GET' })
  return {
    req,
    url,
    segments: url.pathname.split('/').filter(Boolean),
  }
}

function makePluginReloadRequest(): { req: Request; url: URL; segments: string[] } {
  const url = new URL('/api/plugins/reload', 'http://localhost:3456')
  const req = new Request(url.toString(), { method: 'POST' })
  return {
    req,
    url,
    segments: url.pathname.split('/').filter(Boolean),
  }
}

async function writeSkill(root: string, skillName: string, content: string): Promise<void> {
  const skillDir = path.join(root, skillName)
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), content, 'utf-8')
}

describe('Skills API', () => {
  beforeEach(async () => {
    tmpHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'claude-skills-test-')))
    originalHome = process.env.HOME
    originalUserProfile = process.env.USERPROFILE
    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
    originalCwdState = getCwdState()

    process.env.HOME = tmpHome
    process.env.USERPROFILE = tmpHome
    process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, '.claude')
    setCwdState(tmpHome)
    // startServer() does this before serving anything, and the built-in command
    // table reads config while it is built. Without it the compiled-in half of
    // the slash list silently comes back empty — the exact bug these tests
    // cover, hidden by a test process that differs from production.
    enableConfigs()
    clearInstalledPluginsCache()
    pluginLoader.clearPluginCache('skills-api-test-setup')
    resetSettingsCache()
    invalidateComputerUseSkillGate()
  })

  afterEach(async () => {
    clearInstalledPluginsCache()
    pluginLoader.clearPluginCache('skills-api-test-teardown')
    resetSettingsCache()
    invalidateComputerUseSkillGate()
    if (originalHome === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = originalHome
    }

    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE
    } else {
      process.env.USERPROFILE = originalUserProfile
    }

    if (originalClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
    }

    setCwdState(originalCwdState)
    await fs.rm(tmpHome, { recursive: true, force: true })
  })

  describe('mobile skill reads', () => {
    let originalAppRoot: string | undefined
    let restoreSidecar: () => void
    let projects: string
    let cwd: string
    let sibling: string

    beforeEach(async () => {
      originalAppRoot = process.env.CLAUDE_APP_ROOT
      const sidecar = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
      restoreSidecar = () => sidecar.mockRestore()
      process.env.CLAUDE_APP_ROOT = tmpHome
      projects = path.join(tmpHome, 'project')
      cwd = path.join(projects, '项目 A')
      sibling = path.join(projects, '项目 AB')
      await fs.mkdir(cwd, { recursive: true })
      await fs.mkdir(sibling)
    })

    afterEach(() => {
      restoreSidecar()
      if (originalAppRoot === undefined) delete process.env.CLAUDE_APP_ROOT
      else process.env.CLAUDE_APP_ROOT = originalAppRoot
    })

    function read(endpoint: string, directory?: string) {
      const { req, url, segments } = makeRequest('/api/skills' + endpoint, directory)
      return handleSkillsApi(req, url, segments)
    }

    it('requires one existing mobile project before any plugin lookup, including for details', async () => {
      const cache = spyOn(pluginLoader, 'loadAllPluginsCacheOnly').mockRejectedValue(new Error('global cache'))
      const full = spyOn(pluginLoader, 'loadAllPlugins').mockRejectedValue(new Error('global load'))
      const installed = spyOn(pluginLoader, 'loadInstalledPluginsForProject').mockRejectedValue(new Error('project load'))
      try {
        const link = path.join(projects, 'alias')
        await fs.symlink(cwd, link, 'dir')
        for (const dir of [undefined, '', 'relative', tmpHome, path.join(projects, 'missing'), link]) {
          for (const endpoint of ['', '/detail?source=user&name=custom', '/detail?source=plugin&name=draw:render']) {
            expect((await read(endpoint, dir)).status).toBe(400)
          }
        }
        expect((await read('?cwd=' + encodeURIComponent(cwd), sibling)).status).toBe(400)
        expect(cache).not.toHaveBeenCalled()
        expect(full).not.toHaveBeenCalled()
        expect(installed).not.toHaveBeenCalled()
      } finally {
        cache.mockRestore()
        full.mockRestore()
        installed.mockRestore()
      }
    })

    it('keeps custom user and project copies, safe links and original paths without inheriting the parent', async () => {
      const user = path.join(tmpHome, '.claude', 'skills')
      const agents = path.join(tmpHome, '.agents', 'skills')
      const project = path.join(cwd, '.claude', 'skills')
      const name = '自定义 + 工具..v2'
      await writeSkill(agents, name, '---\nuser-invocable: false\n---\nPersonal')
      await fs.mkdir(user, { recursive: true })
      await fs.symlink(path.join(agents, name), path.join(user, name), 'dir')
      await writeSkill(path.join(projects, '.claude', 'skills'), 'parent', 'Default project')
      await writeSkill(path.join(cwd, '.agents', 'skills'), name, 'Alternate')
      await fs.mkdir(path.join(project, name), { recursive: true })
      await fs.writeFile(path.join(cwd, 'entry.md'), 'Project copy')
      await fs.symlink(path.join(cwd, 'entry.md'), path.join(project, name, 'SKILL.md'))

      const { skills } = await (await read('', cwd)).json()
      expect(skills).toHaveLength(2)
      expect(skills).toContainEqual(expect.objectContaining({ name, source: 'user', rootFlavor: 'claude', userInvocable: false }))
      expect(skills).toContainEqual(expect.objectContaining({ name, source: 'project', rootFlavor: 'claude', description: 'Project copy' }))
      for (const [source, root, body] of [['user', user, 'Personal'], ['project', project, 'Project copy']] as const) {
        const { detail } = await (await read('/detail?' + new URLSearchParams({ source, name }), cwd)).json()
        expect(detail.skillRoot).toBe(path.join(root, name))
        expect(detail.files).toContainEqual(expect.objectContaining({ path: 'SKILL.md', body, isEntry: true }))
      }
      expect((await read('/detail?source=project&name=parent', cwd)).status).toBe(404)
      expect((await read('/detail?source=project&name=parent', projects)).status).toBe(200)
    })

    it('rejects hidden names and path segments even when the target is inside the project', async () => {
      await writeSkill(path.join(cwd, '.claude', 'skills'), '.internal', 'Hidden')
      for (const name of ['.', '..', '.internal', '../other', 'folder/file', 'folder\\file', 'bad\0name']) {
        const query = new URLSearchParams({ source: 'project', name })
        expect((await read('/detail?' + query, cwd)).status).toBe(400)
      }
    })

    it('skips escaping roots, directories and entry files before choosing a same-name fallback', async () => {
      const foreign = path.join(sibling, '.claude', 'skills')
      const project = path.join(cwd, '.claude', 'skills')
      await writeSkill(foreign, 'other', 'Other project')
      await fs.mkdir(path.join(project, 'entry'), { recursive: true })
      await fs.symlink(path.join(foreign, 'other', 'SKILL.md'), path.join(project, 'entry', 'SKILL.md'))
      await fs.symlink(path.join(foreign, 'other'), path.join(project, 'alias'), 'dir')
      await fs.mkdir(path.join(tmpHome, '.agents'))
      await fs.symlink(foreign, path.join(tmpHome, '.agents', 'skills'), 'dir')
      await fs.mkdir(path.join(projects, '.claude'))
      await fs.symlink(foreign, path.join(projects, '.claude', 'skills'), 'dir')
      const alternate = path.join(cwd, '.agents', 'skills')
      await writeSkill(alternate, 'alias', 'Allowed fallback')
      await fs.symlink(path.join(foreign, 'other', 'SKILL.md'), path.join(alternate, 'alias', 'hidden.txt'))

      expect((await (await read('', cwd)).json()).skills).toEqual([
        expect.objectContaining({ name: 'alias', rootFlavor: 'agents', description: 'Allowed fallback' }),
      ])
      const { detail } = await (await read('/detail?source=project&name=alias', cwd)).json()
      expect(detail.skillRoot).toBe(path.join(alternate, 'alias'))
      expect(detail.files).toEqual([expect.objectContaining({ body: 'Allowed fallback' })])
      expect((await read('/detail?source=project&name=entry', cwd)).status).toBe(404)
      expect((await read('/detail?source=user&name=other', cwd)).status).toBe(404)
      expect((await read('/detail?source=project&name=other', projects)).status).toBe(404)
      process.env.CLAUDE_APP_ROOT = tmpHome + path.sep
      expect((await read('/detail?source=project&name=other', projects)).status).toBe(404)
    })

    const reviewMarker = {
      id: 'skillhub:review', source: 'skillhub', slug: 'review', version: '1.0', installedAt: '2026-01-01', fileCount: 1,
    }

    it.each([
      { source: 'skillhub', owner: '', expected: '1.0' },
      { source: 'clawhub', owner: 'alice', expected: '1.0' },
      { source: 'clawhub', owner: '', expected: null },
    ])('mobile installed version agrees in list and detail for $source with owner "$owner"', async ({ source, owner, expected }) => {
      const user = path.join(tmpHome, '.claude', 'skills')
      await writeSkill(user, 'review', '---\nversion: "9.0"\n---\nDescription from the body.')
      const record = { ...reviewMarker, id: source + ':review', source, ...(owner ? { owner } : {}) }
      const file = path.join(user, 'review', '.market-meta.json')
      const original = JSON.stringify({ ...record, privateExtension: true, marketUninstallToken: 'ignored' })
      await fs.writeFile(file, original)
      const recover = spyOn(installations, 'recoverMarketRemovals')
      const inspect = spyOn(installations, 'inspectLocalInstallation')
      try {
        const { skills } = await (await read('', cwd)).json()
        const { detail } = await (await read('/detail?source=user&name=review', cwd)).json()
        expect(detail.marketMeta).toEqual(record)
        expect(detail).not.toHaveProperty('localUninstall')
        expect(detail).not.toHaveProperty('marketUninstallToken')
        expect(recover).not.toHaveBeenCalled()
        expect(inspect).not.toHaveBeenCalled()
        expect(await fs.readFile(file, 'utf8')).toBe(original)
        expect(skills).toHaveLength(1)
        expect(skills[0]).toEqual(detail.meta)
        expect(skills[0]).toMatchObject({
          name: 'review', source: 'user', rootFlavor: 'claude', description: 'Description from the body.',
          version: '9.0', installedVersion: expected,
        })
      } finally {
        inspect.mockRestore()
        recover.mockRestore()
      }
    })

    it('mobile installed version leaves project, alternate-root and custom file versions independent', async () => {
      const user = path.join(tmpHome, '.claude', 'skills')
      const project = path.join(cwd, '.claude', 'skills')
      const alternate = path.join(tmpHome, '.agents', 'skills')
      for (const root of [project, alternate]) {
        await writeSkill(root, 'review', '---\nversion: "9.0"\n---\nIndependent')
        await fs.writeFile(path.join(root, 'review', '.market-meta.json'), JSON.stringify(reviewMarker))
      }
      await writeSkill(user, 'custom', '---\nversion: "9.0"\n---\nCustom')
      const { skills } = await (await read('', cwd)).json()
      expect(skills).toHaveLength(3)
      for (const skill of skills) {
        const { detail } = await (await read('/detail?' + new URLSearchParams({
          source: skill.source, name: skill.name,
        }), cwd)).json()
        expect(detail.meta).toEqual(skill)
        expect(skill.version).toBe('9.0')
        expect(skill).not.toHaveProperty('installedVersion')
        expect(detail).not.toHaveProperty('marketMeta')
      }
    })

    it('mobile installed version never treats an allowed alias of a project root as a user install', async () => {
      const user = path.join(tmpHome, '.claude', 'skills')
      const project = path.join(cwd, '.claude', 'skills')
      await writeSkill(project, 'review', '---\nversion: "9.0"\n---\nProject copy')
      await fs.writeFile(path.join(project, 'review', '.market-meta.json'), JSON.stringify(reviewMarker))
      await fs.mkdir(path.dirname(user), { recursive: true })
      await fs.symlink(project, user, 'dir')
      const { skills } = await (await read('', cwd)).json()
      expect(skills).toHaveLength(2)
      for (const row of skills) expect(row).not.toHaveProperty('installedVersion')
      const { detail } = await (await read('/detail?source=user&name=review', cwd)).json()
      expect(detail.meta.description).toBe('Project copy')
      expect(detail).not.toHaveProperty('marketMeta')
    })

    it('mobile installed version skips marker reads for slash commands and mentions', async () => {
      const user = path.join(tmpHome, '.claude', 'skills')
      await writeSkill(user, 'review', '---\nversion: "9.0"\n---\nBody description')
      const marker = path.join(user, 'review', '.market-meta.json')
      await fs.writeFile(marker, JSON.stringify(reviewMarker))
      const readFile = spyOn(fs, 'readFile')
      const open = spyOn(fs, 'open')
      try {
        for (const endpoint of ['/commands?agentProfile=lean', '/mentions']) {
          const result = await (await read(endpoint, cwd)).json()
          expect(result.commands ?? result.skills).toContainEqual(expect.objectContaining({ name: 'review' }))
        }
        expect(readFile.mock.calls.map(([file]) => file)).not.toContain(marker)
        expect(open.mock.calls.map(([file]) => file)).not.toContain(marker)
      } finally {
        open.mockRestore()
        readFile.mockRestore()
      }
    })

    it('does not borrow an unrelated or linked market marker for a custom skill', async () => {
      const user = path.join(tmpHome, '.claude', 'skills')
      const marker = JSON.stringify({ id: 'clawhub:custom', source: 'clawhub', slug: 'custom', installedAt: '2026-01-01', fileCount: 1 })
      await writeSkill(user, 'custom', 'Personal')
      const local = path.join(user, 'custom', '.market-meta.json')
      const outside = path.join(sibling, 'marker.json')
      await fs.writeFile(outside, marker)
      await fs.symlink(outside, local)
      const detail = async () => (await (await read('/detail?source=user&name=custom', cwd)).json()).detail
      expect((await detail()).marketMeta).toBeUndefined()
      expect((await (await read('', cwd)).json()).skills[0]).not.toHaveProperty('installedVersion')
      await fs.unlink(local)
      await fs.writeFile(local, marker)
      const installed = await detail()
      expect(installed.marketMeta?.id).toBe('clawhub:custom')
      expect(installed.localUninstall).toBeUndefined()
      expect(installed.marketUninstallToken).toBeUndefined()
      expect(await fs.readFile(local, 'utf8')).toBe(marker)
      await fs.unlink(path.join(user, 'custom', 'SKILL.md'))
      await writeSkill(path.join(tmpHome, '.agents', 'skills'), 'custom', 'Alternate')
      expect((await detail()).meta.rootFlavor).toBe('agents')
      expect((await detail()).marketMeta).toBeUndefined()
    })

    async function installDrawPlugin(projectPath: string, installPath?: string) {
      const plugins = path.join(tmpHome, '.claude', 'plugins')
      const market = path.join(plugins, 'marketplaces', 'fixture')
      const plugin = path.join(market, 'draw')
      const date = new Date(0).toISOString()
      await fs.mkdir(path.join(market, '.claude-plugin'), { recursive: true })
      await fs.mkdir(path.join(plugin, '.claude-plugin'), { recursive: true })
      await fs.writeFile(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'draw', version: '1.0.0' }))
      await fs.writeFile(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        name: 'fixture', owner: { name: 'Fixture' }, plugins: [{ name: 'draw', source: './draw', version: '1.0.0' }],
      }))
      await fs.writeFile(path.join(plugins, 'known_marketplaces.json'), JSON.stringify({
        fixture: { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: date },
      }))
      await fs.writeFile(path.join(plugins, 'installed_plugins.json'), JSON.stringify({
        version: 2, plugins: { 'draw@fixture': [{
          scope: 'project', projectPath, installPath: installPath ?? plugin, version: '1.0.0', installedAt: date, lastUpdated: date,
        }] },
      }))
      await fs.writeFile(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@fixture': true } }))
      await writeSkill(path.join(plugin, 'skills'), 'render', 'Render fixture')
      return plugin
    }

    it('reads enabled installed plugin skills only for their project and within trusted roots', async () => {
      const plugin = await installDrawPlugin(cwd)
      await writeSkill(sibling, 'private', 'Other project')
      await fs.symlink(path.join(sibling, 'private'), path.join(plugin, 'skills', 'leak'), 'dir')
      const endpoint = '/detail?source=plugin&name=draw:render'
      expect((await (await read(endpoint, cwd)).json()).detail.files).toContainEqual(expect.objectContaining({ body: 'Render fixture' }))
      expect((await read(endpoint, sibling)).status).toBe(404)
      expect((await (await read('', cwd)).json()).skills).toEqual([
        expect.objectContaining({ name: 'draw:render', source: 'plugin', pluginName: 'draw' }),
      ])
      expect((await read('/detail?source=plugin&name=draw:leak', cwd)).status).toBe(404)
      await fs.mkdir(path.join(cwd, '.claude'))
      await fs.writeFile(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'draw@fixture': false } }))
      expect((await read(endpoint, cwd)).status).toBe(404)
    })

    it('does not inherit a default-project installation in a named mobile project', async () => {
      await installDrawPlugin(projects)
      const endpoint = '/detail?source=plugin&name=draw:render'
      expect((await read(endpoint, projects)).status).toBe(200)
      expect((await read(endpoint, cwd)).status).toBe(404)
      expect((await (await read('', cwd)).json()).skills).toEqual([])
      const mentions = await (await read('/mentions', cwd)).json()
      expect(mentions.plugins.map((plugin: { id: string }) => plugin.id)).not.toContain('draw@fixture')
      expect(mentions.skills.map((skill: { id: string }) => skill.id)).not.toContain('draw:render')
      const { commands } = await (await read('/commands?agentProfile=lean', cwd)).json()
      expect(commands.map((command: { name: string }) => command.name)).not.toContain('draw:render')
    })

    it('shares the selected directory across skill settings, slash commands and mentions', async () => {
      await writeSkill(path.join(projects, '.claude', 'skills'), 'parent-only', 'Parent')
      await writeSkill(path.join(cwd, '.claude', 'skills'), 'child-only', 'Child')
      for (const endpoint of ['/commands?agentProfile=lean', '/mentions']) {
        expect((await read(endpoint, tmpHome)).status).toBe(400)
        const data = await (await read(endpoint, cwd)).json()
        const names = (data.skills ?? data.commands).map((item: { name: string }) => item.name)
        expect(names).toContain('child-only')
        expect(names).not.toContain('parent-only')
      }
      expect((await read('/mentions?cwd=' + encodeURIComponent(cwd), sibling)).status).toBe(400)
    })

    it('keeps linked skill entries in mobile mentions within the selected project', async () => {
      const root = path.join(cwd, '.claude', 'skills')
      await writeSkill(sibling, 'other', 'Other project')
      await fs.mkdir(path.join(root, 'local'), { recursive: true })
      await fs.writeFile(path.join(cwd, 'local.md'), 'Local')
      await fs.symlink(path.join(cwd, 'local.md'), path.join(root, 'local', 'SKILL.md'))
      await fs.mkdir(path.join(root, 'foreign'))
      await fs.symlink(path.join(sibling, 'other', 'SKILL.md'), path.join(root, 'foreign', 'SKILL.md'))
      const { skills } = await (await read('/mentions', cwd)).json()
      const names = skills.map((skill: { name: string }) => skill.name)
      expect(names).toContain('local')
      expect(names).not.toContain('foreign')
    })

    it('does not borrow an enabled checkout when its installation points outside the project', async () => {
      await installDrawPlugin(cwd, sibling)
      await writeSkill(path.join(cwd, '.agents', 'skills'), 'custom', 'Local skill')
      expect((await read('/detail?source=plugin&name=draw:render', cwd)).status).toBe(404)
      expect((await (await read('', cwd)).json()).skills).toEqual([expect.objectContaining({ name: 'custom' })])
    })

    it('does not enable an installed plugin through a settings link into another project', async () => {
      await installDrawPlugin(cwd)
      await fs.writeFile(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@fixture': false } }))
      await fs.mkdir(path.join(cwd, '.claude'))
      const settings = path.join(sibling, 'settings.json')
      await fs.writeFile(settings, JSON.stringify({ enabledPlugins: { 'draw@fixture': true } }))
      await fs.symlink(settings, path.join(cwd, '.claude', 'settings.local.json'))
      expect((await read('/detail?source=plugin&name=draw:render', cwd)).status).toBe(404)
    })

    it('still serves custom skills without triggering ZIP plugin extraction', async () => {
      await writeSkill(path.join(cwd, '.claude', 'skills'), 'custom', 'Project skill')
      const previous = process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
      const loader = spyOn(pluginLoader, 'loadInstalledPluginsForProject').mockRejectedValue(new Error('would extract'))
      try {
        process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = '1'
        expect((await (await read('', cwd)).json()).skills).toEqual([expect.objectContaining({ name: 'custom' })])
        expect((await read('/detail?source=plugin&name=draw:render', cwd)).status).toBe(404)
        expect(loader).not.toHaveBeenCalled()
      } finally {
        loader.mockRestore()
        if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
        else process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = previous
      }
    })
  })

  it('lists draft slash commands by cwd before a session exists and respects lean', async () => {
    const cwd = path.join(tmpHome, 'draft project')
    await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    await writeSkill(path.join(cwd, '.claude', 'skills'), 'draft-skill', '---\ndescription: A draft skill\n---\nUse fixtures.')
    const request = makeRequest(`/api/skills/commands?cwd=${encodeURIComponent(cwd)}`)
    const response = await handleSkillsApi(request.req, request.url, request.segments)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.commands.some((command: SkillSlashCommand) => command.name === 'draft-skill')).toBe(true)
    expect(body.commands).toContainEqual(expect.objectContaining({ name: 'debug' }))
    expect(body.commands.some((command: SkillSlashCommand) => command.name === 'simplify')).toBe(true)
    const leanRequest = makeRequest(`/api/skills/commands?cwd=${encodeURIComponent(cwd)}&agentProfile=lean`)
    const leanResponse = await handleSkillsApi(leanRequest.req, leanRequest.url, leanRequest.segments)
    expect(leanResponse.status).toBe(200)
    expect((await leanResponse.json()).commands).toEqual(await listSkillSlashCommands(cwd, { includeCompiledIn: false, agentProfile: 'lean' }))
    expect(getCwdState()).toBe(tmpHome)
    const post = await handleSkillsApi(new Request(request.url, { method: 'POST' }), request.url, request.segments)
    expect(post.status).toBe(405)
  })

  it('rejects invalid draft-command directories without falling back to the server cwd', async () => {
    const file = path.join(tmpHome, 'not-a-directory')
    await fs.writeFile(file, 'fixture')
    for (const cwd of ['relative/path', path.join(tmpHome, 'missing'), file, `${tmpHome}\0bad`]) {
      const request = makeRequest(`/api/skills/commands?cwd=${encodeURIComponent(cwd)}`)
      const response = await handleSkillsApi(request.req, request.url, request.segments)
      expect(response.status).toBe(400)
    }
  })

  it('isolates concurrent mention requests by project enablement and installed scope', async () => {
    const projectA = path.join(tmpHome, '普通目录 A')
    const projectB = path.join(tmpHome, '普通目录 B')
    const pluginsDir = path.join(tmpHome, '.claude', 'plugins')
    const market = path.join(tmpHome, 'market')
    const pluginRoot = path.join(market, 'plugins', 'draw')
    await Promise.all([projectA, projectB].map(project => fs.mkdir(path.join(project, '.claude'), { recursive: true })))
    await fs.mkdir(path.join(pluginRoot, '.claude-plugin'), { recursive: true })
    await fs.mkdir(path.join(market, '.claude-plugin'), { recursive: true })
    await fs.mkdir(pluginsDir, { recursive: true })
    await fs.writeFile(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'draw', version: '1.0.0', description: 'Drawing' }))
    await writeSkill(path.join(pluginRoot, 'skills'), 'render', '---\ndescription: Draw a diagram.\n---\nDraw only on request.')
    await fs.writeFile(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'test-market', owner: { name: 'Fixture' }, plugins: [{ name: 'draw', source: './plugins/draw', version: '1.0.0' }] }))
    await fs.writeFile(path.join(pluginsDir, 'known_marketplaces.json'), JSON.stringify({ 'test-market': { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: new Date(0).toISOString() } }))
    const installed = (scope: 'user' | 'project') => ({ version: 2, plugins: { 'draw@test-market': [{ scope, ...(scope === 'project' ? { projectPath: projectA } : {}), installPath: pluginRoot, version: '1.0.0', installedAt: new Date(0).toISOString(), lastUpdated: new Date(0).toISOString() }] } })
    await fs.writeFile(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify(installed('user')))
    await fs.writeFile(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': false } }))
    await fs.writeFile(path.join(projectA, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': true } }))
    await fs.writeFile(path.join(projectB, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': false } }))
    const fetchSkills = async (cwd: string, endpoint = '') => {
      const { req, url, segments } = makeRequest('/api/skills' + endpoint)
      url.searchParams.set('cwd', cwd)
      return handleSkillsApi(req, url, segments)
    }
    const listed = async (cwd: string) => {
      const body = await (await fetchSkills(cwd)).json()
      return body.skills.filter((entry: { source: string }) => entry.source === 'plugin').map((entry: { name: string }) => entry.name)
    }
    // The first open precedes mentions, session creation and any manual reload.
    expect(await Promise.all([listed(projectA), listed(projectB)])).toEqual([['draw:render'], []])
    const detail = '/detail?source=plugin&name=draw%3Arender'
    expect((await fetchSkills(projectA, detail)).status).toBe(200)
    expect((await fetchSkills(projectB, detail)).status).toBe(404)
    const commands = await (await fetchSkills(projectA, '/commands')).json()
    expect(commands.commands).toContainEqual(expect.objectContaining({ name: 'draw:render' }))
    const mentions = async (cwd: string) => {
      const { req, url, segments } = makeRequest(`/api/skills/mentions?cwd=${encodeURIComponent(cwd)}`)
      const response = await handleSkillsApi(req, url, segments)
      expect(response.status).toBe(200)
      return response.json()
    }
    const [a, b] = await Promise.all([mentions(projectA), mentions(projectB)])
    expect(a.plugins.map((entry: { id: string }) => entry.id)).toEqual(['draw@test-market'])
    expect(a.skills.map((entry: { name: string }) => entry.name)).toContain('draw:render')
    expect(b.plugins).toEqual([])
    // Local settings override project settings without changing the server cwd.
    await fs.writeFile(path.join(projectA, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': false } }))
    expect((await mentions(projectA)).plugins).toEqual([])
    await fs.rm(path.join(projectA, '.claude', 'settings.local.json'))
    // With no installation records, an explicitly enabled local source is usable.
    await fs.writeFile(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }))
    expect(await listed(projectA)).toEqual(['draw:render'])
    // Even enabled=true cannot borrow another project's installation.
    await fs.writeFile(path.join(projectB, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': true } }))
    await fs.writeFile(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify(installed('project')))
    const [scopedA, scopedB] = await Promise.all([mentions(projectA), mentions(projectB)])
    expect(scopedA.plugins.map((entry: { id: string }) => entry.id)).toEqual(['draw@test-market'])
    expect(scopedB.plugins).toEqual([])
    expect(await Promise.all([listed(projectB), listed(projectA)])).toEqual([[], ['draw:render']])
    const child = path.join(projectA, 'packages', 'ui')
    await fs.mkdir(path.join(child, '.claude'), { recursive: true })
    expect(await listed(child)).toEqual(['draw:render'])
    expect((await mentions(child)).plugins).toContainEqual(expect.objectContaining({ id: 'draw@test-market' }))
    expect((await fetchSkills(child, detail)).status).toBe(200)
    await fs.writeFile(path.join(child, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'draw@test-market': false } }))
    expect(await listed(child)).toEqual([])
    expect(await listed(projectA)).toEqual(['draw:render'])
    expect(getCwdState()).toBe(tmpHome)
  })

  it('lists mention candidates using runtime skill identities without market placeholders', async () => {
    await writeSkill(path.join(tmpHome, '.claude', 'skills'), 'mention-fixture', '---\nname: mention-fixture\ndescription: Temporary mention capability\n---\nUse temporary files only.\n')
    const { req, url, segments } = makeRequest(`/api/skills/mentions?cwd=${encodeURIComponent(tmpHome)}`)
    const response = await handleSkillsApi(req, url, segments)
    expect(response.status).toBe(200)
    const body = await response.json()
    const candidate = body.skills.find((item: { name: string }) => item.name === 'mention-fixture')
    expect(candidate.kind).toBe('skill')
    expect(candidate.modelText).toBe('Use the Skill tool with skill: "mention-fixture" for this request.')
    expect(body.plugins.some((item: { source: string }) => item.source.endsWith('@haha-connectors'))).toBe(false)
  })

  it('offers bundled imagegen to @ mentions only when the session provider generates images', async () => {
    // The image provider is injected into each session's CLI, never into the
    // server. Nothing here may leak in from the developer's environment.
    const imageEnvKeys = Object.keys(process.env).filter(key => key.startsWith(legacyEnvName('IMAGE_')))
    const savedImageEnv = Object.fromEntries(imageEnvKeys.map(key => [key, process.env[key]]))
    for (const key of imageEnvKeys) delete process.env[key]
    const models = { main: 'fixture-main', haiku: 'fixture-haiku', sonnet: 'fixture-sonnet', opus: 'fixture-opus' }
    const provider = (id: string, extra: Record<string, unknown> = {}) => ({
      id, presetId: 'custom', name: id, apiKey: 'fake-key', baseUrl: 'http://127.0.0.1:9/v1', models, ...extra,
    })
    await fs.mkdir(getEchoFlowInternalDir(path.join(tmpHome, '.claude')), { recursive: true })
    const writeProviders = (activeId: string | null) => fs.writeFile(
      path.join(getEchoFlowInternalDir(path.join(tmpHome, '.claude')), 'providers.json'),
      JSON.stringify({
        schemaVersion: 2,
        activeId,
        providers: [
          provider('text-only'),
          provider('with-images', { imageGeneration: { model: 'fixture-image-model' } }),
        ],
      }),
    )
    const mentionNames = async (query = '') => {
      const { req, url, segments } = makeRequest(`/api/skills/mentions?cwd=${encodeURIComponent(tmpHome)}${query}`)
      const response = await handleSkillsApi(req, url, segments)
      expect(response.status).toBe(200)
      const body = await response.json() as { skills: Array<{ name: string, source: string, modelText: string }> }
      return body.skills
    }
    const hasImagegen = async (query = '') => (await mentionNames(query)).some(skill => skill.name === 'imagegen')

    try {
      await writeProviders('text-only')
      expect(await hasImagegen('&providerId=grok-official')).toBe(true)
      expect(await hasImagegen('&providerId=openai-official')).toBe(true)
      expect(await hasImagegen('&providerId=with-images')).toBe(true)
      expect(await hasImagegen('&providerId=text-only')).toBe(false)
      expect(await hasImagegen('&providerId=claude-official')).toBe(false)
      expect(await hasImagegen('&providerId=deleted-provider')).toBe(false)
      // No selection inherits the active provider, as the session launch does.
      expect(await hasImagegen()).toBe(false)
      await writeProviders('grok-official')
      expect(await hasImagegen()).toBe(true)

      const imagegen = (await mentionNames('&providerId=grok-official')).find(skill => skill.name === 'imagegen')!
      expect(imagegen.source).toBe('bundled')
      expect(imagegen.modelText).toBe('Use the Skill tool with skill: "imagegen" for this request.')
      // The provider decides availability without touching the server's env.
      expect(Object.keys(process.env).some(key => key.startsWith(legacyEnvName('IMAGE_')))).toBe(false)
    } finally {
      Object.assign(process.env, savedImageEnv)
    }
  })

  it('lists user and project skills for the requested cwd', async () => {
    const userSkillsRoot = path.join(tmpHome, '.claude', 'skills')
    const projectRoot = path.join(tmpHome, 'workspace')
    const cwd = path.join(projectRoot, 'packages', 'app')

    await writeSkill(
      userSkillsRoot,
      'user-skill',
      ['---', 'description: User scope', '---', '', '# User skill'].join('\n'),
    )
    await writeSkill(
      path.join(projectRoot, '.claude', 'skills'),
      'project-skill',
      ['---', 'description: Project scope', '---', '', '# Project skill'].join('\n'),
    )

    const { req, url, segments } = makeRequest(`/api/skills?cwd=${encodeURIComponent(cwd)}`)
    const res = await handleSkillsApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = await res.json() as { skills: Array<{ name: string; source: string }> }
    expect(body.skills).toContainEqual(expect.objectContaining({ name: 'user-skill', source: 'user' }))
    expect(body.skills).toContainEqual(expect.objectContaining({ name: 'project-skill', source: 'project' }))
  })

  it('lists user skills installed through a directory symlink or junction', async () => {
    const linkedSkillsRoot = path.join(tmpHome, '.agents', 'skills')
    const userSkillsRoot = path.join(tmpHome, '.claude', 'skills')
    const projectRoot = path.join(tmpHome, 'workspace')
    const cwd = path.join(projectRoot, 'packages', 'app')

    await writeSkill(
      linkedSkillsRoot,
      'linked-skill',
      ['---', 'description: Linked skill', '---', '', '# Linked skill'].join('\n'),
    )
    await fs.mkdir(userSkillsRoot, { recursive: true })
    await fs.symlink(
      path.join(linkedSkillsRoot, 'linked-skill'),
      path.join(userSkillsRoot, 'linked-skill'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    const { req, url, segments } = makeRequest(`/api/skills?cwd=${encodeURIComponent(cwd)}`)
    const res = await handleSkillsApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = await res.json() as { skills: Array<{ name: string; source: string }> }
    expect(body.skills).toContainEqual(expect.objectContaining({ name: 'linked-skill', source: 'user' }))
  })

  it('resolves project skill details from the nearest project skills directory', async () => {
    const projectRoot = path.join(tmpHome, 'workspace')
    const nestedRoot = path.join(projectRoot, 'packages', 'app')
    const nestedSkillsRoot = path.join(nestedRoot, '.claude', 'skills')
    const parentSkillsRoot = path.join(projectRoot, '.claude', 'skills')

    await writeSkill(
      parentSkillsRoot,
      'shared-skill',
      ['---', 'description: Parent version', '---', '', 'parent body'].join('\n'),
    )
    await writeSkill(
      nestedSkillsRoot,
      'shared-skill',
      ['---', 'description: Child version', '---', '', 'child body'].join('\n'),
    )

    const { req, url, segments } = makeRequest(
      `/api/skills/detail?source=project&name=shared-skill&cwd=${encodeURIComponent(nestedRoot)}`,
    )
    const res = await handleSkillsApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = await res.json() as {
      detail: { meta: { description: string }; skillRoot: string; files: Array<{ path: string; body?: string }> }
    }

    expect(body.detail.meta.description).toBe('Child version')
    expect(body.detail.skillRoot).toBe(path.join(nestedSkillsRoot, 'shared-skill'))
    expect(body.detail.files).toContainEqual(
      expect.objectContaining({ path: 'SKILL.md', body: 'child body' }),
    )
  })

  it('reads legacy and owner-bound market markers without publishing or rewriting unknown fields', async () => {
    const root = path.join(tmpHome, '.claude', 'skills')
    await writeSkill(root, 'demo', '# Local copy')
    const file = path.join(root, 'demo', '.market-meta.json')
    const meta = { id: 'clawhub:demo', source: 'clawhub', slug: 'demo', installedAt: 'x', fileCount: 1 }
    for (const known of [meta, { ...meta, owner: 'alice' }]) {
      const original = JSON.stringify({ ...known, privateExtension: { untouched: true } })
      await fs.writeFile(file, original)
      const { req, url, segments } = makeRequest('/api/skills/detail?source=user&name=demo')
      const response = await handleSkillsApi(req, url, segments)
      const { detail } = await response.json()
      expect(detail.marketMeta).toEqual(known)
      expect(detail.localUninstall).toEqual({ dirName: 'demo', instanceId: expect.stringMatching(/^[a-f0-9]{64}$/) })
      expect(await fs.readFile(file, 'utf8')).toBe(original)
    }
  })

  it('does not expose a mismatched market marker on a user skill', async () => {
    const userSkillsRoot = path.join(tmpHome, '.claude', 'skills')
    const skillDir = path.join(userSkillsRoot, 'skill-a')
    await writeSkill(
      userSkillsRoot,
      'skill-a',
      ['---', 'description: User skill', '---', '', '# Skill A'].join('\n'),
    )
    await fs.writeFile(
      path.join(skillDir, '.market-meta.json'),
      JSON.stringify({
        id: 'clawhub:skill-b',
        source: 'clawhub',
        slug: 'skill-b',
        installedAt: new Date(0).toISOString(),
        fileCount: 1,
      }),
    )

    const { req, url, segments } = makeRequest('/api/skills/detail?source=user&name=skill-a')
    const res = await handleSkillsApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = await res.json() as { detail: { marketMeta?: unknown; localUninstall?: unknown } }
    expect(body.detail.marketMeta).toBeUndefined()
    expect(body.detail.localUninstall).toBeUndefined()
  })

  it('never exposes a market marker on a project skill', async () => {
    const projectRoot = path.join(tmpHome, 'workspace')
    const projectSkillsRoot = path.join(projectRoot, '.claude', 'skills')
    const skillDir = path.join(projectSkillsRoot, 'project-skill')
    await writeSkill(
      projectSkillsRoot,
      'project-skill',
      ['---', 'description: Project skill', '---', '', '# Project skill'].join('\n'),
    )
    await fs.writeFile(
      path.join(skillDir, '.market-meta.json'),
      JSON.stringify({
        id: 'clawhub:project-skill',
        source: 'clawhub',
        slug: 'project-skill',
        installedAt: new Date(0).toISOString(),
        fileCount: 1,
      }),
    )

    const { req, url, segments } = makeRequest(
      `/api/skills/detail?source=project&name=project-skill&cwd=${encodeURIComponent(projectRoot)}`,
    )
    const res = await handleSkillsApi(req, url, segments)

    expect(res.status).toBe(200)
    const body = await res.json() as { detail: { marketMeta?: unknown; localUninstall?: unknown } }
    expect(body.detail.marketMeta).toBeUndefined()
    expect(body.detail.localUninstall).toBeUndefined()
  })

  it('lists plugin skills after reload rereads an external enable toggle', async () => {
    const marketplaceRoot = path.join(tmpHome, 'marketplace-root')
    const pluginRoot = path.join(marketplaceRoot, 'plugins', 'draw')
    const pluginsDir = path.join(tmpHome, '.claude', 'plugins')
    const marketplaceFile = path.join(
      marketplaceRoot,
      '.claude-plugin',
      'marketplace.json',
    )

    await fs.mkdir(path.join(pluginRoot, '.claude-plugin'), { recursive: true })
    await fs.mkdir(path.join(pluginRoot, 'skills', 'render'), { recursive: true })
    await fs.mkdir(path.dirname(marketplaceFile), { recursive: true })
    await fs.mkdir(pluginsDir, { recursive: true })

    await fs.writeFile(
      path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'draw',
        version: '1.0.0',
        description: 'Drawing plugin',
      }),
      'utf-8',
    )
    await fs.writeFile(
      path.join(pluginRoot, 'skills', 'render', 'SKILL.md'),
      [
        '---',
        'description: Render with the drawing plugin.',
        '---',
        '',
        '# Render',
      ].join('\n'),
      'utf-8',
    )
    await fs.writeFile(
      marketplaceFile,
      JSON.stringify({
        name: 'test-market',
        owner: { name: 'Test' },
        plugins: [
          {
            name: 'draw',
            source: './plugins/draw',
            version: '1.0.0',
          },
        ],
      }),
      'utf-8',
    )
    await fs.writeFile(
      path.join(pluginsDir, 'known_marketplaces.json'),
      JSON.stringify({
        'test-market': {
          source: { source: 'directory', path: marketplaceRoot },
          installLocation: marketplaceRoot,
          lastUpdated: new Date(0).toISOString(),
        },
      }),
      'utf-8',
    )

    const settingsPath = path.join(tmpHome, '.claude', 'settings.json')
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        enabledPlugins: {
          'draw@test-market': false,
        },
      }),
      'utf-8',
    )

    const initial = makeRequest('/api/skills')
    const initialRes = await handleSkillsApi(initial.req, initial.url, initial.segments)
    const initialBody = await initialRes.json() as {
      skills: Array<{ name: string; source: string }>
    }
    expect(initialBody.skills).not.toContainEqual(
      expect.objectContaining({ name: 'draw:render', source: 'plugin' }),
    )

    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        enabledPlugins: {
          'draw@test-market': true,
        },
      }),
      'utf-8',
    )

    const reload = makePluginReloadRequest()
    const reloadRes = await handlePluginsApi(reload.req, reload.url, reload.segments)
    expect(reloadRes.status).toBe(200)

    const after = makeRequest('/api/skills')
    const afterRes = await handleSkillsApi(after.req, after.url, after.segments)
    const afterBody = await afterRes.json() as {
      skills: Array<{ name: string; source: string; description: string }>
    }

    expect(afterBody.skills).toContainEqual(
      expect.objectContaining({
        name: 'draw:render',
        source: 'plugin',
        description: 'Render with the drawing plugin.',
      }),
    )
  })

  it('lists plugin skills after an external CLI install updates portable config on disk', async () => {
    const marketplaceRoot = path.join(tmpHome, 'marketplace-root')
    const pluginRoot = path.join(marketplaceRoot, 'plugins', 'draw')
    const pluginsDir = path.join(tmpHome, '.claude', 'plugins')
    const marketplaceFile = path.join(
      marketplaceRoot,
      '.claude-plugin',
      'marketplace.json',
    )

    await fs.mkdir(path.join(pluginRoot, '.claude-plugin'), { recursive: true })
    await fs.mkdir(path.dirname(marketplaceFile), { recursive: true })
    await fs.mkdir(pluginsDir, { recursive: true })
    await writeSkill(
      path.join(pluginRoot, 'skills'),
      'render',
      ['---', 'description: Render with the drawing plugin.', '---', '', '# Render'].join('\n'),
    )
    await fs.writeFile(
      path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'draw',
        version: '1.0.0',
        description: 'Drawing plugin',
      }),
      'utf-8',
    )
    await fs.writeFile(
      marketplaceFile,
      JSON.stringify({
        name: 'test-market',
        owner: { name: 'Test' },
        plugins: [
          {
            name: 'draw',
            source: './plugins/draw',
            version: '1.0.0',
          },
        ],
      }),
      'utf-8',
    )
    await fs.writeFile(
      path.join(pluginsDir, 'known_marketplaces.json'),
      JSON.stringify({
        'test-market': {
          source: { source: 'directory', path: marketplaceRoot },
          installLocation: marketplaceRoot,
          lastUpdated: new Date(0).toISOString(),
        },
      }),
      'utf-8',
    )

    const settingsPath = path.join(tmpHome, '.claude', 'settings.json')
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        enabledPlugins: {
          'draw@test-market': false,
        },
      }),
      'utf-8',
    )

    const initial = makeRequest('/api/skills')
    const initialRes = await handleSkillsApi(initial.req, initial.url, initial.segments)
    const initialBody = await initialRes.json() as {
      skills: Array<{ name: string; source: string }>
    }
    expect(initialBody.skills).not.toContainEqual(
      expect.objectContaining({ name: 'draw:render', source: 'plugin' }),
    )

    // Simulates the embedded terminal running the CLI against the same
    // CLAUDE_CONFIG_DIR while the desktop server process stays alive.
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        enabledPlugins: {
          'draw@test-market': true,
        },
      }),
      'utf-8',
    )

    const after = makeRequest('/api/skills')
    const afterRes = await handleSkillsApi(after.req, after.url, after.segments)
    const afterBody = await afterRes.json() as {
      skills: Array<{ name: string; source: string; description: string }>
    }

    expect(afterBody.skills).toContainEqual(
      expect.objectContaining({
        name: 'draw:render',
        source: 'plugin',
        description: 'Render with the drawing plugin.',
      }),
    )
  })

  describe('.agents/skills convention', () => {
    it('lists user and project skills from .agents, tagged with rootFlavor', async () => {
      const projectRoot = path.join(tmpHome, 'workspace')
      await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true })

      await writeSkill(
        path.join(tmpHome, '.agents', 'skills'),
        'agents-user-skill',
        ['---', 'description: Installed by Codex', '---', '', '# Shared'].join('\n'),
      )
      await writeSkill(
        path.join(projectRoot, '.agents', 'skills'),
        'agents-project-skill',
        ['---', 'description: Checked into the repo', '---', '', '# Repo'].join('\n'),
      )

      const { req, url, segments } = makeRequest(
        `/api/skills?cwd=${encodeURIComponent(projectRoot)}`,
      )
      const res = await handleSkillsApi(req, url, segments)

      expect(res.status).toBe(200)
      const body = await res.json() as {
        skills: Array<{ name: string; source: string; rootFlavor?: string }>
      }
      expect(body.skills).toContainEqual(
        expect.objectContaining({
          name: 'agents-user-skill',
          source: 'user',
          rootFlavor: 'agents',
        }),
      )
      expect(body.skills).toContainEqual(
        expect.objectContaining({
          name: 'agents-project-skill',
          source: 'project',
          rootFlavor: 'agents',
        }),
      )
    })

    it('tags .claude skills as the claude flavor', async () => {
      await writeSkill(
        path.join(tmpHome, '.claude', 'skills'),
        'native-skill',
        ['---', 'description: Native', '---', '', '# Native'].join('\n'),
      )

      const { req, url, segments } = makeRequest('/api/skills')
      const res = await handleSkillsApi(req, url, segments)
      const body = await res.json() as {
        skills: Array<{ name: string; rootFlavor?: string }>
      }

      expect(body.skills).toContainEqual(
        expect.objectContaining({ name: 'native-skill', rootFlavor: 'claude' }),
      )
    })

    it('reports a name present in both user conventions once, as .claude', async () => {
      // A cwd whose own tree holds no skills, so only the user roots contribute
      // and the two spellings of the user scope are the only candidates.
      const emptyWorkspace = path.join(tmpHome, 'workspace-without-skills')
      await fs.mkdir(path.join(emptyWorkspace, '.git'), { recursive: true })

      await writeSkill(
        path.join(tmpHome, '.claude', 'skills'),
        'dup',
        ['---', 'description: The claude one', '---', '', '# Dup'].join('\n'),
      )
      await writeSkill(
        path.join(tmpHome, '.agents', 'skills'),
        'dup',
        ['---', 'description: The agents one', '---', '', '# Dup'].join('\n'),
      )

      const { req, url, segments } = makeRequest(
        `/api/skills?cwd=${encodeURIComponent(emptyWorkspace)}`,
      )
      const res = await handleSkillsApi(req, url, segments)
      const body = await res.json() as {
        skills: Array<{ name: string; description: string; rootFlavor?: string }>
      }

      const matches = body.skills.filter((s) => s.name === 'dup')
      expect(matches).toHaveLength(1)
      expect(matches[0]).toEqual(
        expect.objectContaining({
          description: 'The claude one',
          rootFlavor: 'claude',
        }),
      )
    })

    it('serves detail for a skill that only exists under .agents', async () => {
      await writeSkill(
        path.join(tmpHome, '.agents', 'skills'),
        'agents-only',
        ['---', 'description: Only in agents', '---', '', '# Body'].join('\n'),
      )

      const { req, url, segments } = makeRequest(
        '/api/skills/detail?source=user&name=agents-only',
      )
      const res = await handleSkillsApi(req, url, segments)

      expect(res.status).toBe(200)
      const body = await res.json() as {
        detail: { meta: { name: string; rootFlavor?: string }; skillRoot: string }
      }
      expect(body.detail.meta.name).toBe('agents-only')
      expect(body.detail.skillRoot).toBe(
        path.join(tmpHome, '.agents', 'skills', 'agents-only'),
      )
      // Detail must report the same flavor the listing does, or the badge
      // flickers when the user opens a skill.
      expect(body.detail.meta.rootFlavor).toBe('agents')
    })

    it('reports the claude flavor in detail for a .claude skill', async () => {
      await writeSkill(
        path.join(tmpHome, '.claude', 'skills'),
        'native-only',
        ['---', 'description: Native', '---', '', '# Body'].join('\n'),
      )

      const { req, url, segments } = makeRequest(
        '/api/skills/detail?source=user&name=native-only',
      )
      const res = await handleSkillsApi(req, url, segments)
      const body = await res.json() as {
        detail: { meta: { rootFlavor?: string } }
      }

      expect(body.detail.meta.rootFlavor).toBe('claude')
    })

    it('ignores .agents when the feature is switched off', async () => {
      process.env.CLAUDE_CODE_DISABLE_AGENT_SKILLS_DIR = '1'
      try {
        await writeSkill(
          path.join(tmpHome, '.agents', 'skills'),
          'agents-only',
          ['---', 'description: Only in agents', '---', '', '# Body'].join('\n'),
        )

        const { req, url, segments } = makeRequest('/api/skills')
        const res = await handleSkillsApi(req, url, segments)
        const body = await res.json() as { skills: Array<{ name: string }> }

        expect(body.skills.map((s) => s.name)).not.toContain('agents-only')
      } finally {
        delete process.env.CLAUDE_CODE_DISABLE_AGENT_SKILLS_DIR
      }
    })
  })

  /**
   * The slash command list feeds the desktop composer menu, so it has to agree
   * with the CLI on which file a name resolves to — otherwise the menu
   * describes one skill and running it executes another.
   *
   * See the matching cases in
   * src/skills/__tests__/agentSkillsDiscovery.test.ts.
   */
  describe('slash command name collisions', () => {
    async function repoWith(
      skills: Array<{ root: string; marker: string }>,
    ): Promise<string> {
      const repo = path.join(tmpHome, 'workspace')
      await fs.mkdir(path.join(repo, '.git'), { recursive: true })
      for (const { root, marker } of skills) {
        await writeSkill(
          root.replace('<repo>', repo),
          'deploy',
          ['---', `description: ${marker}`, '---', '', '# Deploy'].join('\n'),
        )
      }
      return repo
    }

    it('prefers a project .claude skill over a user .agents skill', async () => {
      const repo = await repoWith([
        { root: path.join(tmpHome, '.agents', 'skills'), marker: 'User agents' },
        { root: path.join('<repo>', '.claude', 'skills'), marker: 'Project claude' },
      ])

      const commands = await listSkillSlashCommands(repo)
      const matches = commands.filter((c) => c.name === 'deploy')

      expect(matches).toHaveLength(1)
      expect(matches[0]!.description).toBe('Project claude')
    })

    it('prefers a user .claude skill over a project .agents skill', async () => {
      const repo = await repoWith([
        { root: path.join(tmpHome, '.claude', 'skills'), marker: 'User claude' },
        { root: path.join('<repo>', '.agents', 'skills'), marker: 'Project agents' },
      ])

      const commands = await listSkillSlashCommands(repo)
      const matches = commands.filter((c) => c.name === 'deploy')

      expect(matches).toHaveLength(1)
      expect(matches[0]!.description).toBe('User claude')
    })

    it('keeps the user copy when both scopes use .claude', async () => {
      const repo = await repoWith([
        { root: path.join(tmpHome, '.claude', 'skills'), marker: 'User claude' },
        { root: path.join('<repo>', '.claude', 'skills'), marker: 'Project claude' },
      ])

      const commands = await listSkillSlashCommands(repo)
      const matches = commands.filter((c) => c.name === 'deploy')

      expect(matches).toHaveLength(1)
      expect(matches[0]!.description).toBe('User claude')
    })

    it('lists no duplicate names at all', async () => {
      const repo = await repoWith([
        { root: path.join(tmpHome, '.claude', 'skills'), marker: 'User claude' },
        { root: path.join(tmpHome, '.agents', 'skills'), marker: 'User agents' },
        { root: path.join('<repo>', '.claude', 'skills'), marker: 'Repo claude' },
        { root: path.join('<repo>', '.agents', 'skills'), marker: 'Repo agents' },
      ])

      const names = (await listSkillSlashCommands(repo)).map((c) => c.name)

      expect(names.filter((n) => n === 'deploy')).toHaveLength(1)
      expect(new Set(names).size).toBe(names.length)
    })
  })

  /**
   * This list stands in for the CLI whenever a session's subprocess has not
   * started yet — which is every freshly opened session, i.e. exactly when a
   * user first opens the slash menu. It used to scan directories only, so a
   * brand-new session offered no built-in command and no bundled skill; a user
   * who enabled Computer Use could not select /computer-use until after they
   * had already sent a message. Measured against a live server, the list went
   * from 93 entries to 110 the moment the first message was sent.
   */
  describe('commands that exist only inside the binary', () => {
    const repoRoot = path.resolve(import.meta.dir, '..', '..', '..')

    async function emptyRepo(): Promise<string> {
      const repo = path.join(tmpHome, 'bare-workspace')
      await fs.mkdir(path.join(repo, '.git'), { recursive: true })
      return repo
    }

    it('lists bundled skills even with no skill directory on disk', async () => {
      const commands = await listSkillSlashCommands(await emptyRepo())
      const names = commands.map(c => c.name)

      // Two unconditional bundled skills — neither is behind a feature flag or
      // a user setting, so their absence means the whole category is missing.
      expect(names).toContain('simplify')
      expect(names).toContain('batch')
      expect(commands.find(command => command.name === 'simplify')?.kind).toBe('skill')
    })

    it('lists built-in commands the headless CLI can run', async () => {
      // Assembling the built-in table reads auth state; a signed-in server is
      // the case this covers. The not-signed-in case is the test below.
      const originalKey = process.env.ANTHROPIC_API_KEY
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-real-key'
      try {
        const commands = await listSkillSlashCommands(await emptyRepo())
        const names = commands.map(c => c.name)

        expect(names).toContain('compact')
        expect(names).toContain('context')
        expect(commands.find(command => command.name === 'compact')?.kind).toBe('command')
      } finally {
        if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = originalKey
      }
    })

    it('still lists bundled skills when nobody has signed in', async () => {
      // Built-ins and bundled skills are assembled together, and the built-in
      // half throws without credentials. Letting that failure take the bundled
      // skills with it would empty the slash menu for every new user — the
      // people least able to tell a missing feature from a broken one.
      //
      // Runs in its own process on purpose: the built-in table is memoized at
      // module scope, so any earlier test that built it successfully would
      // leave this one asserting against a warm cache and passing no matter
      // what the code does.
      const scriptPath = path.join(tmpHome, 'no-auth-probe.ts')
      await fs.writeFile(
        scriptPath,
        [
          `import { getCompiledInCommands } from '${path.join(repoRoot, 'src', 'commands.js')}'`,
          `import { enableConfigs } from '${path.join(repoRoot, 'src', 'utils', 'config.js')}'`,
          'enableConfigs()',
          'console.log(JSON.stringify(getCompiledInCommands().map(c => c.name)))',
        ].join('\n'),
      )

      const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome }
      delete env.ANTHROPIC_API_KEY
      delete env.CLAUDE_CODE_OAUTH_TOKEN
      const proc = Bun.spawn(['bun', 'run', scriptPath], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stdout = await new Response(proc.stdout).text()
      await proc.exited

      const lastLine = stdout.trim().split('\n').at(-1) ?? '[]'
      expect(JSON.parse(lastLine)).toContain('simplify')
    })

    it('carries descriptions, not bare names', async () => {
      const commands = await listSkillSlashCommands(await emptyRepo())
      const simplify = commands.find((c) => c.name === 'simplify')

      // A name with an empty description renders as a blank menu row: the user
      // cannot tell what the command does before running it.
      expect(simplify?.description ?? '').not.toBe('')
    })

    it('offers /computer-use before the first message only while enabled in settings', async () => {
      if (process.platform !== 'darwin' && process.platform !== 'win32') return
      const repo = await emptyRepo()
      let now = Date.now()
      const clock = spyOn(Date, 'now').mockImplementation(() => now)
      const names = async () => (await listSkillSlashCommands(repo)).map(c => c.name)
      const setEnabled = async (enabled: boolean) => {
        const url = new URL('http://localhost:3456/api/computer-use/authorized-apps')
        const response = await handleComputerUseApi(new Request(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        }), url, url.pathname.split('/').filter(Boolean))
        expect(response.status).toBe(200)
        // The server and CLI read the same file in different processes; let
        // the real gate expire its cache instead of forcing its value.
        now += 3_001
      }

      try {
        expect(await names()).not.toContain('computer-use')
        await setEnabled(true)
        expect(await names()).toContain('computer-use')
        await setEnabled(false)
        expect(await names()).not.toContain('computer-use')
      } finally {
        clock.mockRestore()
      }
    })

    it('can be asked to leave them out once the CLI has reported', async () => {
      // This process judges a command's availability against its own state,
      // which is near the CLI's but not the same — a live server offered
      // /extra-usage where the CLI did not. Since the two lists get merged, a
      // wrong guess would otherwise sit in the menu for the rest of the
      // session even after the real list arrived.
      const names = (
        await listSkillSlashCommands(await emptyRepo(), {
          includeCompiledIn: false,
        })
      ).map((c) => c.name)

      expect(names).not.toContain('simplify')
      expect(names).not.toContain('compact')
    })

    it('omits commands the user cannot invoke', async () => {
      const names = (await listSkillSlashCommands(await emptyRepo())).map(
        (c) => c.name,
      )

      // Registered with userInvocable: false — it backs a keyboard shortcut,
      // and listing it would put a row in the menu that does nothing useful.
      expect(names).not.toContain('keybindings-help')
    })

    it('lets a same-named skill on disk win', async () => {
      // Whatever the CLI would actually run has to be what the menu describes,
      // and a disk skill outranks the compiled-in copy in the CLI loader.
      const repo = await emptyRepo()
      await writeSkill(
        path.join(tmpHome, '.claude', 'skills'),
        'simplify',
        ['---', 'description: Mine, not the bundled one', '---', '', '# Hi'].join(
          '\n',
        ),
      )

      const matches = (await listSkillSlashCommands(repo)).filter(
        (c) => c.name === 'simplify',
      )

      expect(matches).toHaveLength(1)
      expect(matches[0]!.description).toBe('Mine, not the bundled one')
    })
  })

  /**
   * The desktop runs whatever a lean session's list offers and judges only the
   * built-ins it adds itself (desktop/src/lib/agentProfile.ts). So every entry
   * here must be one the lean runtime would run, however the list is asked for,
   * and the desktop's copy of the runtime's local-command table must not drift.
   */
  describe('lean slash commands', () => {
    async function leanRepo(): Promise<string> {
      const repo = path.join(tmpHome, 'lean-workspace')
      const commandsDir = path.join(repo, '.claude', 'commands')
      await fs.mkdir(path.join(repo, '.git'), { recursive: true })
      await fs.mkdir(commandsDir, { recursive: true })
      await fs.writeFile(path.join(commandsDir, 'foo.md'), ['---', 'description: Project legacy command', 'argument-hint: <topic>', '---', '', 'Run foo.'].join('\n'))
      await fs.writeFile(path.join(commandsDir, 'forked.md'), ['---', 'description: Forked legacy command', 'context: fork', '---', '', 'Run forked.'].join('\n'))
      await writeSkill(path.join(repo, '.claude', 'skills'), 'inline-skill', ['---', 'description: Inline skill', '---', '', '# Inline'].join('\n'))
      await writeSkill(path.join(repo, '.claude', 'skills'), 'forked-skill', ['---', 'description: Forked skill', 'context: fork', '---', '', '# Forked'].join('\n'))
      return repo
    }

    function underLeanRuntime<T>(run: () => T): T {
      const previous = getAgentProfile()
      setAgentProfile('lean')
      try {
        return run()
      } finally {
        setAgentProfile(previous)
      }
    }

    async function withBuiltInTable<T>(run: (builtIns: Map<string, Command>) => Promise<T>): Promise<T> {
      // Assembling the built-in table reads auth state; a fake key stands in.
      const originalKey = process.env.ANTHROPIC_API_KEY
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-real-key'
      try {
        const { getCompiledInCommands } = await import('../../commands.js')
        return await run(new Map(getCompiledInCommands().map(command => [command.name, command])))
      } finally {
        if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = originalKey
      }
    }

    it('lists legacy custom commands as sourceless command rows, without forked ones', async () => {
      const repo = await leanRepo()
      // Asked the way a lean session asks (getSessionSlashCommands).
      const lean = await listSkillSlashCommands(repo, { includeCompiledIn: false, agentProfile: 'lean' })

      expect(lean).toContainEqual({ name: 'foo', description: 'Project legacy command', argumentHint: '<topic>', kind: 'command' })
      expect(lean).toContainEqual({ name: 'inline-skill', description: 'Inline skill', kind: 'skill', source: 'project' })
      expect(lean.map(command => command.name)).not.toContain('forked')
      expect(lean.map(command => command.name)).not.toContain('forked-skill')
      const standard = (await listSkillSlashCommands(repo, { includeCompiledIn: false })).map(command => command.name)
      expect(standard).toEqual(expect.arrayContaining(['foo', 'forked', 'inline-skill', 'forked-skill']))
    })

    it('tells the skills list which skills a lean session cannot run', async () => {
      // A new-session draft has no session list yet: it fetches the skills and
      // lets the user choose lean afterwards, so each skill carries the answer.
      const repo = await leanRepo()
      const { req, url, segments } = makeRequest(`/api/skills?cwd=${encodeURIComponent(repo)}`)
      const body = await (await handleSkillsApi(req, url, segments)).json() as {
        skills: Array<{ name: string; context?: string; leanCompatible?: boolean }>
      }

      expect(body.skills).toContainEqual(expect.objectContaining({ name: 'inline-skill', leanCompatible: true }))
      expect(body.skills).toContainEqual(expect.objectContaining({ name: 'forked-skill', context: 'fork', leanCompatible: false }))
    })

    it('offers no compiled-in command the lean runtime would refuse', async () => {
      const repo = await leanRepo()
      await withBuiltInTable(async (builtIns) => {
        const refused = (entries: SkillSlashCommand[]) => underLeanRuntime(() => entries
          .filter(entry => {
            const builtIn = builtIns.get(entry.name)
            return builtIn !== undefined && !isAgentProfileCommandSupported(builtIn)
          })
          .map(entry => entry.name))

        // Not vacuous: a standard list carries built-ins lean refuses.
        expect(refused(await listSkillSlashCommands(repo))).not.toEqual([])
        const lean = await listSkillSlashCommands(repo, { agentProfile: 'lean' })
        expect(refused(lean)).toEqual([])
        expect(lean.map(command => command.name)).toContain('foo')
      })
    })

    it('keeps the desktop copy of the lean local-command table in step with the runtime', async () => {
      const { LEAN_LOCAL_COMMAND_NAMES } = await import('../../../desktop/src/lib/agentProfile.js')
      await withBuiltInTable(async (builtIns) => {
        const locals = [...builtIns.values()].filter(command => command.type !== 'prompt')
        underLeanRuntime(() => {
          // Every built-in the desktop keeps in lean is one the runtime runs...
          expect([...LEAN_LOCAL_COMMAND_NAMES].filter(name => !isAgentProfileCommandSupported({ name, type: 'local' }))).toEqual([])
          // ...and every local built-in the runtime keeps, the desktop keeps.
          expect(locals
            .filter(command => isAgentProfileCommandSupported(command) !== LEAN_LOCAL_COMMAND_NAMES.has(command.name))
            .map(command => command.name)).toEqual([])
        })
      })
    })
  })
})
