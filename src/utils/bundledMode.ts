/**
 * Detects if the current runtime is Bun.
 * Returns true when:
 * - Running a JS file via the `bun` command
 * - Running a Bun-compiled standalone executable
 */
export function isRunningWithBun(): boolean {
  // https://bun.com/guides/util/detect-bun
  return process.versions.bun !== undefined
}

/**
 * Detects if running as a Bun-compiled standalone executable.
 * This checks for embedded files which are present in compiled binaries.
 */
export function isInBundledMode(): boolean {
  return (
    typeof Bun !== 'undefined' &&
    Array.isArray(Bun.embeddedFiles) &&
    Bun.embeddedFiles.length > 0
  )
}

/**
 * True inside a `bun build --compile` executable, whose modules live in a virtual
 * file system (`/$bunfs/...` on POSIX, `B:/~BUN/...` on Windows).
 */
export function isBundledWorkerHost(moduleUrl: string = import.meta.url, bundledMode: boolean = isInBundledMode()): boolean {
  if (bundledMode) return true
  try {
    const url = new URL(moduleUrl)
    // Windows Bun encodes ~BUN as %7EBUN, even when embeddedFiles is empty.
    const modulePath = decodeURIComponent(url.pathname)
    return url.protocol === 'file:' && (modulePath.startsWith('/$bunfs/') || /^\/[A-Za-z]:\/~BUN\//.test(modulePath))
  } catch {
    return false
  }
}
