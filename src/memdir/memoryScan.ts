/**
 * Memory-directory scanning primitives. Split out of findRelevantMemories.ts
 * so extractMemories can import the scan without pulling in sideQuery and
 * the API-client chain (which closed a cycle through memdir.ts — #25372).
 */

import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { readFileInRange } from '../utils/readFileInRange.js'
import { type MemoryType, parseMemoryType } from './memoryTypes.js'

export type MemoryHeader = {
  filename: string
  filePath: string
  mtimeMs: number
  description: string | null
  type: MemoryType | undefined
}

const MAX_MEMORY_FILES = 200
const FRONTMATTER_MAX_LINES = 30
const MAX_MEMORY_LINKS = 500

// Recursive readdir can descend into sibling projects through directory links.
// Settings and recall walk from a physical root and keep the logical names of
// safe internal aliases. A directory can never lead back to its ancestors.
export async function collectMemoryMarkdown(
  root: string,
  options: { limit?: number; includeHidden?: boolean; signal?: AbortSignal },
) {
  const files: Array<{ relativePath: string; fullPath: string }> = []
  const ancestors = new Set<string>()
  let followedLinks = 0
  async function visit(dir: string, prefix: string): Promise<void> {
    if (ancestors.has(dir) || options.signal?.aborted) return
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    ancestors.add(dir)
    for (const entry of entries) {
      if (files.length >= (options.limit ?? Infinity) || options.signal?.aborted) break
      if (!options.includeHidden && (entry.name.startsWith('.') || entry.name === 'node_modules')) continue
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
      let fullPath = join(dir, entry.name)
      let target: Dirent | Stats = entry
      if (entry.isSymbolicLink()) {
        if (++followedLinks > MAX_MEMORY_LINKS) continue
        try {
          fullPath = await realpath(fullPath)
          if (!fullPath.startsWith(root + sep)) continue
          target = await lstat(fullPath)
        } catch {
          continue
        }
      }
      if (target.isDirectory()) {
        await visit(fullPath, relativePath)
      } else if (target.isFile() && entry.name.endsWith('.md') && fullPath.endsWith('.md')) {
        files.push({ relativePath, fullPath })
      }
    }
    ancestors.delete(dir)
  }
  await visit(root, '')
  return files
}

/**
 * Scan a memory directory for .md files, read their frontmatter, and return
 * a header list sorted newest-first (capped at MAX_MEMORY_FILES). Shared by
 * findRelevantMemories (query-time recall) and extractMemories (pre-injects
 * the listing so the extraction agent doesn't spend a turn on `ls`).
 *
 * Single-pass: readFileInRange stats internally and returns mtimeMs, so we
 * read-then-sort rather than stat-sort-read. For the common case (N ≤ 200)
 * this halves syscalls vs a separate stat round; for large N we read a few
 * extra small files but still avoid the double-stat on the surviving 200.
 */
export async function scanMemoryFiles(
  memoryDir: string,
  signal: AbortSignal,
): Promise<MemoryHeader[]> {
  try {
    const files = await collectMemoryMarkdown(await realpath(memoryDir), { includeHidden: true, signal })
    const mdFiles = files.filter(file => basename(file.relativePath) !== 'MEMORY.md')

    const headerResults = await Promise.allSettled(
      mdFiles.map(async ({ relativePath, fullPath }): Promise<MemoryHeader> => {
        const filePath = join(memoryDir, relativePath)
        const { content, mtimeMs } = await readFileInRange(
          fullPath,
          0,
          FRONTMATTER_MAX_LINES,
          undefined,
          signal,
        )
        const { frontmatter } = parseFrontmatter(content, filePath)
        return {
          filename: relativePath.split('/').join(sep),
          filePath,
          mtimeMs,
          description: frontmatter.description || null,
          type: parseMemoryType(frontmatter.type),
        }
      }),
    )

    return headerResults
      .filter(
        (r): r is PromiseFulfilledResult<MemoryHeader> =>
          r.status === 'fulfilled',
      )
      .map(r => r.value)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_MEMORY_FILES)
  } catch {
    return []
  }
}

/**
 * Format memory headers as a text manifest: one line per file with
 * [type] filename (timestamp): description. Used by both the recall
 * selector prompt and the extraction-agent prompt.
 */
export function formatMemoryManifest(memories: MemoryHeader[]): string {
  return memories
    .map(m => {
      const tag = m.type ? `[${m.type}] ` : ''
      const ts = new Date(m.mtimeMs).toISOString()
      return m.description
        ? `- ${tag}${m.filename} (${ts}): ${m.description}`
        : `- ${tag}${m.filename} (${ts})`
    })
    .join('\n')
}
