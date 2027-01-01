import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const ALLOWED_SYSTEM_SETTINGS_URLS = new Set([
  'ms-settings:notifications',
  'x-apple.systempreferences:com.apple.preference.notifications',
])
const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  '.app',
  '.bat',
  '.cmd',
  '.com',
  '.exe',
  '.msi',
  '.ps1',
  '.scr',
  '.sh',
])

export function normalizeExternalUrl(target: string): string {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw new Error('External shell targets must be absolute URLs')
  }

  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(url.protocol)) {
    throw new Error(`Unsupported external URL scheme: ${url.protocol}`)
  }
  return url.toString()
}

/**
 * Expands a leading tilde to the home directory. `~\` is only a tilde path on
 * Windows — on POSIX the backslash is a valid filename character.
 */
export function expandTildePath(target: string, platform: NodeJS.Platform = process.platform): string {
  if (
    target === '~' ||
    target.startsWith('~/') ||
    (platform === 'win32' && target.startsWith('~\\'))
  ) {
    return homedir() + target.slice(1)
  }
  return target
}

export function normalizeOpenPath(target: string): string {
  const filePath = expandTildePath(
    target.startsWith('file://') ? fileURLToPath(target) : target,
  )
  if (!path.isAbsolute(filePath)) {
    throw new Error('System file paths must be absolute')
  }
  const realPath = realpathSync(filePath)
  const stat = statSync(realPath)
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new Error('System file paths must point to a file or directory')
  }
  if (isBlockedExecutablePath(realPath, stat.isDirectory())) {
    throw new Error('System file paths must not point to executable apps or scripts')
  }
  return realPath
}

function isBlockedExecutablePath(realPath: string, isDirectory: boolean) {
  const ext = path.extname(realPath).toLowerCase()
  if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) return true
  if (isDirectory) return false
  if (process.platform === 'win32') return false
  return (statSync(realPath).mode & 0o111) !== 0
}

export async function openExternalUrl(target: string): Promise<void> {
  const { shell } = await import('electron')
  await shell.openExternal(normalizeExternalUrl(target))
}

function launchBrowser(command: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    // Some launchers stay alive for the lifetime of the browser. Never kill
    // the user's browser or launch a second copy just because it is still open.
    const timer = setTimeout(() => resolve(true), 1500)
    const done = (started: boolean) => {
      clearTimeout(timer)
      resolve(started)
    }
    child.once('error', () => done(false))
    child.once('exit', code => done(code === 0))
    child.unref()
  })
}

export async function openBrowserUrl(target: string, signal?: AbortSignal): Promise<void> {
  const url = normalizeExternalUrl(target)
  signal?.throwIfAborted()
  if (process.platform !== 'linux' || url.startsWith('mailto:')) return openExternalUrl(url)

  // Electron on Linux resolves shell.openExternal even if xdg-open is
  // missing or exits with an error. Keep the full URL in one argument.
  if (await launchBrowser('xdg-open', [url])) return
  signal?.throwIfAborted()
  if (await launchBrowser('gio', ['open', url])) return
  signal?.throwIfAborted()
  const browser = process.env.BROWSER?.trim()
  if (browser && (path.isAbsolute(browser) || /^[\w.-]+$/.test(browser)) && await launchBrowser(browser, [url])) return
  throw new Error('Cannot open the system browser')
}

export function normalizeSystemSettingsUrl(target: string): string {
  if (!ALLOWED_SYSTEM_SETTINGS_URLS.has(target)) {
    throw new Error(`Unsupported system settings URL: ${target}`)
  }
  return target
}

export async function openSystemSettingsUrl(target: string): Promise<boolean> {
  const { shell } = await import('electron')
  await shell.openExternal(normalizeSystemSettingsUrl(target))
  return true
}

export async function openSystemPath(target: string): Promise<void> {
  const { shell } = await import('electron')
  const error = await shell.openPath(normalizeOpenPath(target))
  if (error) throw new Error(error)
}

/** Resolves a user-supplied path to an existing file or directory without the executable rule. */
function resolveRevealablePath(target: string): string {
  const filePath = expandTildePath(
    target.startsWith('file://') ? fileURLToPath(target) : target,
  )
  if (!path.isAbsolute(filePath)) {
    throw new Error('System file paths must be absolute')
  }
  const realPath = realpathSync(filePath)
  const stat = statSync(realPath)
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new Error('System file paths must point to a file or directory')
  }
  return realPath
}

/**
 * Reveal a file in its containing folder without opening it.
 *
 * `openPath` blocks executables because it would run them; revealing only
 * selects the entry in the file manager, so the executable rule does not apply
 * here. It is what the runtime page needs: its entries are all executables, and
 * naming one must never launch it.
 */
export async function showItemInFolder(
  target: string,
  shellApi?: { showItemInFolder(fullPath: string): void },
): Promise<void> {
  const realPath = resolveRevealablePath(target)
  const api = shellApi ?? (await import('electron')).shell
  api.showItemInFolder(realPath)
}
