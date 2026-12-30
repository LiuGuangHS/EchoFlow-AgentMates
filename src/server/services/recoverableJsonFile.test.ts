import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { join, relative } from 'node:path'
import { createServerTestSandbox, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { getSettingsFilePathForSource, updateSettingsForSource } from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { ApiError } from '../middleware/errorHandler.js'
import { resetPersistentStorageMigrationsForTests } from './persistentStorageMigrations.js'
import { publishJsonFile, replaceSnapshot, withJsonFileLease } from './recoverableJsonFile.js'
import { SettingsService } from './settingsService.js'

const original = '{"model":"initial","network":{"future":true},"extension":{"label":"保留","id":9007199254740993}}\n'
const envKeys = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const
let previousEnv: Partial<NodeJS.ProcessEnv>
let home: string
let config: string
let shared: string
let file: string
let target: string

beforeEach(async () => {
  home = await createServerTestSandbox()
  config = join(home, 'config')
  shared = join(home, 'shared')
  file = join(config, 'settings.json')
  target = join(shared, 'user.json')
  previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  process.env.HOME = process.env.USERPROFILE = home
  process.env.CLAUDE_CONFIG_DIR = config
  resetSettingsCache()
  await fs.mkdir(config)
  await fs.mkdir(shared)
})

afterEach(() => {
  resetSettingsCache()
  resetPersistentStorageMigrationsForTests()
  for (const key of envKeys) {
    const value = previousEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  removeTestSandbox(home, 'recoverable JSON publication')
})

async function expectNoStagingFiles() {
  for (const directory of [config, shared]) {
    const names = await fs.readdir(directory)
    expect(names.filter(name => name.includes('.tmp.') || name.endsWith('.lock'))).toEqual([])
  }
}

describe.skipIf(process.platform === 'win32')('relative user settings links', () => {
  beforeEach(async () => {
    await fs.writeFile(target, original)
    await fs.chmod(target, 0o640)
    await fs.symlink(relative(config, target), file)
  })

  test('alternating CLI and server edits preserve the link, target mode and unknown settings', async () => {
    const service = new SettingsService()
    expect(getSettingsFilePathForSource('userSettings')).toBe(file)
    expect(updateSettingsForSource('userSettings', { model: 'cli' }).error).toBeNull()
    expect(await fs.readlink(file)).toBe(relative(config, target))
    expect((await service.getUserSettings()).model).toBe('cli')
    await service.updateUserSettings({ network: { aiRequestTimeoutMs: 30_000 } })
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true)
    expect(await fs.readlink(file)).toBe(relative(config, target))
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640)
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeNull()
    const saved = await fs.readFile(target, 'utf8')
    expect(saved).toContain('9007199254740993')
    expect(JSON.parse(saved)).toEqual({
      ...JSON.parse(original), model: 'cli', effortLevel: 'high',
      network: { future: true, aiRequestTimeoutMs: 30_000 },
    })
    expect(await service.getUserSettings()).toEqual(JSON.parse(saved))
    expect(await fs.readlink(file)).toBe(relative(config, target))
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640)
    await expectNoStagingFiles()
  })

  for (const change of ['redirect link', 'replace target inode'] as const) {
    test('rejects an identical settings file swapped during staging: ' + change, async () => {
      const other = join(shared, 'other.json')
      await fs.writeFile(other, original)
      await fs.chmod(other, 0o640)
      const first = (await fs.stat(target, { bigint: true })).ino
      const second = (await fs.stat(other, { bigint: true })).ino
      expect(first).not.toBe(second)
      const redirect = change === 'redirect link'
      const saved = join(shared, 'saved.json')
      let swapped = false
      let publishCalled = false
      const write = new SettingsService().updateUserSettings({ model: 'stale' }, update =>
        replaceSnapshot({ ...update, beforePublish() { publishCalled = true } }, undefined, async () => {
          if (redirect) {
            await fs.symlink(relative(config, other), file + '.next')
            await fs.rename(file + '.next', file)
          } else {
            await fs.rename(target, saved)
            await fs.rename(other, target)
          }
          swapped = true
        }),
      )
      await expect(write).rejects.toMatchObject({ statusCode: 409 })
      expect(swapped).toBe(true)
      expect(publishCalled).toBe(false)
      expect(await fs.readlink(file)).toBe(relative(config, redirect ? other : target))
      const firstPath = redirect ? target : saved
      const secondPath = redirect ? other : target
      expect((await fs.stat(firstPath, { bigint: true })).ino).toBe(first)
      expect((await fs.stat(secondPath, { bigint: true })).ino).toBe(second)
      expect(await fs.readFile(firstPath, 'utf8')).toBe(original)
      expect(await fs.readFile(secondPath, 'utf8')).toBe(original)
      await expectNoStagingFiles()
    })
  }

  test('beforePublish can still veto a linked settings write after participant verification', async () => {
    const order: string[] = []
    const veto = ApiError.conflict('Fixture selection changed')
    const write = new SettingsService().updateUserSettings({ model: 'stale' }, update =>
      replaceSnapshot({
        ...update,
        beforePublish() {
          order.push('publish')
          throw veto
        },
      }, undefined, async () => { order.push('verified') }),
    )
    await expect(write).rejects.toBe(veto)
    expect(order).toEqual(['verified', 'publish'])
    expect(await fs.readlink(file)).toBe(relative(config, target))
    expect(await fs.readFile(target, 'utf8')).toBe(original)
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640)
    await expectNoStagingFiles()
  })
})

test('ordinary JSON updates publish a private file at the requested path', async () => {
  const index = join(config, 'providers.json')
  const previous = Buffer.from('{"providers":[]}')
  await fs.writeFile(index, previous)
  if (process.platform !== 'win32') await fs.chmod(index, 0o640)
  const next = { providers: [], activeId: null }
  await withJsonFileLease(index, () => publishJsonFile(index, previous, next))
  expect(JSON.parse(await fs.readFile(index, 'utf8'))).toEqual(next)
  if (process.platform !== 'win32') expect((await fs.stat(index)).mode & 0o777).toBe(0o600)
  await expectNoStagingFiles()
})

test.skipIf(process.platform === 'win32')('a non-settings write replaces the link itself and leaves its target alone', async () => {
  const index = join(config, 'providers.json')
  const previous = Buffer.from('{"providers":[]}')
  await fs.writeFile(target, previous)
  await fs.symlink(relative(config, target), index)
  const next = { providers: [], activeId: null }
  await withJsonFileLease(index, () => publishJsonFile(index, previous, next))
  expect((await fs.lstat(index)).isFile()).toBe(true)
  expect(JSON.parse(await fs.readFile(index, 'utf8'))).toEqual(next)
  expect(await fs.readFile(target)).toEqual(previous)
  await expectNoStagingFiles()
})
