import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { collectMemoryMarkdown } from '../../memdir/memoryScan.js'
import { getMemoryBaseDir } from '../../memdir/projectMemory.js'
import { getErrnoCode, isENOENT } from '../../utils/errors.js'
import { ApiError } from '../middleware/errorHandler.js'

export const MAX_MEMORY_FILE_BYTES = 512 * 1024
const MAX_MEMORY_FILES = 500
const MAX_MEMORY_PROJECT_ID_BYTES = 1024

export function isMissingMemoryPath(error: unknown): boolean {
  return isENOENT(error) || getErrnoCode(error) === 'ENOTDIR'
}

export function isValidProjectId(projectId: string): boolean {
  return (
    projectId.length > 0 &&
    Buffer.byteLength(projectId, 'utf-8') <= MAX_MEMORY_PROJECT_ID_BYTES &&
    !/[\0-\x1f\x7f]/.test(projectId) &&
    !projectId.includes('/') &&
    !projectId.includes('\\') &&
    projectId !== '.' &&
    projectId !== '..'
  )
}

// Resolve one component at a time. Only a genuinely absent entry can be
// created. In particular, never mkdir through an unchecked or dangling link.
async function resolveChild(
  parent: string,
  name: string,
  boundary: string,
  allowMissing: boolean,
): Promise<string> {
  const candidate = path.join(parent, name)
  let resolved: string
  try {
    resolved = await fs.realpath(candidate)
  } catch (error) {
    if (getErrnoCode(error) === 'ELOOP') throw ApiError.badRequest('Invalid memory link')
    if (!allowMissing || !isENOENT(error)) throw error
    try {
      await fs.lstat(candidate)
    } catch (statError) {
      if (isENOENT(statError)) return candidate
      throw statError
    }
    throw ApiError.badRequest('Unresolved memory link')
  }
  const relative = path.relative(boundary, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw ApiError.badRequest('Path escapes memory directory')
  }
  return resolved
}

export async function resolveMemoryProjectsDir(allowMissing = false): Promise<string> {
  const config = getMemoryBaseDir()
  if (allowMissing) await fs.mkdir(config, { recursive: true, mode: 0o700 })
  const root = await fs.realpath(config)
  return resolveChild(root, 'projects', root, allowMissing)
}

export async function resolveMemoryDirectory(
  projectId: string,
  allowMissing = false,
  projectsDir?: string,
): Promise<string> {
  if (!isValidProjectId(projectId)) throw ApiError.badRequest('Invalid projectId')
  const projects = projectsDir ?? await resolveMemoryProjectsDir(allowMissing)
  const project = await resolveChild(projects, projectId, projects, allowMissing)
  if (path.relative(path.join(projects, projectId), project)) {
    throw ApiError.badRequest('Linked memory project directory')
  }
  return resolveChild(project, 'memory', project, allowMissing)
}

export async function resolveMemoryFilePath(
  projectId: string,
  relativePath: string,
  allowMissing = false,
): Promise<string> {
  const memoryDir = await resolveMemoryDirectory(projectId, allowMissing)
  let target = memoryDir
  for (const part of relativePath.split('/')) {
    target = await resolveChild(target, part, memoryDir, allowMissing)
  }
  if (!target.endsWith('.md')) throw ApiError.badRequest('Memory target must be a Markdown file')
  return target
}

export function collectMemoryFiles(memoryDir: string) {
  return collectMemoryMarkdown(memoryDir, { limit: MAX_MEMORY_FILES })
}

export function memoryRevision(stat: Stats, content: Buffer | string): string {
  return createHash('sha256')
    .update(`${stat.dev}:${stat.ino}:`)
    .update(content)
    .digest('hex')
}

export async function readMemoryFile(fullPath: string, relativePath: string) {
  const handle = await fs.open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw ApiError.notFound(`Memory file not found: ${relativePath}`)
    if (before.size > MAX_MEMORY_FILE_BYTES) {
      throw ApiError.badRequest(`Memory file is too large to edit: ${relativePath}`)
    }
    const bytes = await handle.readFile()
    const after = await handle.stat()
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      bytes.length !== after.size
    ) {
      throw ApiError.conflict(`Memory file changed while it was being read: ${relativePath}`)
    }
    return {
      path: relativePath,
      content: bytes.toString('utf8'),
      updatedAt: after.mtime.toISOString(),
      bytes: after.size,
      revision: memoryRevision(after, bytes),
    }
  } finally {
    await handle.close()
  }
}
