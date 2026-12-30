import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as installed from '../../utils/plugins/installedPluginsManager.js'
import { pluginDataDirPath } from '../../utils/plugins/pluginDirectories.js'
import { scopeToSettingSource } from '../../utils/plugins/pluginIdentifier.js'
import * as loader from '../../utils/plugins/pluginLoader.js'
import { getSettingsForSource } from '../../utils/settings/settings.js'
import { canonicalId, legacyId, releasedConnectorFixture } from '../connectors/fixtures/releasedConnector.js'
import { disablePluginOp, enablePluginOp, uninstallPluginOp, updatePluginOp } from './pluginOperations.js'

const previousChoices = {
  [legacyId]: true,
  'default@builtin': false,
  'versioned@fixture': ['1.0.0'],
}
const concurrentChoices = {
  [legacyId]: false,
  'versioned@fixture': ['2.0.0'],
  'new@fixture': false,
}

describe('shared plugin operations', () => {
  let fixture: Awaited<ReturnType<typeof releasedConnectorFixture>>
  beforeEach(async () => { fixture = await releasedConnectorFixture() })
  afterEach(async () => { await fixture?.cleanup() })

  test.each(['removed', 'replaced'])('plugin update rejects a %s installation after staging', async kind => {
    const { files, json, readJson, projectEntry, userEntry } = fixture
    await json(files.manifest, { ...await readJson(files.manifest), version: '2.0.0' })
    const latest = await readJson(files.installed)
    latest.plugins[canonicalId] = kind === 'removed'
      ? [projectEntry]
      : [{ ...userEntry, version: '3.0.0', installPath: join(fixture.config, 'other') }, projectEntry]
    const original = loader.copyPluginToVersionedCache
    const staging = spyOn(loader, 'copyPluginToVersionedCache').mockImplementation(async (...args) => {
      const path = await original(...args)
      await json(files.installed, latest)
      return path
    })
    try {
      expect(await updatePluginOp(canonicalId, 'user')).toMatchObject({ success: false })
      expect(staging).toHaveBeenCalledTimes(1)
      expect(await readJson(files.installed)).toEqual(latest)
    } finally {
      staging.mockRestore()
    }
  })

  test('plugin update repairs a missing versioned cache before claiming success', async () => {
    const { files, userEntry, readJson } = fixture
    await rename(userEntry.installPath, join(fixture.config, 'displaced'))
    const result = await updatePluginOp(canonicalId, 'user')
    expect(result.success).toBe(true)
    expect(result.alreadyUpToDate).not.toBe(true)
    expect(await readFile(join(userEntry.installPath, 'skills/office-feishu/SKILL.md'))).toEqual(await readFile(files.skill))
    expect((await readJson(files.installed)).plugins[canonicalId][1]).toEqual(fixture.projectEntry)
  })

  test.each(['empty', 'marker'])('plugin update retains commit metadata after repairing an incomplete cache (%s)', async kind => {
    const { files, userEntry, readJson, json } = fixture
    const previous = await readJson(files.installed)
    previous.plugins[canonicalId][0].gitCommitSha = 'previous-commit'
    await json(files.installed, previous)
    await rename(userEntry.installPath, join(fixture.config, 'displaced'))
    await mkdir(userEntry.installPath)
    if (kind === 'marker') await writeFile(join(userEntry.installPath, '.orphaned_at'), '0')
    const result = await updatePluginOp(canonicalId, 'user')
    expect(result.success).toBe(true)
    expect(result.alreadyUpToDate).not.toBe(true)
    expect(await readFile(join(userEntry.installPath, 'skills/office-feishu/SKILL.md'))).toEqual(await readFile(files.skill))
    expect((await readJson(files.installed)).plugins[canonicalId][0].gitCommitSha).toBe('previous-commit')
    expect((await readJson(files.installed)).plugins[canonicalId][1]).toEqual(fixture.projectEntry)
  })

  test('uninstall preserves concurrent plugin choices while loading the disabled connector', async () => {
    const { files, json, readJson, projectEntry } = fixture
    const settings = await readJson(files.settings)
    const projectFile = join(projectEntry.projectPath, '.claude', 'settings.json')
    const project = { enabledPlugins: { [canonicalId]: true } }
    const dataFile = join(pluginDataDirPath(canonicalId), 'sentinel.json')
    await json(dataFile, { keep: true })
    await json(projectFile, project)
    await json(files.settings, { ...settings, enabledPlugins: { ...previousChoices, [canonicalId]: false } })
    fixture.resetCaches()

    // The bridge has disabled the user install. Another writer commits while
    // uninstallPluginOp awaits the real loader for the local marketplace.
    const latest = { ...settings, futureSettings: { added: 42, keep: true } }
    const pending = uninstallPluginOp(canonicalId, 'user', false)
    writeFileSync(files.settings, JSON.stringify({
      ...latest, enabledPlugins: { ...concurrentChoices, [canonicalId]: false },
    }))
    expect(await pending).toMatchObject({ success: true, pluginId: canonicalId, scope: 'user' })
    expect(await readJson(files.settings)).toEqual({ ...latest, enabledPlugins: concurrentChoices })
    expect((await readJson(files.installed)).plugins[canonicalId]).toEqual([projectEntry])
    expect(await readJson(projectFile)).toEqual(project)
    expect(await readJson(dataFile)).toEqual({ keep: true })
  })

  test.each(['user', 'project'] as const)('uninstall rollback restores only the %s choice on a busy registry and allows retry', async scope => {
    const { files, json, readJson, projectEntry, userEntry } = fixture
    const root = projectEntry.projectPath
    const projectFile = join(root, '.claude', 'settings.json')
    await json(projectFile, { enabledPlugins: { [canonicalId]: true }, future: 'keep' })
    const target = scope === 'user' ? files.settings : projectFile
    const other = scope === 'user' ? projectFile : files.settings
    const before = await readJson(target)
    const untouched = await readFile(other)
    const registry = await readFile(files.installed)
    fixture.resetCaches()
    expect(getSettingsForSource(scopeToSettingSource(scope), scope === 'project' ? root : undefined)
      ?.enabledPlugins?.[canonicalId]).toBe(true)

    const latest = {
      ...before,
      enabledPlugins: { ...concurrentChoices, [canonicalId]: scope === 'user' ? false : ['2.0.0'] },
    }
    await json(target, latest)
    const lock = files.installed + '.lock'
    await mkdir(lock)
    try {
      await expect(uninstallPluginOp(canonicalId, scope, false, root)).rejects.toThrow('Lock file is already being held')
      expect(await readJson(target)).toEqual(latest)
      expect(await readFile(other)).toEqual(untouched)
      expect(await readFile(files.installed)).toEqual(registry)
    } finally {
      await rmdir(lock)
    }

    expect(await uninstallPluginOp(canonicalId, scope, false, root)).toMatchObject({ success: true, scope })
    expect(await readJson(target)).toEqual({ ...before, enabledPlugins: concurrentChoices })
    expect(await readFile(other)).toEqual(untouched)
    expect((await readJson(files.installed)).plugins[canonicalId]).toEqual([scope === 'user' ? projectEntry : userEntry])
  })

  test.each(['other', 'same'] as const)('uninstall rollback preserves a concurrent edit to the %s key', async target => {
    const { files, readJson } = fixture
    const before = await readJson(files.settings)
    const latest = { ...before, futureSettings: { added: 42 }, enabledPlugins: { ...concurrentChoices } }
    const failure = new Error('registry changed')
    using remove = spyOn(installed, 'removePluginInstallation').mockImplementation(() => {
      const current = JSON.parse(readFileSync(files.settings, 'utf8'))
      expect(current.enabledPlugins).not.toHaveProperty(canonicalId)
      writeFileSync(files.settings, JSON.stringify({
        ...latest, enabledPlugins: { ...concurrentChoices, ...(target === 'same' && { [canonicalId]: false }) },
      }))
      throw failure
    })
    await expect(uninstallPluginOp(canonicalId, 'user', false)).rejects.toBe(failure)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(await readJson(files.settings)).toEqual({
      ...latest, enabledPlugins: { ...concurrentChoices, [canonicalId]: target !== 'same' },
    })
  })

  test('uninstall rollback reports both failures if another writer holds the settings lock', async () => {
    const { files } = fixture
    const registry = await readFile(files.installed)
    const failure = new Error('registry changed')
    const lock = files.settings + '.lock'
    using remove = spyOn(installed, 'removePluginInstallation').mockImplementation(() => {
      mkdirSync(lock)
      throw failure
    })
    try {
      await expect(uninstallPluginOp(canonicalId, 'user', false)).rejects.toMatchObject({
        cause: failure,
        message: expect.stringMatching(/registry changed.*Settings rollback failed.*Lock file is already being held/),
      })
      expect(remove).toHaveBeenCalledTimes(1)
      expect(await readFile(files.installed)).toEqual(registry)
    } finally {
      await rmdir(lock)
    }
  })

  test('uninstall rollback leaves the setting removed if the registry commit already landed', async () => {
    const { files, readJson, projectEntry } = fixture
    const original = installed.removePluginInstallation
    using remove = spyOn(installed, 'removePluginInstallation').mockImplementation((...args) => {
      original(...args)
      throw new Error('registry unlock failed')
    })
    await expect(uninstallPluginOp(canonicalId, 'user', false)).rejects.toThrow('registry unlock failed')
    expect(remove).toHaveBeenCalledTimes(1)
    expect((await readJson(files.settings)).enabledPlugins).not.toHaveProperty(canonicalId)
    expect((await readJson(files.installed)).plugins[canonicalId]).toEqual([projectEntry])
  })

  test.each([
    { id: canonicalId, scope: 'user', enabled: true },
    { id: canonicalId, scope: 'project', enabled: false },
    { id: 'fixture@builtin', scope: 'user', enabled: false },
  ] as const)('$scope toggle of $id preserves concurrent plugin choices', async ({ id, scope, enabled }) => {
    const { files, json, readJson, projectEntry } = fixture
    const root = projectEntry.projectPath
    const projectFile = join(root, '.claude', 'settings.json')
    const target = scope === 'user' ? files.settings : projectFile
    const other = scope === 'user' ? projectFile : files.settings
    await json(projectFile, { enabledPlugins: { [canonicalId]: true } })
    const untouched = await readJson(other)
    const settings = await readJson(target)
    await json(target, { ...settings, enabledPlugins: { ...previousChoices, [id]: !enabled } })
    fixture.resetCaches()
    const source = scopeToSettingSource(scope)
    expect(getSettingsForSource(source, scope === 'project' ? root : undefined)?.enabledPlugins?.[id]).toBe(!enabled)

    await json(target, { ...settings, enabledPlugins: { ...concurrentChoices, [id]: !enabled } })
    const toggle = enabled ? enablePluginOp : disablePluginOp
    expect(await toggle(id, scope, root)).toMatchObject({ success: true, pluginId: id, scope })
    expect(await readJson(target)).toEqual({ ...settings, enabledPlugins: { ...concurrentChoices, [id]: enabled } })
    expect(await readJson(other)).toEqual(untouched)
  })
})
