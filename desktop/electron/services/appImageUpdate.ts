import childProcess from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, linkSync, lstatSync, openSync, renameSync, rmdirSync, unlinkSync, type Stats } from 'node:fs'
import { copyFile, mkdtemp, open } from 'node:fs/promises'
import { Socket } from 'node:net'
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

// Chromium's relauncher cannot remount an AppImage on systems using fusermount.
// Use the same shell as AppRun, with fixed code and separate argv. Drop inherited
// Chromium and mount handles in this child only. EOF signals desktop shutdown.
// Wait for both FUSE mounts, then execute the pinned file with its real argv[0].
const waitForDesktop = `
for file in /proc/self/fd/*; do
  fd=\${file##*/}
  if (( fd > 3 )); then exec {fd}>&-; fi
done
IFS= read -r -t 180 && exit 1
[[ $? == 1 ]] || exit 1
for mount in "$APPDIR" "$3"; do
  [[ "$mount" == /*/.mount_* ]] || continue
  for attempt in {1..100}; do
    [[ -e "$mount/AppRun" ]] || break
    /bin/sleep 0.05
  done
done
[[ ! -L "$1" && "$1" -ef /proc/self/fd/3 ]] || exit 1
[[ "$(LC_ALL=C TZ=UTC0 /usr/bin/stat -Lc '%s:%y' /proc/self/fd/3)" == "$2" ]] || exit 1
exec -a "$1" /proc/self/fd/3 "\${@:4}" </dev/null
`

export function relaunchAppImage(execPath: string, args: string[], previousMount = '') {
  if (!isAbsolute(execPath)) throw new Error('Expected an absolute AppImage path')
  accessSync(execPath, constants.X_OK)
  const image = openSync(execPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const installed = fstatSync(image, { bigint: true })
    const current = lstatSync(execPath, { bigint: true })
    if (!installed.isFile() || current.dev !== installed.dev || current.ino !== installed.ino) {
      throw new Error('Installed AppImage changed before relaunch')
    }
    // %y retains nanoseconds on both GNU and uutils stat. %.9Y can round up.
    const seconds = installed.mtime.toISOString().slice(0, 19).replace('T', ' ')
    const nanos = (installed.mtimeNs % 1_000_000_000n).toString().padStart(9, '0')
    const stamp = `${installed.size}:${seconds}.${nanos} +0000`
    const env = { ...process.env }
    delete env.BASH_ENV
    delete env.ENV
    delete env.SHELLOPTS
    delete env.BASHOPTS
    delete env.GLOBIGNORE
    const command = ['--noprofile', '--norc', '-c', waitForDesktop, 'AppRun', execPath, stamp, previousMount, ...args]
    const child = childProcess.spawn('/bin/bash', command, {
      env, detached: true, stdio: ['pipe', 'ignore', 'ignore', image],
    })
    if (!child.pid) {
      child.once('error', () => {}) // spawn reports the same failure asynchronously
      throw new Error('Could not start the AppImage relauncher')
    }
    if (child.stdin instanceof Socket) child.stdin.unref()
    child.unref()
  } finally {
    closeSync(image)
  }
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
