import { useEffect, useMemo, useState } from 'react'
import type { ApiClient } from '../../core/client'

type SessionSearchResponse = {
  results: { sessionId: string; matches: { snippet: string }[] }[]
  truncated: boolean
}

export function useSessionSearch(client: ApiClient | null, query: string) {
  // 即使清空后又输入相同的词，也只展示这一次请求的结果。
  const request = useMemo(() => client && query ? { client, query } : null, [client, query])
  const [result, setResult] = useState<{
    request: typeof request
    snippets?: Map<string, string>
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
        const snippets = new Map<string, string>()
        for (const { sessionId, matches } of results) {
          const snippet = matches[0]?.snippet.trim()
          if (snippet && !snippets.has(sessionId)) snippets.set(sessionId, snippet)
        }
        setResult({ request, snippets, truncated })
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
    snippets: current?.snippets,
    truncated: current?.truncated,
    pending: !!request && !current,
  }
}
