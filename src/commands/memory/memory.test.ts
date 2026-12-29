import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Children, isValidElement, type ReactNode } from 'react'
import {
  getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot,
} from '../../bootstrap/state.js'
import { getAutoMemEntrypoint, getAutoMemPath } from '../../memdir/paths.js'
import * as instructions from '../../utils/claudemd.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import * as gitignore from '../../utils/git/gitignore.js'
import { getProjectDir } from '../../utils/sessionStoragePortable.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import memory from './index.js'

let home: string
let root: string
let legacy: string
let local: string
let original: { config?: string; project: string; cwd: string }
const spies: Array<{ mockRestore(): void }> = []

beforeEach(async () => {
  original = { config: process.env.CLAUDE_CONFIG_DIR, project: getProjectRoot(), cwd: getOriginalCwd() }
  home = await mkdtemp(join(tmpdir(), 'memory-recovery-'))
  process.env.CLAUDE_CONFIG_DIR = join(home, 'config')
  root = join(home, '中文-repo')
  await mkdir(join(root, '.git'), { recursive: true })
  setOriginalCwd(root)
  setProjectRoot(root)
  legacy = join(getProjectDir(root), 'memory')
  local = join(root, '.claude', 'settings.local.json')
  await mkdir(legacy, { recursive: true })
  await writeFile(join(legacy, 'MEMORY.md'), 'original')
  await mkdir(dirname(local))
  await writeFile(local, JSON.stringify({ future: { keep: true }, autoMemoryEnabled: true }))
  spies.push(
    spyOn(instructions, 'getMemoryFiles').mockResolvedValue([]),
    spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined),
  )
  restart()
})

function restart() {
  resetSettingsCache()
  getAutoMemPath.cache.clear?.()
}

afterEach(async () => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore()
  setOriginalCwd(original.cwd)
  setProjectRoot(original.project)
  if (original.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = original.config
  restart()
  await rm(home, { recursive: true, force: true })
})

type Menu = {
  options: Array<{ value: string; label: string }>
  onChange(value: string): void
  onCancel(): void
}

async function open(action: string) {
  if (memory.type !== 'local-jsx') throw new Error('Missing /memory command')
  const { call } = await memory.load()
  const messages: string[] = []
  const panel = await call(message => { messages.push(message ?? '') }, {} as never, action)
  const children = isValidElement<{ children: ReactNode }>(panel) ? panel.props.children : null
  const menu = Children.toArray(children).find(
    child => isValidElement<Menu>(child) && Array.isArray(child.props.options),
  )
  return { menu: isValidElement<Menu>(menu) ? menu.props : undefined, messages }
}

test('/memory requires a choice and can restore and revoke local memory without overwriting either index', async () => {
  const current = getAutoMemEntrypoint()
  await mkdir(dirname(current), { recursive: true })
  await writeFile(current, 'new notes')
  const initial = await readFile(local, 'utf8')
  const cancelled = await open('recover')
  expect(cancelled.menu?.options[0]?.value).toBe('cancel')
  cancelled.menu!.onCancel()
  expect(await readFile(local, 'utf8')).toBe(initial)
  const recover = await open('recover')
  expect(recover.menu?.options.map(option => option.value)).toContain(legacy)
  recover.menu!.onChange(legacy)
  expect(recover.messages[0]).toContain('/memory reset')
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual({
    ...JSON.parse(initial), autoMemoryDirectory: legacy,
  })
  restart()
  expect(resolve(getAutoMemPath())).toBe(legacy)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('original')
  const reset = await open('reset')
  reset.menu!.onChange('reset')
  restart()
  expect(getAutoMemEntrypoint()).toBe(current)
  expect(await readFile(current, 'utf8')).toBe('new notes')
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('original')
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual(JSON.parse(initial))
  expect(await readdir(legacy)).toEqual(['MEMORY.md'])
})

test.skipIf(process.platform !== 'linux')('/memory offers both native desktop and NFC legacy paths only by choice', async () => {
  const native = join(home, 'cafe\u0301')
  const normalized = native.normalize('NFC')
  await mkdir(join(native, '.git'), { recursive: true })
  await mkdir(join(normalized, '.git'), { recursive: true })
  setOriginalCwd(native)
  setProjectRoot(native)
  spies.push(spyOn(process, 'cwd').mockReturnValue(native))
  const folders = [native, normalized].map(cwd => join(getProjectDir(cwd), 'memory'))
  for (const folder of folders) {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'MEMORY.md'), 'old')
  }
  expect(folders).not.toContain(resolve(getAutoMemPath()))
  const { menu } = await open('recover')
  expect(menu?.options.map(option => option.value).sort()).toEqual(['cancel', ...folders].sort())
  menu!.onChange(folders[0]!)
  restart()
  expect(resolve(getAutoMemPath())).toBe(folders[0]!)
  expect(await readdir(normalized)).toEqual(['.git'])
  const reset = await open('reset')
  reset.menu!.onChange('reset')
  restart()
  expect(folders).not.toContain(resolve(getAutoMemPath()))
})

test('/memory reset follows storage relocation and rechecks the mapping before removing the override', async () => {
  const oldRoot = process.env.CLAUDE_CONFIG_DIR!
  const current = getAutoMemEntrypoint()
  const recover = await open('recover')
  recover.menu!.onChange(legacy)
  const configured = await readFile(local, 'utf8')
  const migrated = join(home, 'moved')
  process.env.CLAUDE_CONFIG_DIR = migrated
  const destination = join(migrated, relative(oldRoot, legacy))
  const migratedCurrent = join(migrated, relative(oldRoot, current))
  await mkdir(destination, { recursive: true })
  await mkdir(dirname(migratedCurrent), { recursive: true })
  await writeFile(join(destination, 'MEMORY.md'), 'moved notes')
  await writeFile(migratedCurrent, 'dedicated')
  const internal = getEchoFlowInternalDir(migrated)
  await mkdir(internal, { recursive: true })
  const mapTo = (to: string) => writeFile(join(internal, 'storage-relocations.json'), JSON.stringify({
    version: 2, previousRoots: [oldRoot], mappings: [{ from: oldRoot, to }],
  }))
  await mapTo('.')
  restart()
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('moved notes')
  const pending = await open('reset')
  expect(pending.menu?.options.at(-1)?.label).toContain(destination)
  await mapTo('other')
  pending.menu!.onChange('reset')
  expect(await readFile(local, 'utf8')).toBe(configured)
  expect((await open('reset')).menu).toBeUndefined()

  await mapTo('.')
  const reset = await open('reset')
  reset.menu!.onChange('reset')
  restart()
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual({ future: { keep: true }, autoMemoryEnabled: true })
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('dedicated')
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('original')
  expect(await readFile(join(destination, 'MEMORY.md'), 'utf8')).toBe('moved notes')
})

test('/memory offers a previous checkout for explicit recovery even after empty prompt setup', async () => {
  const previous = resolve(getAutoMemPath())
  await mkdir(previous, { recursive: true })
  await writeFile(join(previous, 'MEMORY.md'), 'previous checkout')
  await rename(join(root, '.git'), join(home, 'first-git'))
  await mkdir(join(root, '.git'))
  restart()
  await mkdir(getAutoMemPath(), { recursive: true })
  const { menu } = await open('recover')
  expect(menu?.options.map(option => option.value)).toContain(previous)
  menu!.onChange(previous)
  restart()
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('previous checkout')
  await rename(join(root, '.git'), join(home, 'second-git'))
  await rename(join(home, 'first-git'), join(root, '.git'))
  restart()
  const reset = await open('reset')
  expect(reset.menu?.options.map(option => option.value)).toContain('reset')
  reset.menu!.onChange('reset')
  expect(JSON.parse(await readFile(local, 'utf8'))).not.toHaveProperty('autoMemoryDirectory')
})

test('/memory creates local settings on first recovery and refuses a settings directory replaced by a link', async () => {
  await rm(dirname(local), { recursive: true })
  const first = await open('recover')
  const redirected = join(home, 'other')
  await mkdir(redirected)
  await symlink(redirected, dirname(local), 'dir')
  first.menu!.onChange(legacy)
  expect(await readdir(redirected)).toEqual([])
  await rm(dirname(local))
  const second = await open('recover')
  second.menu!.onChange(legacy)
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual({ autoMemoryDirectory: legacy })
})

test('/memory rechecks the selected directory and local settings after the menu opens', async () => {
  const original = await readFile(local, 'utf8')
  const first = await open('recover')
  await rename(legacy, join(home, 'saved'))
  await symlink(join(home, 'saved'), legacy, 'dir')
  first.menu!.onChange(legacy)
  expect(await readFile(local, 'utf8')).toBe(original)
  await rm(legacy)
  await rename(join(home, 'saved'), legacy)
  const second = await open('recover')
  const changed = JSON.stringify({ autoMemoryDirectory: join(home, 'config', 'explicit') })
  await writeFile(local, changed)
  second.menu!.onChange(legacy)
  expect(await readFile(local, 'utf8')).toBe(changed)
  expect((await open('recover')).menu).toBeUndefined()
  expect((await open('reset')).menu).toBeUndefined()
})
