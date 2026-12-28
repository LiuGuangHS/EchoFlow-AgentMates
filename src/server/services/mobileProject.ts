import { lstat, mkdir } from 'node:fs/promises'
import * as path from 'node:path'
import { ApiError } from '../middleware/errorHandler.js'
import { canonicalizeExistingFilesystemPath } from './filesystemPathSecurity.js'

/** Only opening a new chat may create a project. Scheduled runs require it to still exist. */
export async function resolveMobileProject(workDir?: string, options?: { create: boolean }): Promise<string> {
  const root = process.env.CLAUDE_APP_ROOT
  if (!root || !path.isAbsolute(root)) throw ApiError.badRequest('Missing mobile project root')
  const projects = path.join(root, 'project')
  const dir = workDir ?? projects
  const name = path.basename(dir)
  if ((dir !== projects && (
    path.join(projects, name) !== dir || name.startsWith('.') || name.includes('\\') || name.length > 64
  )) || await canonicalizeExistingFilesystemPath(projects) !== projects)
    throw ApiError.badRequest('Invalid mobile project')
  if (options?.create) await mkdir(dir, { recursive: true, mode: 0o700 })
  if (await canonicalizeExistingFilesystemPath(dir) !== dir || !(await lstat(dir)).isDirectory())
    throw ApiError.badRequest('Invalid mobile project directory')
  return dir
}
