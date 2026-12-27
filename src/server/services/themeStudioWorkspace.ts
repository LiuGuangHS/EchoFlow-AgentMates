import { lstat, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createPrivateStorageTempDirectory, ensurePrivateStorageTempRoot } from '../../utils/cachePaths.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { ECHOFLOW_APP_ID, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'

const markerName = '.echoflow-theme-studio'
const studioName = /^theme-studio-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/

async function ownership(directory: string) {
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) return
  return JSON.stringify({
    owner: ECHOFLOW_APP_ID, purpose: 'theme-studio', version: 1, host: hostname(),
    directory, device: String(info.dev), inode: String(info.ino),
  })
}

export async function releaseThemeStudioWorkspace(directory: string) {
  if (!studioName.test(basename(directory)) || dirname(directory) !== ensurePrivateStorageTempRoot()) return
  try {
    const expected = await ownership(directory)
    if (!expected) return
    const marker = join(directory, markerName)
    const info = await lstat(marker)
    if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(expected)) return
    resolveManagedStoragePath(marker, 'Theme studio marker')
    if (await readFile(marker, 'utf8') !== expected) return
    if (dirname(directory) !== ensurePrivateStorageTempRoot() || await ownership(directory) !== expected) return
    await rm(directory, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function removeOrphans(internal: string) {
  if (!(await lstat(internal)).isDirectory() || !(await lstat(join(internal, 'tmp'))).isDirectory()) return
  const temporary = ensurePrivateStorageTempRoot()
  for (const entry of await readdir(temporary, { withFileTypes: true })) {
    const match = studioName.exec(entry.name)
    if (!match || !entry.isDirectory()) continue
    const owner = Number(match[1])
    if (owner === process.pid || owner > 0x7fffffff) continue
    try {
      process.kill(owner, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
      await releaseThemeStudioWorkspace(join(temporary, entry.name))
    }
  }
}

let scan: { internal: string; pending: Promise<void> } | undefined

export function recoverThemeStudioWorkspaces() {
  const internal = getEchoFlowInternalDir()
  if (scan?.internal !== internal) {
    const pending = removeOrphans(internal).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (scan?.pending === pending) scan = undefined
      console.warn('Could not recover theme studio workspaces', error)
    })
    scan = { internal, pending }
  }
  return scan.pending
}

export async function createThemeStudioWorkspace() {
  await recoverThemeStudioWorkspaces()
  const directory = await createPrivateStorageTempDirectory(`theme-studio-${process.pid}-`)
  try {
    const marker = await ownership(directory)
    if (!marker) throw new Error('Invalid theme studio workspace')
    await writeFile(join(directory, markerName), marker, { flag: 'wx', mode: 0o600 })
    return directory
  } catch (error) {
    await rmdir(directory).catch(() => {})
    throw error
  }
}
