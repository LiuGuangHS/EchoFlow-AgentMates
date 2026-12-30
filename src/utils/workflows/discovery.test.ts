import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getInlinePlugins, getOriginalCwd, setInlinePlugins, setOriginalCwd } from '../../bootstrap/state.js'
import { resolveScriptForTesting } from '../../tools/WorkflowTool/WorkflowTool.js'
import * as commands from '../../tools/WorkflowTool/createWorkflowCommand.js'
import { getAgentProfile, setAgentProfile } from '../agentProfile.js'
import * as bundledCli from '../desktopBundledCli.js'
import { clearInstalledPluginsCache } from '../plugins/installedPluginsManager.js'
import { clearMarketplacesCache } from '../plugins/marketplaceManager.js'
import { clearPluginCache } from '../plugins/pluginLoader.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { canReadWorkflowFile, loadWorkflows, workflowFileVersion } from './discovery.js'
import { getUserWorkflowsDir } from './paths.js'
import { saveWorkflowScript } from './save.js'

function script(name: string, description: string): string {
  return `export const meta = { name: '${name}', description: '${description}' }\nreturn null\n`
}

describe('loadWorkflows', () => {
  let root: string
  let configDir: string
  let projectDir: string
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'wf-discovery-')))
    configDir = join(root, 'config')
    projectDir = join(root, 'project')
    // Redirect the personal workflows dir away from the developer's ~/.claude.
    process.env.CLAUDE_CONFIG_DIR = configDir
    await mkdir(join(configDir, 'workflows'), { recursive: true })
    await mkdir(join(projectDir, '.claude', 'workflows'), { recursive: true })
    // getProjectDirsUpToHome stops at the git root; without one it walks to
    // home, so mark this temp dir as a repository.
    await mkdir(join(projectDir, '.git'), { recursive: true })
  })

  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    await rm(root, { recursive: true, force: true })
  })

  test('resolves the personal workflows dir under CLAUDE_CONFIG_DIR', () => {
    expect(getUserWorkflowsDir()).toBe(join(configDir, 'workflows'))
  })

  async function writePlugin(plugin: string) {
    const extra = join(plugin, 'extra')
    await mkdir(join(plugin, '.claude-plugin'), { recursive: true })
    await mkdir(join(plugin, 'workflows'))
    await mkdir(extra)
    await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'checks', version: '1.0.0', workflows: './extra/audit.js',
    }))
    await writeFile(join(plugin, 'workflows', 'lint.js'), script('lint', 'Default'))
    await writeFile(join(extra, 'audit.js'), script('audit', 'Explicit'))
    await writeFile(join(extra, 'other.js'), script('other', 'Undeclared'))
  }

  test('enabled plugins expose default workflows and only the extra file declared in the manifest', async () => {
    const plugin = join(root, 'plugin')
    await writePlugin(plugin)
    const previous = getInlinePlugins()
    try {
      setInlinePlugins([plugin])
      clearPluginCache()
      const workflows = await loadWorkflows(projectDir)
      expect(workflows.filter(w => w.source === 'plugin').map(w => w.name)).toEqual([
        'checks:audit', 'checks:lint',
      ])
    } finally {
      setInlinePlugins(previous)
      clearPluginCache()
    }
  })

  test('includes bundled, personal, and project workflows', async () => {
    await writeFile(
      join(configDir, 'workflows', 'mine.js'),
      script('mine', 'Personal one'),
    )
    await writeFile(
      join(projectDir, '.claude', 'workflows', 'ours.js'),
      script('ours', 'Project one'),
    )

    const found = await loadWorkflows(projectDir)
    const byName = new Map(found.map(entry => [entry.name, entry]))
    expect(byName.get('deep-research')?.source).toBe('built-in')
    expect(byName.get('mine')?.source).toBe('userSettings')
    expect(byName.get('ours')?.source).toBe('projectSettings')
  })

  test('a project workflow shadows a personal one with the same name', async () => {
    await writeFile(
      join(configDir, 'workflows', 'review.js'),
      script('review', 'Personal review'),
    )
    await writeFile(
      join(projectDir, '.claude', 'workflows', 'review.js'),
      script('review', 'Project review'),
    )

    const found = await loadWorkflows(projectDir)
    const review = found.filter(entry => entry.name === 'review')
    expect(review).toHaveLength(1)
    expect(review[0]?.description).toBe('Project review')
    expect(review[0]?.source).toBe('projectSettings')
  })

  test('saved workflow commands resolve fresh files and obey the current profile and feature gate', async () => {
    const previousCwd = getOriginalCwd()
    const previousProfile = getAgentProfile()
    const previousDisabled = process.env.CLAUDE_CODE_DISABLE_WORKFLOWS
    try {
      setOriginalCwd(projectDir)
      setAgentProfile('standard')
      process.env.CLAUDE_CODE_DISABLE_WORKFLOWS = '0'
      resetSettingsCache()
      const snapshot = await commands.getWorkflowCommands(projectDir)
      expect(snapshot.find(command => command.name === 'deep-research')?.kind).toBe('workflow')
      expect(await commands.findSavedWorkflowCommand('deep-research')).toBeUndefined()
      expect(await commands.findSavedWorkflowCommand('review')).toBeUndefined()
      await writeFile(join(configDir, 'workflows', 'saved.js'), script('review', 'Personal'))
      expect(await commands.findSavedWorkflowCommand('review')).toMatchObject({
        name: 'review', source: 'userSettings', kind: 'workflow',
      })
      await writeFile(join(projectDir, '.claude', 'workflows', 'pinned.js'), script('review', 'Pinned'))
      const command = await commands.findSavedWorkflowCommand('review')
      expect(command).toMatchObject({ name: 'review', source: 'projectSettings', description: 'Pinned' })
      expect(command?.isEnabled?.()).toBe(true)
      expect(await commands.findSavedWorkflowCommand('plugin:review')).toBeUndefined()
      process.env.CLAUDE_CODE_DISABLE_WORKFLOWS = '1'
      expect(command?.isEnabled?.()).toBe(false)
      expect(await commands.findSavedWorkflowCommand('review')).toBeUndefined()
      process.env.CLAUDE_CODE_DISABLE_WORKFLOWS = '0'
      setAgentProfile('lean')
      expect(command?.isEnabled?.()).toBe(false)
      expect(await commands.getWorkflowCommands(projectDir)).toEqual([])
      expect(await commands.findSavedWorkflowCommand('review')).toBeUndefined()
    } finally {
      setOriginalCwd(previousCwd)
      setAgentProfile(previousProfile)
      if (previousDisabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_WORKFLOWS
      else process.env.CLAUDE_CODE_DISABLE_WORKFLOWS = previousDisabled
      resetSettingsCache()
    }
  })

  describe('phone CLI discovery', () => {
    let child: string
    let workflows: string
    let restore: () => void

    beforeEach(async () => {
      const previous = process.env.CLAUDE_APP_ROOT
      const previousCwd = getOriginalCwd()
      const mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
      restore = () => {
        mobile.mockRestore()
        setOriginalCwd(previousCwd)
        if (previous === undefined) delete process.env.CLAUDE_APP_ROOT
        else process.env.CLAUDE_APP_ROOT = previous
        resetSettingsCache()
      }
      process.env.CLAUDE_APP_ROOT = root
      child = join(projectDir, 'work')
      workflows = join(child, '.claude', 'workflows')
      await mkdir(workflows, { recursive: true })
      setOriginalCwd(child)
      resetSettingsCache()
    })

    afterEach(() => restore())

    test('uses only the installed plugin and declared scripts for the selected project', async () => {
      const plugins = join(configDir, 'plugins')
      const market = join(plugins, 'marketplaces', 'fixture')
      const plugin = join(market, 'checks')
      const date = new Date(0).toISOString()
      await writePlugin(plugin)
      await symlink(join(plugin, 'extra', 'other.js'), join(plugin, 'workflows', 'alias.js'))
      await mkdir(join(market, '.claude-plugin'))
      await writeFile(join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        name: 'fixture', owner: { name: 'Fixture' },
        plugins: [{ name: 'checks', source: './checks', version: '1.0.0' }],
      }))
      await writeFile(join(plugins, 'known_marketplaces.json'), JSON.stringify({
        fixture: { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: date },
      }))
      await writeFile(join(plugins, 'installed_plugins.json'), JSON.stringify({
        version: 2, plugins: { 'checks@fixture': [{
          scope: 'project', projectPath: child, installPath: plugin, version: '1.0.0',
          installedAt: date, lastUpdated: date,
        }] },
      }))
      await writeFile(join(child, '.claude', 'settings.json'), JSON.stringify({
        enabledPlugins: { 'checks@fixture': true },
      }))
      const names = async (cwd: string) =>
        (await loadWorkflows(cwd)).filter(item => item.source === 'plugin').map(item => item.name)
      clearInstalledPluginsCache()
      clearMarketplacesCache()
      try {
        expect(await names(child)).toEqual(['checks:audit', 'checks:lint'])
        expect(await names(projectDir)).toEqual([])
      } finally {
        clearInstalledPluginsCache()
        clearMarketplacesCache()
      }
    })

    test('tracks a run file version and rejects linked copies', async () => {
      const file = join(workflows, 'audit.js')
      await writeFile(file, script('audit', 'Original'))
      const first = await workflowFileVersion(file)
      expect(first).toMatch(/^\d+:\d+:\d+:\d+$/)
      expect(await canReadWorkflowFile(file)).toBe(true)
      await writeFile(file, script('audit', 'Edited'))
      expect(await workflowFileVersion(file)).not.toEqual(first)
      const alias = join(workflows, 'alias.js')
      await symlink(file, alias)
      expect(await canReadWorkflowFile(alias)).toBe(false)
      await link(file, join(workflows, 'copy.js'))
      expect(await workflowFileVersion(file)).toBeNull()
      expect(await canReadWorkflowFile(file)).toBe(false)
    })

    test('keeps personal commands when linked project copies would shadow them', async () => {
      const parent = join(projectDir, '.claude', 'workflows')
      const original = join(parent, 'review.js')
      await writeFile(original, script('review', 'Parent'))
      await writeFile(join(parent, 'outside.js'), script('outside', 'Parent only'))
      await writeFile(join(configDir, 'workflows', 'review.js'), script('review', 'Personal'))
      await writeFile(join(workflows, 'inside.js'), script('inside', 'Child only'))
      await symlink(original, join(workflows, 'link.js'))
      await link(original, join(workflows, 'copy.js'))
      const found = await loadWorkflows(child)
      expect(found.filter(item => item.name === 'review')).toEqual([
        expect.objectContaining({ description: 'Personal', source: 'userSettings' }),
      ])
      expect(found.map(item => item.name)).toContain('inside')
      expect(found.map(item => item.name)).not.toContain('outside')
    })

    test('rejects linked directories and never switches project after a command snapshot', async () => {
      await writeFile(join(projectDir, '.claude', 'workflows', 'outside.js'), script('outside', 'Parent only'))
      await rm(workflows, { recursive: true })
      await symlink(join(projectDir, '.claude', 'workflows'), workflows)
      const snapshot = (await commands.getWorkflowCommands(child)).map(item => item.name)
      expect(snapshot).not.toContain('outside')
      expect(snapshot).not.toContain('review')
      const saved = script('review', 'Personal')
      expect(await saveWorkflowScript({ script: saved, scope: 'user', cwd: child })).toMatchObject({ name: 'review' })
      expect(await commands.findSavedWorkflowCommand('review')).toMatchObject({ source: 'userSettings' })
      expect(await resolveScriptForTesting({ name: 'review' })).toEqual({ script: saved })
      await rm(child, { recursive: true })
      await expect(loadWorkflows(child)).rejects.toThrow()
      expect(await commands.findSavedWorkflowCommand('review')).toBeUndefined()
    })
  })

  test('skips files that are not .js or whose meta is invalid', async () => {
    await writeFile(
      join(configDir, 'workflows', 'good.js'),
      script('good', 'Fine'),
    )
    await writeFile(
      join(configDir, 'workflows', 'broken.js'),
      'const x = 1\nexport const meta = { name: "late", description: "b" }\n',
    )
    await writeFile(
      join(configDir, 'workflows', 'ignored.ts'),
      script('ignored', 'Wrong extension'),
    )

    const names = (await loadWorkflows(projectDir)).map(entry => entry.name)
    expect(names).toContain('good')
    expect(names).not.toContain('late')
    expect(names).not.toContain('ignored')
  })

  test('a missing workflows directory is not an error', async () => {
    await rm(join(configDir, 'workflows'), { recursive: true, force: true })
    const names = (await loadWorkflows(projectDir)).map(entry => entry.name)
    expect(names).toEqual(['deep-research'])
  })
})
