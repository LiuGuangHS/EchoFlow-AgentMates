/**
 * Memory REST API
 *
 * GET  /api/memory/projects?cwd=...       — list project-scoped memory dirs
 * GET  /api/memory/files?projectId=...    — list markdown memory files
 * GET  /api/memory/file?projectId=...&path=...
 * PUT  /api/memory/file                   — update/create a markdown memory file
 */

import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { getErrnoCode } from '../../utils/errors.js'
import { parseFrontmatter } from '../../utils/frontmatterParser.js'
import { sanitizePath } from '../../utils/path.js'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'
import { getCwd } from '../../utils/cwd.js'
import { relocateManagedStoragePath } from '../../utils/managedStoragePath.js'
import { parseMemoryType } from '../../memdir/memoryTypes.js'
import { getMemoryLaunchOptions } from '../../memdir/paths.js'
import {
  checkMemoryLink,
  getMemoryBaseDir,
  matchesMemoryProject,
  memoryProjectLabel,
  parseMemorySession,
  refreshMemorySettings,
  resolveProjectMemory,
} from '../../memdir/projectMemory.js'
import { resolveMobileProject } from '../services/mobileProject.js'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import {
  collectMemoryFiles,
  isMissingMemoryPath,
  isValidProjectId,
  MAX_MEMORY_FILE_BYTES,
  memoryRevision,
  readMemoryFile,
  resolveMemoryDirectory,
  resolveMemoryFilePath,
  resolveMemoryProjectsDir,
} from '../services/memoryFiles.js'

type MemoryProject = {
  id: string
  label: string
  memoryDir: string
  exists: boolean
  fileCount: number
  isCurrent: boolean
  isExplicitlySelected?: true
}

type MemoryFile = {
  path: string
  name: string
  bytes: number
  updatedAt: string
  type?: string
  description?: string
  title: string
  isIndex: boolean
}

const MAX_MEMORY_PATH_BYTES = 4096
const MAX_MEMORY_PATH_SEGMENT_BYTES = 255
const PROJECT_LABEL_SESSION_SCAN_LIMIT = 10
const PROJECT_LABEL_HEAD_BYTES = 64 * 1024
const PROJECT_LABEL_FS_SEARCH_DEPTH = 24
const PROJECT_LABEL_FS_SEARCH_NODE_LIMIT = 2000
const memoryFileWriteQueues = new Map<string, Promise<unknown>>()

export async function handleMemoryApi(
  req: Request,
  url: URL,
  segments: string[],
): Promise<Response> {
  try {
    const sub = segments[2]

    switch (sub) {
      case 'projects':
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return Response.json({
          projects: await listMemoryProjects(url.searchParams.get('cwd') || undefined),
        })

      case 'files':
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return Response.json({
          files: await listMemoryFiles(requireProjectId(url)),
        })

      case 'file':
        return await handleMemoryFile(req, url)

      default:
        throw ApiError.notFound(`Unknown memory endpoint: ${sub}`)
    }
  } catch (error) {
    if (req.method === 'GET' && segments[2] === 'file' && isMissingMemoryPath(error)) {
      return errorResponse(ApiError.notFound('Memory file not found'))
    }
    return errorResponse(error)
  }
}

async function activeMemoryProject(
  cwd: string,
  current: ReturnType<typeof resolveProjectMemory>,
  projects: string,
) {
  try {
    const local = refreshMemorySettings(cwd)
    const { override } = getMemoryLaunchOptions(cwd)
    if (!override) return { id: current.id, explicit: false }
    const directory = relocateManagedStoragePath(override, 'auto-memory directory')
    const id = path.basename(path.dirname(directory))
    // Only match an entry under this host's projects root. A custom path can
    // have the same suffix without granting the file API access to it.
    if (directory !== path.join(projects, id, 'memory') || !matchesMemoryProject(current, id)) return
    if (id === current.checkoutId) return { id, explicit: false }

    // An old slug is only a hint unless this launch directory explicitly
    // selected the same managed path that the CLI will actually use.
    if (!local || !path.isAbsolute(local) || relocateManagedStoragePath(local, 'local memory directory') !== directory) return
    const memory = await resolveMemoryDirectory(id)
    checkMemoryLink(memory, path.join(memory, 'MEMORY.md'))
    return { id, explicit: true }
  } catch {
    // Invalid settings or a retired storage mapping cannot authorize a folder.
    return
  }
}

async function listMemoryProjects(cwd?: string): Promise<MemoryProject[]> {
  const currentCwd = isMobileSidecar() ? await resolveMobileProject(cwd) : cwd || getCwd()
  let entries: import('node:fs').Dirent[]
  let projectsDir: string
  try {
    projectsDir = await resolveMemoryProjectsDir()
    entries = await fs.readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const current = resolveProjectMemory(currentCwd, projectsDir, entries)
  if (current.id === current.legacyId) {
    const owner = await inferProjectPathFromSessionFiles(path.join(projectsDir, current.id))
    if (owner && owner !== current.root) current.id = current.checkoutId
  }
  const projects = path.join(getMemoryBaseDir(), 'projects')
  const active = entries.some(entry => entry.isDirectory() && matchesMemoryProject(current, entry.name))
    ? await activeMemoryProject(currentCwd, current, projects)
    : undefined
  const resolved = await Promise.all(
    entries.map(async (entry): Promise<MemoryProject | undefined> => {
      const id = entry.name
      if (!entry.isDirectory() || !isValidProjectId(id)) return
      let memoryDir: string
      try {
        memoryDir = await resolveMemoryDirectory(id, false, projectsDir)
        if (!(await directoryExists(memoryDir))) return
      } catch {
        // An inaccessible or invalid project must not hide its siblings.
        return
      }
      const [files, label] = await Promise.all([
        collectMemoryFiles(memoryDir),
        resolveProjectLabel(id, current, projectsDir),
      ])
      if (!files.length && memoryProjectLabel(id)) return
      const isCurrent = id === active?.id && files.length > 0
      return {
        id,
        label,
        memoryDir: path.join(projects, id, 'memory'),
        isCurrent,
        ...(isCurrent && active?.explicit ? { isExplicitlySelected: true as const } : {}),
        exists: true,
        fileCount: files.length,
      }
    }),
  )

  return resolved
    .filter((project): project is MemoryProject => project !== undefined)
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      if (a.fileCount !== b.fileCount) return b.fileCount - a.fileCount
      return a.label.localeCompare(b.label)
    })
}

async function listMemoryFiles(projectId: string): Promise<MemoryFile[]> {
  let memoryDir: string
  try {
    memoryDir = await resolveMemoryDirectory(projectId)
  } catch (error) {
    if (isMissingMemoryPath(error)) return []
    throw error
  }

  const files: MemoryFile[] = []
  for (const { relativePath, fullPath } of await collectMemoryFiles(memoryDir)) {
    const name = path.basename(relativePath)
    let stat: import('node:fs').Stats
    try {
      stat = await fs.lstat(fullPath)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    let type: string | undefined
    let description: string | undefined
    if (stat.size <= MAX_MEMORY_FILE_BYTES) {
      try {
        const { content } = await readMemoryFile(fullPath, relativePath)
        const { frontmatter } = parseFrontmatter(content, fullPath)
        type = parseMemoryType(frontmatter.type) ?? undefined
        description = typeof frontmatter.description === 'string' ? frontmatter.description : undefined
      } catch {
        // Metadata is best-effort. The file remains editable from the UI.
      }
    }
    files.push({
      path: relativePath,
      name,
      bytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
      type,
      description,
      title: relativePath === 'MEMORY.md' ? 'MEMORY.md' : name.replace(/\.md$/, ''),
      isIndex: relativePath === 'MEMORY.md',
    })
  }

  return files.sort((a, b) => {
    if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1
    return a.path.localeCompare(b.path)
  })
}

async function handleMemoryFile(req: Request, url: URL): Promise<Response> {
  if (req.method === 'GET') {
    const projectId = requireProjectId(url)
    const relativePath = requireMemoryPath(url.searchParams.get('path'))
    const fullPath = await resolveMemoryFilePath(projectId, relativePath)
    return Response.json({ file: await readMemoryFile(fullPath, relativePath) })
  }

  if (req.method === 'PUT') {
    const body = await parseJsonBody(req)
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const relativePath = requireMemoryPath(
      typeof body.path === 'string' ? body.path : undefined,
    )
    const content = typeof body.content === 'string' ? body.content : undefined
    if (content === undefined) {
      throw ApiError.badRequest('Missing or invalid "content" in request body')
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_MEMORY_FILE_BYTES) {
      throw ApiError.badRequest('Memory file content exceeds 512 KB')
    }
    const expectedUpdatedAt =
      typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined
    const expectedBytes =
      typeof body.expectedBytes === 'number' ? body.expectedBytes : undefined
    if (
      (body.expectedUpdatedAt !== undefined && expectedUpdatedAt === undefined) ||
      (body.expectedBytes !== undefined &&
        (!Number.isSafeInteger(expectedBytes) || (expectedBytes ?? -1) < 0)) ||
      (expectedUpdatedAt === undefined) !== (expectedBytes === undefined)
    ) {
      throw ApiError.badRequest(
        '"expectedUpdatedAt" and "expectedBytes" must be provided together as a valid file revision',
      )
    }

    const { expectedRevision, createOnly = false } = body
    if (
      (expectedRevision !== undefined && (
        typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision) ||
        expectedUpdatedAt === undefined
      )) ||
      typeof createOnly !== 'boolean' ||
      (createOnly && expectedUpdatedAt !== undefined)
    ) {
      throw ApiError.badRequest('Invalid memory save precondition')
    }

    const canCreate = expectedUpdatedAt === undefined
    const conflict = () => ApiError.conflict(`Memory file changed before it could be saved: ${relativePath}`)
    try {
      const fullPath = await resolveMemoryFilePath(projectId, relativePath, canCreate)
      const stat = await enqueueMemoryFileWrite(fullPath, async () => {
        if (canCreate) await fs.mkdir(path.dirname(fullPath), { recursive: true, mode: 0o700 })
        return writeFileAtomically(fullPath, content, createOnly, async () => {
          // Recheck after queueing and syncing the temporary file. A changed
          // link must not redirect an accepted write to a different target.
          if (await resolveMemoryFilePath(projectId, relativePath, canCreate) !== fullPath) {
            throw conflict()
          }
          if (canCreate) return
          const current = await fs.lstat(fullPath)
          if (!current.isFile() || current.mtime.toISOString() !== expectedUpdatedAt || current.size !== expectedBytes) {
            throw conflict()
          }
          if (expectedRevision !== undefined) {
            const latest = await readMemoryFile(fullPath, relativePath)
            if (latest.revision !== expectedRevision) throw conflict()
          }
        })
      })
      return Response.json({
        ok: true,
        file: {
          path: relativePath,
          updatedAt: stat.mtime.toISOString(),
          bytes: stat.size,
          revision: memoryRevision(stat, content),
        },
      })
    } catch (error) {
      if ((!canCreate && isMissingMemoryPath(error)) || (createOnly && getErrnoCode(error) === 'EEXIST')) {
        throw conflict()
      }
      if (getErrnoCode(error) === 'ENOTDIR' || getErrnoCode(error) === 'EISDIR') {
        throw ApiError.badRequest('Invalid memory file path')
      }
      throw error
    }
  }

  throw methodNotAllowed(req.method)
}

function requireProjectId(url: URL): string {
  const projectId = url.searchParams.get('projectId')
  if (!projectId) throw ApiError.badRequest('Missing projectId')
  return projectId
}

function requireMemoryPath(value: string | null | undefined): string {
  if (!value || typeof value !== 'string') {
    throw ApiError.badRequest('Missing memory file path')
  }
  const normalized = value.replace(/\\/g, '/')
  const parts = normalized.split('/')
  if (
    normalized.length === 0 ||
    Buffer.byteLength(normalized, 'utf-8') > MAX_MEMORY_PATH_BYTES ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(value) ||
    /[\0-\x1f\x7f]/.test(normalized) ||
    parts.some(part =>
      part === '' ||
      part === '.' ||
      part === '..' ||
      Buffer.byteLength(part, 'utf-8') > MAX_MEMORY_PATH_SEGMENT_BYTES
    ) ||
    !normalized.endsWith('.md')
  ) {
    throw ApiError.badRequest('Memory path must be a relative .md file path')
  }
  return normalized
}

async function resolveProjectLabel(
  projectId: string,
  current: ReturnType<typeof resolveProjectMemory>,
  projectsDir: string,
): Promise<string> {
  if (projectId === current.id) return current.root
  if (projectId === current.legacyId) return projectId
  const label = memoryProjectLabel(projectId)
  if (label) return label

  const sessionPath = await inferProjectPathFromSessionFiles(path.join(projectsDir, projectId))
  if (sessionPath) return sessionPath

  const filesystemPath = await inferProjectPathFromExistingDirectory(projectId)
  return filesystemPath ?? unsanitizeProjectLabel(projectId)
}

async function inferProjectPathFromSessionFiles(projectDir: string): Promise<string | undefined> {
  // Labels are only hints. When transcripts disagree, show the actual
  // directory ID instead of attributing a legacy memory to the last writer.
  const id = path.basename(projectDir)
  try {
    const entries = await fs.readdir(projectDir, { withFileTypes: true })
    const sessions = entries.filter(entry => entry.name.endsWith('.jsonl'))
    if (sessions.length > PROJECT_LABEL_SESSION_SCAN_LIMIT) return id
    let owner: string | undefined
    for (const entry of sessions) {
      if (!entry.isFile()) return id
      const text = await readLabelSession(path.join(projectDir, entry.name))
      if (text === undefined) return id
      const candidate = parseMemorySession(text)?.owner
      if (!candidate || sanitizePath(candidate) !== id || (owner && owner !== candidate)) return id
      owner = candidate
    }
    return owner
  } catch {
    return id
  }
}

async function readLabelSession(filePath: string): Promise<string | undefined> {
  const handle = await fs.open(filePath, 'r')
  try {
    // A prefix can hide a conflicting cwd later in the same transcript.
    const buffer = Buffer.alloc(PROJECT_LABEL_HEAD_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > PROJECT_LABEL_HEAD_BYTES || bytesRead !== (await handle.stat()).size) return
    return buffer.subarray(0, bytesRead).toString('utf-8')
  } finally {
    await handle.close()
  }
}

async function inferProjectPathFromExistingDirectory(projectId: string): Promise<string | undefined> {
  const roots = Array.from(new Set([
    homedir(),
    process.env.HOME,
    process.env.USERPROFILE,
    '/private/tmp',
    '/tmp',
  ].filter((root): root is string => Boolean(root && path.isAbsolute(root)))))

  const state = { visited: 0, matches: new Set<string>() }
  for (const root of roots) {
    const resolvedRoot = path.resolve(root)
    if (!sanitizedPrefixCanMatch(projectId, sanitizePath(resolvedRoot))) continue
    await findDirectoriesBySanitizedPath(projectId, resolvedRoot, 0, state)
    if (state.matches.size > 1 || state.visited >= PROJECT_LABEL_FS_SEARCH_NODE_LIMIT) return projectId
  }

  return [...state.matches][0]?.normalize('NFC')
}

async function findDirectoriesBySanitizedPath(
  projectId: string,
  candidate: string,
  depth: number,
  state: { visited: number; matches: Set<string> },
): Promise<void> {
  state.visited += 1

  const candidateId = sanitizePath(candidate)
  if (candidateId === projectId) {
    state.matches.add(candidate)
    return
  }
  if (depth >= PROJECT_LABEL_FS_SEARCH_DEPTH || !sanitizedPrefixCanMatch(projectId, candidateId)) {
    return
  }

  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(candidate, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (state.matches.size > 1 || state.visited >= PROJECT_LABEL_FS_SEARCH_NODE_LIMIT) return
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const child = path.join(candidate, entry.name)
    if (!sanitizedPrefixCanMatch(projectId, sanitizePath(child))) continue
    if (entry.isSymbolicLink() && !(await directoryExists(child))) continue
    await findDirectoriesBySanitizedPath(projectId, child, depth + 1, state)
  }

  return undefined
}

function sanitizedPrefixCanMatch(projectId: string, prefix: string): boolean {
  if (projectId === prefix) return true
  return prefix.endsWith('-')
    ? projectId.startsWith(prefix)
    : projectId.startsWith(`${prefix}-`)
}

function unsanitizeProjectLabel(projectId: string): string {
  return projectId.replace(/^-/, '/').replace(/-/g, '/')
}

async function directoryExists(dir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dir)
    return stat.isDirectory()
  } catch {
    return false
  }
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw ApiError.badRequest('JSON body must be an object')
    }
    const allowedFields = new Set([
      'projectId',
      'path',
      'content',
      'expectedUpdatedAt',
      'expectedBytes',
      'expectedRevision',
      'createOnly',
    ])
    if (Object.keys(body).some(key => !allowedFields.has(key))) {
      throw ApiError.badRequest('JSON body contains unsupported fields')
    }
    return body as Record<string, unknown>
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw ApiError.badRequest('Invalid JSON body')
  }
}

async function enqueueMemoryFileWrite<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = memoryFileWriteQueues.get(filePath) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(operation)
  memoryFileWriteQueues.set(filePath, current)
  try {
    return await current
  } finally {
    if (memoryFileWriteQueues.get(filePath) === current) {
      memoryFileWriteQueues.delete(filePath)
    }
  }
}

async function writeFileAtomically(
  filePath: string,
  content: string,
  createOnly: boolean,
  beforeCommit: () => Promise<void>,
): Promise<import('node:fs').Stats> {
  const tempPath = path.join(
    path.dirname(filePath),
    `.memory.${process.pid}.${randomUUID()}.tmp`,
  )
  const handle = await fs.open(tempPath, 'wx', 0o600)
  try {
    let stat: import('node:fs').Stats
    try {
      await handle.writeFile(content, { encoding: 'utf-8' })
      await handle.sync()
      stat = await handle.stat()
    } finally {
      await handle.close()
    }
    await beforeCommit()
    if (createOnly) await fs.link(tempPath, filePath)
    else await fs.rename(tempPath, filePath)
    return stat
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

function methodNotAllowed(method: string): ApiError {
  return new ApiError(405, `Method ${method} not allowed`, 'METHOD_NOT_ALLOWED')
}
