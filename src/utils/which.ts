import { execa } from 'execa'
import { execSync_DEPRECATED } from './execSyncWrapper.js'

const lookup = process.platform === 'win32' ? 'where.exe' : 'which'

function firstPath(output: string): string | null {
  return output.trim().split(/\r?\n/, 1)[0] || null
}

async function whichNodeAsync(command: string): Promise<string | null> {
  if (!command || command.includes('\0')) return null
  const result = await execa(lookup, [command], {
    stderr: 'ignore',
    reject: false,
  })
  return result.exitCode === 0 ? firstPath(result.stdout) : null
}

function whichNodeSync(command: string): string | null {
  if (!command || command.includes('\0')) return null
  try {
    const result = execSync_DEPRECATED(lookup, [command], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return firstPath(result)
  } catch {
    return null
  }
}

const bunWhich =
  typeof Bun !== 'undefined' && typeof Bun.which === 'function'
    ? Bun.which
    : null

/**
 * Finds the full path to a command executable.
 * Uses Bun.which when running in Bun (fast, no process spawn),
 * otherwise spawns the platform-appropriate command.
 *
 * @param command - The command name to look up
 * @returns The full path to the command, or null if not found
 */
export const which: (command: string) => Promise<string | null> = bunWhich
  ? async command => bunWhich(command)
  : whichNodeAsync

/**
 * Synchronous version of `which`.
 *
 * @param command - The command name to look up
 * @returns The full path to the command, or null if not found
 */
export const whichSync: (command: string) => string | null =
  bunWhich ?? whichNodeSync
