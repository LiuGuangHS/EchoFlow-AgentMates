import { useEffect, useMemo, useState } from 'react'
import { isPhoneSearchMatch, type PhoneSearchMatch } from '../../../../src/shared/phoneWorkspace'
import type { ApiClient } from '../../core/client'

type SearchHit = { snippet: string; match?: PhoneSearchMatch }
type SessionSearchResponse = {
  results: {
    sessionId: string
    archived?: boolean
    matches: { snippet: string; messageId?: string | null; role?: PhoneSearchMatch['role'] }[]
  }[]
  truncated: boolean
}

export function useSessionSearch(client: ApiClient | null, query: string) {
  // 即使清空后又输入相同的词，也只展示这一次请求的结果。
  const request = useMemo(() => client && query ? { client, query } : null, [client, query])
  const [result, setResult] = useState<{
    request: typeof request
    hits?: Map<string, SearchHit>
    truncated?: boolean
  }>()

  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const { results, truncated } = await request.client.post<SessionSearchResponse>(
          '/api/search/sessions', { query: request.query, matchesPerSession: 1 }, { signal }
        )
        if (signal.aborted) return
        const hits = new Map<string, SearchHit>()
        for (const { sessionId, archived, matches } of results) {
          const first = matches[0]
          const snippet = first?.snippet.trim()
          if (archived || !snippet || hits.has(sessionId)) continue
          const match = isPhoneSearchMatch(first) ? { messageId: first.messageId, role: first.role } : undefined
          hits.set(sessionId, { snippet, match })
        }
        setResult({ request, hits, truncated })
      } catch {
        if (!signal.aborted) setResult({ request })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [request])

  const current = result?.request === request ? result : undefined
  return {
    hits: current?.hits,
    truncated: current?.truncated,
    pending: !!request && !current,
  }
}
