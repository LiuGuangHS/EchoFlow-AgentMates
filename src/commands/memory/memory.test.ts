import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Children, isValidElement, type ReactNode } from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import {
  getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot,
} from '../../bootstrap/state.js'
import { getAutoMemEntrypoint, getAutoMemPath } from '../../memdir/paths.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getAgentMemoryEntrypoint, isAgentMemoryPath } from '../../tools/AgentTool/agentMemory.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import * as instructions from '../../utils/claudemd.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import * as gitignore from '../../utils/git/gitignore.js'
import * as lockfile from '../../utils/lockfile.js'
import { getProjectDir } from '../../utils/sessionStoragePortable.js'
import * as managed from '../../utils/settings/managedPath.js'
import { getSettingsForSource } from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import memory from './index.js'

let home: string
let root: string
let legacy: string
let local: string
let original: { config?: string; remote?: string; project: string; cwd: string }
const spies: Array<{ mockRestore(): void }> = []

beforeEach(async () => {
  original = {
    config: process.env.CLAUDE_CONFIG_DIR, remote: process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR,
    project: getProjectRoot(), cwd: getOriginalCwd(),
  }
  home = await mkdtemp(join(tmpdir(), 'memory-recovery-'))
  process.env.CLAUDE_CONFIG_DIR = join(home, 'config')
  delete process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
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
    spyOn(managed, 'getManagedFilePath').mockReturnValue(join(home, 'managed')),
    spyOn(managed, 'getManagedSettingsDropInDir').mockReturnValue(join(home, 'managed', 'managed-settings.d')),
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
  if (original.remote === undefined) delete process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
  else process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = original.remote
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

test('memory recovery cancellation retires the choice without reloading unrelated settings', async () => {
  const other = join(home, 'other')
  const settings = join(other, '.claude', 'settings.local.json')
  await mkdir(dirname(settings), { recursive: true })
  await writeFile(settings, JSON.stringify({ autoMemoryEnabled: true }))
  expect(getSettingsForSource('localSettings', other)?.autoMemoryEnabled).toBe(true)
  await writeFile(settings, JSON.stringify({ autoMemoryEnabled: false }))
  const initial = await readFile(local, 'utf8')
  const pending = await open('recover')
  pending.menu!.onCancel()
  pending.menu!.onChange(legacy)
  expect(pending.messages).toHaveLength(1)
  expect(await readFile(local, 'utf8')).toBe(initial)
  expect(getSettingsForSource('localSettings', other)?.autoMemoryEnabled).toBe(true)
})

test.each(['managed-settings.json', 'managed-settings.d/10-memory.json'])(
  'memory recovery rechecks %s under the confirmation lock without reloading other workspaces',
  async name => {
    const policy = join(home, 'managed', name)
    if (name.startsWith('managed-settings.d/')) {
      await mkdir(dirname(policy), { recursive: true })
      await writeFile(policy, '{}')
    }
    const other = join(home, 'other')
    const settings = join(other, '.claude', 'settings.local.json')
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, JSON.stringify({ autoMemoryEnabled: true }))
    expect(getSettingsForSource('localSettings', other)?.autoMemoryEnabled).toBe(true)
    const initial = await readFile(local, 'utf8')
    const pending = await open('recover')
    expect(pending.menu?.options.map(option => option.value)).toContain(legacy)

    await writeFile(settings, JSON.stringify({ autoMemoryEnabled: false }))
    await mkdir(dirname(policy), { recursive: true })
    const directory = join(home, 'admin-memory')
    await writeFile(policy, JSON.stringify({ autoMemoryDirectory: directory }))
    pending.menu!.onChange(legacy)
    expect(pending.messages).toEqual(['Memory settings changed. Reopen /memory.'])
    expect(await readFile(local, 'utf8')).toBe(initial)
    expect(getSettingsForSource('policySettings')?.autoMemoryDirectory).toBe(directory)
    expect(getSettingsForSource('localSettings', other)?.autoMemoryEnabled).toBe(true)
  },
)

test.each(['override', 'checkout'])(
  'memory recovery rechecks the %s after the shared settings writer acquires its lock',
  async change => {
    const pending = await open('recover')
    const initial = await readFile(local, 'utf8')
    const replacement = JSON.stringify({ autoMemoryDirectory: join(home, 'explicit'), future: 42 })
    const acquire = lockfile.lockSync
    using locks = spyOn(lockfile, 'lockSync').mockImplementation((path, options) => {
      const release = acquire(path, options)
      if (options?.lockfilePath === local + '.lock') {
        if (change === 'override') writeFileSync(local, replacement)
        else {
          renameSync(join(root, '.git'), join(home, 'previous-git'))
          mkdirSync(join(root, '.git'))
        }
      }
      return release
    })
    pending.menu!.onChange(legacy)
    expect(locks).toHaveBeenCalledTimes(1)
    expect(pending.messages).toEqual([change === 'override'
      ? 'Memory settings changed. Reopen /memory.'
      : 'The project changed. Reopen /memory.'])
    expect(await readFile(local, 'utf8')).toBe(change === 'override' ? replacement : initial)
    expect(await readdir(dirname(local))).toEqual(['settings.local.json'])
  },
)

test('memory recovery fails on a busy settings lock and can retry after release', async () => {
  const initial = await readFile(local, 'utf8')
  const pending = await open('recover')
  const release = lockfile.lockSync(local + '.other', { realpath: false, lockfilePath: local + '.lock' })
  try {
    pending.menu!.onChange(legacy)
    expect(pending.messages[0]).toContain('Lock file is already being held')
    expect(await readFile(local, 'utf8')).toBe(initial)
  } finally {
    release()
  }
  const retry = await open('recover')
  retry.menu!.onChange(legacy)
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual({ ...JSON.parse(initial), autoMemoryDirectory: legacy })
})

test('memory recovery offers remote Agent-only notes by explicit choice and revokes access on reset', async () => {
  await rm(legacy, { recursive: true })
  const agents = join(dirname(legacy), 'agent-memory-local')
  const old = join(agents, 'reviewer', 'MEMORY.md')
  await mkdir(dirname(old), { recursive: true })
  await writeFile(join(agents, 'loose.md'), 'outside any agent')
  const settings = await readFile(local, 'utf8')
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = process.env.CLAUDE_CONFIG_DIR!
  expect((await open('recover')).menu).toBeUndefined()
  delete process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
  await writeFile(old, 'older review')
  expect((await open('recover')).menu).toBeUndefined()

  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = process.env.CLAUDE_CONFIG_DIR!
  restart()
  const current = getAgentMemoryEntrypoint('reviewer', 'local')
  const currentIndex = getAutoMemEntrypoint()
  await mkdir(dirname(currentIndex), { recursive: true })
  await writeFile(currentIndex, 'current project', { flag: 'wx' })
  await mkdir(dirname(current), { recursive: true })
  await writeFile(current, 'current review', { flag: 'wx' })
  const oldWritePermission = () => runWithCwdOverride(getProjectRoot(), async () => {
    const decision = await FileWriteTool.checkPermissions(
      { file_path: old, content: 'new review' }, createToolUseContext(getDefaultAppState()),
    )
    return decision.behavior
  })
  expect(isAgentMemoryPath(old)).toBe(false)
  expect(await oldWritePermission()).not.toBe('allow')
  const choice = await open('recover')
  expect(choice.menu?.options.map(option => option.value)).toEqual(['cancel', legacy])
  expect(choice.menu!.options[1]!.label).toContain(agents)
  expect(choice.menu!.options[1]!.label).toContain('no project notes found')
  choice.menu!.onCancel()
  expect(await readFile(local, 'utf8')).toBe(settings)

  const recover = await open('recover')
  recover.menu!.onChange(legacy)
  expect(recover.messages[0]).toContain(agents)
  restart()
  expect(getAgentMemoryEntrypoint('reviewer', 'local')).toBe(old)
  expect(isAgentMemoryPath(old)).toBe(true)
  expect(await oldWritePermission()).toBe('allow')
  expect(isAgentMemoryPath(current)).toBe(false)
  expect(resolve(getAutoMemPath())).toBe(legacy)
  expect(await readdir(dirname(legacy))).toEqual(['agent-memory-local'])

  const other = join(home, '其他-repo')
  await mkdir(join(other, '.git'), { recursive: true })
  await mkdir(join(other, '.claude'))
  await writeFile(join(other, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: legacy }))
  setOriginalCwd(other)
  setProjectRoot(other)
  restart()
  expect(await oldWritePermission()).not.toBe('allow')
  setOriginalCwd(root)
  setProjectRoot(root)
  restart()
  const reset = await open('reset')
  expect(reset.menu?.options.find(option => option.value === 'reset')?.label).toContain(agents)
  reset.menu!.onChange('reset')
  restart()
  expect(getAgentMemoryEntrypoint('reviewer', 'local')).toBe(current)
  expect(await readFile(getAutoMemEntrypoint(), 'utf8')).toBe('current project')
  expect(isAgentMemoryPath(old)).toBe(false)
  expect(await oldWritePermission()).not.toBe('allow')
  expect(await readFile(old, 'utf8')).toBe('older review')
  expect(await readFile(current, 'utf8')).toBe('current review')
  expect(JSON.parse(await readFile(local, 'utf8'))).toEqual(JSON.parse(settings))
})

test.each(['removed', 'replaced'])('memory recovery refuses an Agent-only note %s during confirmation', async change => {
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = process.env.CLAUDE_CONFIG_DIR!
  await rm(legacy, { recursive: true })
  const note = join(dirname(legacy), 'agent-memory-local', 'reviewer', 'topic.md')
  await mkdir(dirname(note), { recursive: true })
  await writeFile(note, 'reviewed')
  const initial = await readFile(local, 'utf8')
  const pending = await open('recover')
  expect(pending.menu?.options.map(option => option.value)).toContain(legacy)
  await rename(note, join(home, 'original.md'))
  if (change === 'replaced') await writeFile(note, 'new note')
  pending.menu!.onChange(legacy)
  expect(pending.messages[0]).toContain('The memory folder changed. Reopen /memory recover.')
  expect(await readFile(local, 'utf8')).toBe(initial)
  expect(await readFile(join(home, 'original.md'), 'utf8')).toBe('reviewed')
  const fresh = await open('recover')
  if (change === 'removed') expect(fresh.menu).toBeUndefined()
  else expect(fresh.menu?.options.map(option => option.value)).toContain(legacy)
})

test('memory recovery rejects a replaced Agent folder even when the ordinary index is unchanged', async () => {
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = process.env.CLAUDE_CONFIG_DIR!
  const agents = join(dirname(legacy), 'agent-memory-local')
  const reviewer = join(agents, 'reviewer')
  await mkdir(reviewer, { recursive: true })
  await writeFile(join(reviewer, 'topic.md'), 'reviewed')
  const initial = await readFile(local, 'utf8')
  const pending = await open('recover')
  await rename(reviewer, join(home, 'previous-reviewer'))
  await mkdir(reviewer)
  await writeFile(join(reviewer, 'topic.md'), 'replacement')
  pending.menu!.onChange(legacy)
  expect(await readFile(local, 'utf8')).toBe(initial)
  expect(pending.menu!.options.find(option => option.value === legacy)?.label).toContain(agents)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('original')
  expect(await readFile(join(reviewer, 'topic.md'), 'utf8')).toBe('replacement')
})

test.each(['recover', 'reset'])('memory recovery refuses a stale /memory %s after the launch subdirectory is replaced', async action => {
  const launch = join(root, 'client')
  const file = join(launch, '.claude', 'settings.local.json')
  const choice = action === 'reset' ? { autoMemoryDirectory: legacy } : {}
  const initial = JSON.stringify({ ...choice, future: { generation: 1 } })
  const replacement = JSON.stringify({ ...choice, future: { generation: 2 } })
  const parentSettings = await readFile(local, 'utf8')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, initial)
  setProjectRoot(launch)
  setOriginalCwd(launch)
  restart()
  const pending = await open(action)
  const selected = action === 'reset' ? 'reset' : legacy
  expect(pending.menu?.options.map(option => option.value)).toContain(selected)

  // The Git anchor and the path string survive, but this is a different launch directory.
  const previous = join(root, 'archived-client')
  await rename(launch, previous)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, replacement)
  pending.menu!.onChange(selected)
  expect(await readFile(file, 'utf8')).toBe(replacement)
  const fresh = await open(action)
  fresh.menu!.onChange(selected)
  restart()
  const directory = action === 'recover' ? { autoMemoryDirectory: legacy } : {}
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...directory, future: { generation: 2 } })
  expect(resolve(getAutoMemPath()) === legacy).toBe(action === 'recover')
  expect(await readFile(join(previous, relative(launch, file)), 'utf8')).toBe(initial)
  expect(await readFile(local, 'utf8')).toBe(parentSettings)
  expect(await readFile(join(legacy, 'MEMORY.md'), 'utf8')).toBe('original')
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
