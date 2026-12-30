import { useEffect, useState } from 'react'
import { trajectoryApi } from '../../api/trajectory'
import { createTrajectoryReader, trajectoryConnectionId } from '../../lib/trajectory/sharedRead'
import type { TrajectoryRow, TrajectoryRowDetail, TrajectorySnapshotBlob } from '../../types/trajectory'
import { detailRowId, TOOL_DETAIL_MISMATCH, toolIssuer } from './toolRows'

type Loadable<T> = { status: 'idle' | 'loading' | 'ready' | 'error'; value: T | null; error: string | null }

const IDLE = { status: 'idle', value: null, error: null } as const

function lru<T>(limit: number) {
  const map = new Map<string, T>()
  const reader = createTrajectoryReader<T>()
  return {
    read: reader.read,
    get(key: string) {
      const value = map.get(key)
      if (value !== undefined) {
        map.delete(key)
        map.set(key, value)
      }
      return value
    },
    set(key: string, value: T) {
      map.delete(key)
      map.set(key, value)
      while (map.size > limit) map.delete(map.keys().next().value!)
    },
    clear() {
      reader.clear()
      map.clear()
    },
  }
}

type RowDetail = TrajectoryRowDetail & { issuerUuid?: string }
const rowCache = lru<RowDetail>(48)
const snapshotCache = lru<TrajectorySnapshotBlob>(24)

export function clearTrajectoryDetailCache() {
  rowCache.clear()
  snapshotCache.clear()
}

function useCachedFetch<T>(key: string | null, cache: ReturnType<typeof lru<T>>, load: (signal: AbortSignal) => Promise<T>): Loadable<T> {
  const [state, setState] = useState<Loadable<T> & { key: string | null }>(() => {
    const cached = key ? cache.get(key) : undefined
    return cached ? { key, status: 'ready', value: cached, error: null } : { key, ...IDLE, status: key ? 'loading' : 'idle' }
  })
  useEffect(() => {
    if (!key) {
      setState({ key, ...IDLE })
      return
    }
    const cached = cache.get(key)
    if (cached) {
      setState({ key, status: 'ready', value: cached, error: null })
      return
    }
    const controller = new AbortController()
    setState({ key, status: 'loading', value: null, error: null })
    cache.read(key, controller.signal, load).then(
      (value) => {
        if (controller.signal.aborted) return
        cache.set(key, value)
        setState({ key, status: 'ready', value, error: null })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setState({ key, status: 'error', value: null, error: error instanceof Error ? error.message : String(error) })
      },
    )
    return () => controller.abort()
    // `load` is recreated per render; the key fully identifies the request.
  }, [key])
  // The previous row's result must not be actionable before the effect runs.
  return state.key === key ? state : { ...IDLE, status: key ? 'loading' : 'idle' }
}

function rowRequest(sessionId: string, agentId: string | undefined, row: TrajectoryRow) {
  const rowId = detailRowId(row)
  const key = JSON.stringify([trajectoryConnectionId(), sessionId, agentId, rowId, row.toolCallId, row.requestId, row.loc])
  const load = async (signal: AbortSignal): Promise<RowDetail> => {
    const detail = await trajectoryApi.getRow(sessionId, rowId, row.loc, agentId, { signal })
    if (row.kind !== 'tool' || !row.toolUseId) return detail
    if (detail.rowId !== rowId) throw new Error(TOOL_DETAIL_MISMATCH)
    return { ...detail, issuerUuid: toolIssuer(row, detail) }
  }
  return { key, load }
}

/** Resolve a chat link through the same validated, cancellable read as the panel. */
export async function readToolIssuer(sessionId: string, row: TrajectoryRow, signal: AbortSignal) {
  const { key, load } = rowRequest(sessionId, undefined, row)
  const cached = rowCache.get(key)
  if (cached) return cached.issuerUuid
  const detail = await rowCache.read(key, signal, load)
  signal.throwIfAborted()
  rowCache.set(key, detail)
  return detail.issuerUuid
}

/** Full records behind one row. The locator set is part of the key, so a row that grew a result refetches. */
export function useRowDetail(sessionId: string, agentId: string | undefined, row: TrajectoryRow | null) {
  const request = row && row.loc.length ? rowRequest(sessionId, agentId, row) : null
  return useCachedFetch(request?.key ?? null, rowCache, signal => request!.load(signal))
}

export function useSnapshotBlob(sessionId: string, hash: string | undefined) {
  const key = hash ? JSON.stringify([trajectoryConnectionId(), sessionId, hash]) : null
  return useCachedFetch(key, snapshotCache, (signal) => trajectoryApi.getSnapshot(sessionId, hash!, { signal }))
}
