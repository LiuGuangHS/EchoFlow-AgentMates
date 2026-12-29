import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { Select } from '../../components/CustomSelect/index.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Text } from '../../ink.js'
import { collectMemoryMarkdown } from '../../memdir/memoryScan.js'
import { getMemoryLaunchOptions } from '../../memdir/paths.js'
import {
  checkMemoryLink, checkProjectMemoryDirectory, getMemoryBaseDir,
  memoryDirectoryIdentity, memoryProjectLabel, projectMemoryIdentity,
} from '../../memdir/projectMemory.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { safeParseJSONWithoutCache } from '../../utils/json.js'
import { lockSync } from '../../utils/lockfile.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { sanitizePath } from '../../utils/path.js'
import { getSettingsFilePathForSource, parseSettingsFile, updateSettingsForSource } from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'

function checkSettingsDirectory(file: string) {
  const parent = lstatSync(dirname(file), { throwIfNoEntry: false })
  if (parent && !parent.isDirectory()) throw new Error('Choose a regular local settings directory.')
}

function localDirectory(file: string): string | undefined {
  checkSettingsDirectory(file)
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new Error('Choose a regular local settings file.')
  }
  if (!entry) return
  const { settings, errors } = parseSettingsFile(file)
  const raw = readFileSync(file, 'utf8').trim()
  // The settings writer normalizes invalid rules. Refuse a lossy round trip.
  if (!settings || errors.length || !isDeepStrictEqual(settings, raw ? safeParseJSONWithoutCache(raw) : {})) {
    throw new Error('Review the local settings file before changing memory.')
  }
  return settings.autoMemoryDirectory
}

function candidateIdentity(directory: string): string {
  resolveManagedStoragePath(directory, 'auto-memory directory')
  checkProjectMemoryDirectory(dirname(directory))
  checkMemoryLink(directory, join(directory, 'MEMORY.md'))
  return memoryDirectoryIdentity(statSync(directory, { bigint: true }))
}

export async function chooseProjectMemory(action: 'recover' | 'reset', onDone: LocalJSXCommandOnDone) {
  const finish = (message: string) => onDone(message, { display: 'system' })
  const cancel = () => finish('Kept the current memory settings.')
  const failed = (error: unknown) => finish(error instanceof Error ? error.message : String(error))
  try {
    resetSettingsCache()
    const { cwd: launch, override } = getMemoryLaunchOptions()
    const original = getOriginalCwd()
    if (original !== launch.normalize('NFC')) {
      throw new Error('Reopen the project in its launch directory to change local memory.')
    }
    const file = getSettingsFilePathForSource('localSettings', launch)!
    const local = localDirectory(file)
    const projects = resolveManagedStoragePath(join(getMemoryBaseDir(), 'projects'), 'auto-memory projects')
    const project = projectMemoryIdentity(launch)
    // Older desktop launches without a Git root kept the native spelling.
    const nativeId = sanitizePath(project.root)
    const matchesProject = (id: string) => id === project.legacyId || id === nativeId ||
      ((id === project.prefix || id.startsWith(project.prefix + '~')) && !!memoryProjectLabel(id))
    const candidates = new Map<string, string>()
    const options = [{ label: 'Keep current settings', value: 'cancel' }]
    const recovered = action === 'reset' && local
      ? resolveManagedStoragePath(local, 'auto-memory directory')
      : undefined
    if (action === 'reset') {
      const id = recovered && basename(dirname(recovered))
      if (!id || !matchesProject(id) || recovered !== join(projects, id, 'memory')) {
        finish('No recovered memory directory is configured for this launch directory.')
        return null
      }
      options.push({ label: 'Remove the local memory override for ' + recovered, value: 'reset' })
    } else {
      if (override || local !== undefined) {
        finish('A memory override is already configured. Use /memory reset to undo a previous recovery.')
        return null
      }
      if (lstatSync(projects, { throwIfNoEntry: false })) {
        checkMemoryLink(dirname(projects), projects)
        for (const id of (await readdir(projects)).filter(matchesProject).sort()) {
          if (id === project.id) continue
          const directory = join(projects, id, 'memory')
          try {
            const identity = candidateIdentity(directory)
            const files = await collectMemoryMarkdown(realpathSync(directory), { limit: 1 })
            if (!files.length) continue
            candidates.set(directory, identity)
            options.push({ label: 'Use ' + directory, value: directory })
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
    function select(value: string) {
      if (value === 'cancel' || (action === 'reset' && value !== 'reset')) return cancel()
      try {
        if (getOriginalCwd() !== original || getMemoryLaunchOptions().cwd !== launch ||
            projectMemoryIdentity(launch).id !== project.id) {
          throw new Error('The project changed. Reopen /memory.')
        }
        checkSettingsDirectory(file)
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        const release = lockSync(file, { realpath: false })
        try {
          resetSettingsCache()
          if (localDirectory(file) !== local || getMemoryLaunchOptions().override !== override ||
              resolveManagedStoragePath(join(getMemoryBaseDir(), 'projects'), 'auto-memory projects') !== projects ||
              (local && recovered && resolveManagedStoragePath(local, 'auto-memory directory') !== recovered)) {
            throw new Error('Memory settings changed. Reopen /memory.')
          }
          if (action === 'recover' && (!candidates.has(value) || candidateIdentity(value) !== candidates.get(value))) {
            throw new Error('The memory folder changed. Reopen /memory recover.')
          }
          const { error } = updateSettingsForSource('localSettings', {
            autoMemoryDirectory: action === 'reset' ? undefined : value,
          }, launch)
          if (error) throw error
        } finally {
          release()
        }
        finish(action === 'reset'
          ? 'Removed the local memory override. Restart to apply.'
          : 'Restart in ' + launch + ' to use ' + value + '. Use /memory reset to undo.')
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
