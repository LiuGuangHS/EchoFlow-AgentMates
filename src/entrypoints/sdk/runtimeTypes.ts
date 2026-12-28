import type { ListSessionsOptions } from '../../utils/listSessionsImpl.js'
import type { SDKSessionInfo } from './coreTypes.js'

export type { ListSessionsOptions }
export type GetSessionInfoOptions = Pick<ListSessionsOptions, 'dir'>

/**
 * List sessions with metadata.
 *
 * When `dir` is provided, returns sessions for that project directory
 * and its git worktrees. When omitted, returns sessions across all
 * projects.
 *
 * Use `limit` and `offset` for pagination.
 *
 * @example
 * ```typescript
 * // List sessions for a specific project
 * const sessions = await listSessions({ dir: '/path/to/project' })
 *
 * // Paginate
 * const page1 = await listSessions({ limit: 50 })
 * const page2 = await listSessions({ limit: 50, offset: 50 })
 * ```
 */
export async function listSessions(
  options?: ListSessionsOptions,
): Promise<SDKSessionInfo[]> {
  const { listSessionsImpl } = await import('../../utils/listSessionsImpl.js')
  return listSessionsImpl(options)
}

/**
 * Reads metadata for a single session by ID. Unlike `listSessions`, this only
 * reads the single session file rather than every session in the project.
 * Returns undefined if the session file is not found, is a sidechain session,
 * or has no extractable summary.
 *
 * @param sessionId - UUID of the session
 * @param options - `{ dir?: string }` project path; omit to search all project directories
 */
export async function getSessionInfo(
  sessionId: string,
  options?: GetSessionInfoOptions,
): Promise<SDKSessionInfo | undefined> {
  const { readSessionLite, resolveSessionFilePath, validateUuid } = await import(
    '../../utils/sessionStoragePortable.js'
  )
  if (!validateUuid(sessionId)) return undefined
  const resolved = await resolveSessionFilePath(sessionId, options?.dir)
  if (!resolved) return undefined
  const lite = await readSessionLite(resolved.filePath)
  if (!lite) return undefined
  const { parseSessionInfoFromLite } = await import('../../utils/listSessionsImpl.js')
  return parseSessionInfoFromLite(sessionId, lite, resolved.projectPath) ?? undefined
}
