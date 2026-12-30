import type { SessionMatch, SessionSearchResult } from '@/api/search'
import { getSessionModifiedTime } from '@/components/layout/sidebarTaskGroups'
import type { SessionListItem } from '@/types/session'

const RECENT_LIMIT = 8
export const MATCH_PREVIEW_PER_SESSION = 3

export type SearchProject = { key: string; title: string; workDir?: string }

export type SearchRow = Omit<SessionSearchResult, 'matches'> & {
  key: string
  projectKey?: string
  attention?: boolean
  match?: SessionMatch
  matchIndex?: number
}

/** Freeze only the first observed activity time. Labels and membership stay live. */
export function recentRows(
  sessions: readonly SessionListItem[],
  attentionIds: ReadonlySet<string> | undefined,
  supplements: readonly SessionListItem[] | undefined,
  rejected: ReadonlyMap<string, SessionListItem>,
  firstSeen: ReadonlyMap<string, number>,
) {
  const candidates = new Map(sessions.map(session => [session.id, session]))
  for (const session of supplements ?? []) {
    if (attentionIds?.has(session.id) && !candidates.has(session.id) && rejected.get(session.id) !== session) {
      candidates.set(session.id, session)
    }
  }

  const added: [string, number][] = []
  for (const session of candidates.values()) {
    if (!session.archived && !firstSeen.has(session.id)) added.push([session.id, getSessionModifiedTime(session)])
  }
  // Insert newly discovered chats by time. Existing entries win equal-time ties.
  const order = added.length ? new Map([...firstSeen, ...added].sort((a, b) => b[1] - a[1])) : firstSeen

  const waiting: SearchRow[] = []
  const recent: SearchRow[] = []
  for (const id of order.keys()) {
    const session = candidates.get(id)
    if (!session || session.archived) continue
    const attention = attentionIds?.has(id) ?? false
    if (!attention && recent.length >= RECENT_LIMIT) continue
    const group = attention ? waiting : recent
    group.push({
      key: JSON.stringify(['session', id]), sessionId: id, attention,
      title: session.title, projectPath: session.projectPath, workDir: session.workDir,
      modifiedAt: session.modifiedAt, matchCount: 0,
    })
  }
  return { rows: [...waiting, ...recent], order }
}

export function searchRows(
  query: string,
  projects: readonly SearchProject[] | undefined,
  results: readonly SessionSearchResult[],
  sessions: readonly SessionListItem[],
): SearchRow[] {
  const terms = query.toLocaleLowerCase().replaceAll('\\', '/').split(/\s+/)
  const rows: SearchRow[] = []
  for (const project of projects ?? []) {
    const text = [project.title, project.key, project.workDir].join(' ').toLocaleLowerCase().replaceAll('\\', '/')
    if (!terms.every(term => text.includes(term))) continue
    rows.push({
      key: JSON.stringify(['project', project.key]), projectKey: project.key, sessionId: project.key,
      title: project.title, projectPath: project.key, workDir: project.workDir ?? null, modifiedAt: '', matchCount: 0,
    })
  }

  const current = new Map(sessions.map(session => [session.id, session]))
  for (const { matches, ...hit } of results) {
    const session = current.get(hit.sessionId)
    if (session?.archived) continue
    const title = session?.title ?? hit.title
    if (!matches.length) {
      rows.push({ ...hit, title, key: JSON.stringify(['session', hit.sessionId]) })
      continue
    }
    // A line can contain several text blocks, even without a UUID. Only
    // indistinguishable excerpts need a per-identity occurrence number.
    const segments = new Map<string, number>()
    for (const [matchIndex, match] of matches.slice(0, MATCH_PREVIEW_PER_SESSION).entries()) {
      const entry = JSON.stringify([
        'match', hit.sessionId, match.messageId, match.lineNumber, match.role, match.snippet, match.highlights,
      ])
      const segment = segments.get(entry) ?? 0
      segments.set(entry, segment + 1)
      rows.push({ ...hit, title, match, matchIndex, key: entry + ':' + segment })
    }
  }
  return rows
}
