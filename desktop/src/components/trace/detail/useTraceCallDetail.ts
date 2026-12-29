import { useEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { subscribeConnection } from '@/api/connectionLifetime'
import { fetchTraceCallDetail } from '@/lib/trace/callCache'
import { getCallStatus } from '@/lib/traceViewModel'
import { trajectoryConnectionId } from '@/lib/trajectory/sharedRead'
import type { TraceCallRecord } from '@/types/trace'

/** The overview and the selected call share the same read and cache identity. */
export function useTraceCallDetail(
  sessionId: string | undefined,
  call: TraceCallRecord | null | undefined,
  revisionKey?: string,
  at?: string,
) {
  const connection = useSyncExternalStore(subscribeConnection, trajectoryConnectionId)
  const [attempt, retry] = useReducer((n: number) => n + 1, 0)
  const [result, setResult] = useState<{ identity: string; revision: string; attempt: number; detail: TraceCallRecord | null }>()
  const callId = call?.id
  const status = call ? getCallStatus(call) : 'pending'
  const identity = JSON.stringify([connection, sessionId, callId, call?.source, call?.startedAt, status, at])
  const revision = JSON.stringify([identity, revisionKey])

  useEffect(() => {
    if (!sessionId || !callId || status === 'pending') {
      setResult(undefined)
      return
    }
    let active = true
    void fetchTraceCallDetail(sessionId, callId, revision, at).then(detail => {
      if (active) setResult({ identity, revision, attempt, detail })
    })
    return () => { active = false }
  }, [sessionId, callId, revision, at, status, identity, attempt])

  // Preserve the reading position during a refresh of this same exchange only.
  const current = result?.identity === identity ? result : undefined
  const loading = status !== 'pending' && (current?.revision !== revision || current.attempt !== attempt)
  return { detail: current?.detail, loading, failed: !loading && current?.detail === null, retry }
}
