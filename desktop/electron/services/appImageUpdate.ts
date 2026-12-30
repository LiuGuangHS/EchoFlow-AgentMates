import { constants, linkSync, lstatSync, renameSync, rmdirSync, unlinkSync, type Stats } from 'node:fs'
import { copyFile, mkdtemp, open } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

function isSameFile(path: string, original: Stats) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  // Linking or renaming changes ctime even for a successful rollback.
  return current?.isFile() && current.dev === original.dev && current.ino === original.ino &&
    current.size === original.size && current.mtimeMs === original.mtimeMs
}

function removeIfUnchanged(path: string, expected: Stats) {
  try {
    if (isSameFile(path, expected)) unlinkSync(path)
  } catch {
    // A cleanup failure after scheduling the relaunch must not trigger a retry.
  }
}

export function runningAppImage() {
  const current = process.env.APPIMAGE
  if (!current || !isAbsolute(current)) return
  const original = lstatSync(current)
  if (!original.isFile()) throw new Error('Expected a regular running AppImage')
  return { current, original }
}

// The upstream AppImage installer unlinks the original before moving the cache
// across filesystems. Stage on the destination volume and keep the cache for retry.
export async function stageAppImage(pending: string, running: ReturnType<typeof runningAppImage>, cacheDir?: string) {
  if (!running || running.current === pending) throw new Error('Invalid running AppImage path')
  const { current, original } = running
  if (!isSameFile(current, original)) throw new Error('Running AppImage changed since the update check')
  const parent = dirname(current)
  // Preserve custom names, matching electron-updater's versioned filename rule.
  const destination = /\d+\.\d+\.\d+/.test(basename(current)) ? join(parent, basename(pending)) : current
  const directory = await mkdtemp(join(parent, '.agentmates-update-'))
  const file = join(directory, 'new.AppImage')
  const backup = join(directory, 'previous.AppImage')
  const dispose = (owned?: Stats) => {
    if (owned) removeIfUnchanged(file, owned)
    try { rmdirSync(directory) } catch { /* Never discard an unrestored backup. */ }
  }

  let copied: Stats | undefined
  try {
    await copyFile(pending, file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    copied = lstatSync(file)
    const handle = await open(file, 'r+')
    try {
      await handle.chmod(0o755)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const staged = lstatSync(file)
    const install = (relaunch: (path: string) => void) => {
      if (!isSameFile(current, original) || !isSameFile(file, staged) || lstatSync(file).ctimeMs !== staged.ctimeMs) {
        throw new Error('AppImage changed during installation')
      }
      if (destination === current) {
        linkSync(current, backup)
        try {
          renameSync(file, current)
        } catch (error) {
          removeIfUnchanged(backup, original)
          throw error
        }
      } else {
        // Publish exclusively. A prior installation at the new name belongs to the user.
        linkSync(file, destination)
      }
      try {
        relaunch(destination)
      } catch (error) {
        if (destination !== current) removeIfUnchanged(destination, staged)
        else if (isSameFile(current, staged)) renameSync(backup, current)
        throw error
      }
      // relaunch() only schedules a start after exit. Keep the original outside
      // pending, which electron-updater clears on a subsequent download.
      const previous = destination === current ? backup : current
      try {
        if (!cacheDir || !isSameFile(previous, original)) return
        const recovery = join(cacheDir, 'previous.AppImage')
        linkSync(previous, recovery)
        if (isSameFile(recovery, original)) removeIfUnchanged(previous, original)
      } catch {
        // Cross-device, unwritable or occupied cache: retain the local original.
        // Never retry an already scheduled relaunch.
      }
    }
    return { file, install, dispose: () => dispose(staged) }
  } catch (error) {
    dispose(copied)
    throw error
  }
}
