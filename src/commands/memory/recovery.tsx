import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { Select } from '../../components/CustomSelect/index.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Text } from '../../ink.js'
import { collectMemoryMarkdown } from '../../memdir/memoryScan.js'
import { getMemoryLaunchOptions } from '../../memdir/paths.js'
import {
  checkMemoryLink, checkMemoryLocalSettings, checkProjectMemoryDirectory, getMemoryBaseDir,
  matchesMemoryProject, memoryDirectoryIdentity, projectMemoryIdentity, refreshMemorySettings,
} from '../../memdir/projectMemory.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { safeParseJSONWithoutCache } from '../../utils/json.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { getSettingsFilePathForSource, parseSettingsFile, updateSettingsForSource } from '../../utils/settings/settings.js'

function localDirectory(file: string, snapshot?: Record<string, unknown>): string | undefined {
  if (!checkMemoryLocalSettings(file)) return
  const { settings, errors } = parseSettingsFile(file)
  let raw: unknown = snapshot
  if (raw === undefined) {
    const text = readFileSync(file, 'utf8').trim()
    raw = text ? safeParseJSONWithoutCache(text) : {}
  }
  // A normalized settings view can omit invalid rules. Check the original object.
  if (!settings || errors.length || !isDeepStrictEqual(settings, raw)) {
    throw new Error('Review the local settings file before changing memory.')
  }
  return settings.autoMemoryDirectory
}

function directoryIdentity(directory: string) {
  const stat = statSync(directory, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error('Expected a memory directory.')
  return memoryDirectoryIdentity(stat)
}

function recoveryLabel(directory: string) {
  if (!process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR) return directory
  return directory + ' and ' + join(dirname(directory), 'agent-memory-local')
}

function candidateIdentity(directory: string) {
  const project = dirname(directory)
  resolveManagedStoragePath(directory, 'auto-memory directory')
  checkProjectMemoryDirectory(project)
  checkMemoryLink(directory, join(directory, 'MEMORY.md'))
  const memory = directoryIdentity(directory)
  const agents = new Map<string, string>()
  let agentRoot: string | undefined
  // The same local setting also selects the remote mount's per-agent folders.
  // Bind every affected folder, including when the project index is absent.
  if (process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR) {
    const root = join(project, 'agent-memory-local')
    checkMemoryLink(project, root)
    agentRoot = directoryIdentity(root)
    if (agentRoot) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
        const folder = join(root, entry.name)
        checkMemoryLink(folder, join(folder, 'MEMORY.md'))
        const identity = directoryIdentity(folder)
        if (identity) agents.set(folder, identity)
      }
    }
  }
  return { project: directoryIdentity(project), memory, agentRoot, agents }
}

type NotePath = { directory: string; path: string }
type RecoveryCandidate = {
  identity: ReturnType<typeof candidateIdentity>
  agentNote?: NotePath & { id: string }
}

async function firstNote(directories: Iterable<string>): Promise<NotePath | undefined> {
  for (const directory of directories) {
    const [file] = await collectMemoryMarkdown(realpathSync(directory), { limit: 1 })
    if (file) return { directory, path: join(directory, file.relativePath) }
  }
}

function noteIdentity(note: NotePath) {
  const stat = statSync(note.path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || !realpathSync(note.path).startsWith(realpathSync(note.directory) + sep)) return
  return memoryDirectoryIdentity(stat)
}

async function recoveryCandidate(directory: string): Promise<RecoveryCandidate | undefined> {
  const identity = candidateIdentity(directory)
  if (identity.memory && await firstNote([directory])) return { identity }
  // With no project notes, the Agent note itself is the reason for the offer.
  const note = await firstNote(identity.agents.keys())
  if (!note) return
  const id = noteIdentity(note)
  if (id) return { identity, agentNote: { ...note, id } }
}

export async function chooseProjectMemory(action: 'recover' | 'reset', onDone: LocalJSXCommandOnDone) {
  let finished = false
  const finish = (message: string) => {
    if (finished) return
    finished = true
    onDone(message, { display: 'system' })
  }
  const cancel = () => finish('Kept the current memory settings.')
  const failed = (error: unknown) => finish(error instanceof Error ? error.message : String(error))
  try {
    const { cwd: launch } = getMemoryLaunchOptions()
    const original = getOriginalCwd()
    if (original !== launch.normalize('NFC')) {
      throw new Error('Reopen the project in its launch directory to change local memory.')
    }
    const file = getSettingsFilePathForSource('localSettings', launch)!
    const launchIdentity = directoryIdentity(launch)
    const remote = !!process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR
    refreshMemorySettings(launch)
    const { override } = getMemoryLaunchOptions(launch)
    const local = localDirectory(file)
    const projects = resolveManagedStoragePath(join(getMemoryBaseDir(), 'projects'), 'auto-memory projects')
    const project = projectMemoryIdentity(launch)
    const candidates = new Map<string, RecoveryCandidate>()
    const options = [{ label: 'Keep current settings', value: 'cancel' }]
    const recovered = action === 'reset' && local
      ? resolveManagedStoragePath(local, 'auto-memory directory')
      : undefined
    if (action === 'reset') {
      const id = recovered && basename(dirname(recovered))
      if (!recovered || !id || !matchesMemoryProject(project, id) || recovered !== join(projects, id, 'memory')) {
        finish('No recovered memory directory is configured for this launch directory.')
        return null
      }
      options.push({ label: 'Remove the local memory override for ' + recoveryLabel(recovered), value: 'reset' })
    } else {
      if (override || local !== undefined) {
        finish('A memory override is already configured. Use /memory reset to undo a previous recovery.')
        return null
      }
      if (lstatSync(projects, { throwIfNoEntry: false })) {
        checkMemoryLink(dirname(projects), projects)
        for (const id of (await readdir(projects)).sort()) {
          if (id === project.id || !matchesMemoryProject(project, id)) continue
          const directory = join(projects, id, 'memory')
          try {
            const candidate = await recoveryCandidate(directory)
            if (!candidate) continue
            candidates.set(directory, candidate)
            const label = 'Use ' + recoveryLabel(directory) + (candidate.agentNote ? ' (no project notes found)' : '')
            options.push({ label, value: directory })
          } catch {
            // One unavailable or linked folder must not hide its siblings.
          }
        }
      }
      if (!candidates.size) {
        finish('No older memory folders found for ' + project.root +
          '. For a moved project, locate the folder in Memory settings and set autoMemoryDirectory in ' + file + '.')
        return null
      }
    }
    function checkLaunchProject() {
      if (!launchIdentity || directoryIdentity(launch) !== launchIdentity ||
          getOriginalCwd() !== original || getMemoryLaunchOptions().cwd !== launch ||
          projectMemoryIdentity(launch).id !== project.id) {
        throw new Error('The project changed. Reopen /memory.')
      }
    }

    function checkSelection(value: string, snapshot: Record<string, unknown>) {
      checkLaunchProject()
      refreshMemorySettings(launch)
      if (remote !== !!process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR ||
          localDirectory(file, snapshot) !== local || getMemoryLaunchOptions().override !== override ||
          resolveManagedStoragePath(join(getMemoryBaseDir(), 'projects'), 'auto-memory projects') !== projects ||
          (local && recovered && resolveManagedStoragePath(local, 'auto-memory directory') !== recovered)) {
        throw new Error('Memory settings changed. Reopen /memory.')
      }
      if (action === 'reset') return
      const selected = candidates.get(value)
      if (!selected || !isDeepStrictEqual(candidateIdentity(value), selected.identity) ||
          (selected.agentNote && noteIdentity(selected.agentNote) !== selected.agentNote.id)) {
        throw new Error('The memory folder changed. Reopen /memory recover.')
      }
    }

    function select(value: string) {
      if (finished) return
      if (value === 'cancel' || (action === 'reset' && value !== 'reset')) return cancel()
      try {
        checkLaunchProject()
        checkMemoryLocalSettings(file)
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        let rejection: Error | undefined
        const { error } = updateSettingsForSource('localSettings', current => {
          try {
            checkSelection(value, current)
          } catch (cause) {
            rejection = cause instanceof Error ? cause : new Error(String(cause))
            return false
          }
          if (action === 'reset') delete current.autoMemoryDirectory
          else current.autoMemoryDirectory = value
          return true
        }, launch)
        if (error) throw error
        if (rejection) throw rejection
        finish(action === 'reset'
          ? 'Removed the local memory override. Restart to apply.'
          : 'Restart in ' + launch + ' to use ' + recoveryLabel(value) + '. Use /memory reset to undo.')
      } catch (error) {
        failed(error)
      }
    }
    return (
      <Dialog title="Project memory" onCancel={cancel} color="remember">
        <Text>Applies after restart from {launch} · {file}</Text>
        <Text>{action === 'recover'
          ? 'Older folders may contain other projects’ notes. Choose one to read and write in place. Existing notes stay in their folders.'
          : 'Remove only the local memory setting. All notes stay in their folders.'}</Text>
        <Select options={options} defaultFocusValue="cancel" onChange={select} onCancel={cancel} />
      </Dialog>
    )
  } catch (error) {
    failed(error)
    return null
  }
}
