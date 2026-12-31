import { useCallback, useEffect, useRef, useState } from 'react'
import { projectPhoneTrajectory } from '../../../../src/shared/trajectory'
import { ApiError } from '../../api/client'
import { trajectoryApi } from '../../api/trajectory'
import { getPhoneWorkspace, type PhoneWorkspace } from '../../lib/phoneWorkspace'
import { createTrajectoryReader, trajectoryConnectionId } from '../../lib/trajectory/sharedRead'
import type { TrajectoryPage, TrajectoryRequestMetrics, TrajectoryRow } from '../../types/trajectory'
import { mergeLedgerRows } from './toolRows'

export type TrajectoryDataState = {
  status: 'loading' | 'ready' | 'error'
  error: string | null
  rows: ReadonlyMap<string, TrajectoryRow>
  pendingMetrics: ReadonlyMap<string, TrajectoryRequestMetrics>
  snapshots: readonly TrajectoryRow[]
  olderCursor: string | null
  tailToken: string | null
  historyComplete: boolean
  sourceMissing: boolean
  loadingOlder: boolean
  olderError: string | null
  /** Bumps on every applied change, a cheap memo key for derived views. */
  version: number
}

const EMPTY_STATE: TrajectoryDataState = {
  status: 'loading',
  error: null,
  rows: new Map(),
  pendingMetrics: new Map(),
  snapshots: [],
  olderCursor: null,
  tailToken: null,
  historyComplete: false,
  sourceMissing: false,
  loadingOlder: false,
  olderError: null,
  version: 0,
}

/** Kept across unmounts so flipping between chat and trajectory is instant. */
const CACHE_LIMIT = 12
const cache = new Map<string, TrajectoryDataState>()
const pages = createTrajectoryReader<TrajectoryPage>()
const activeViews = new Map<string, { generation: number; tails: Set<() => Promise<void>> }>()
const phoneHosts = new WeakMap<PhoneWorkspace, number>()
let nextPhoneHost = 0

// Two computers can have the same session UUID. The native host owns its
// cursors and cached rows, including while a previous view is being retired.
export function trajectoryScopeKey(connection: number, sessionId: string, phone?: PhoneWorkspace, agentId?: string) {
  if (phone && !phoneHosts.has(phone)) phoneHosts.set(phone, ++nextPhoneHost)
  return JSON.stringify([connection, sessionId, phone && phoneHosts.get(phone), agentId])
}

function remember(key: string, state: TrajectoryDataState) {
  cache.delete(key)
  cache.set(key, state.loadingOlder ? { ...state, loadingOlder: false } : state)
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
}

export function clearTrajectoryDataCache() {
  pages.clear()
  cache.clear()
}

export const APPEND_THROTTLE_MS = 1500
export const RUNNING_POLL_MS = 4000

function errorMessage(error: unknown, phone?: PhoneWorkspace): string {
  if (phone) return 'trajectory.loadFailed'
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function applyPage(state: TrajectoryDataState, page: TrajectoryPage, mode: 'tail' | 'older' | 'append'): TrajectoryDataState {
  const base = mode === 'tail' ? EMPTY_STATE : state
  const olderCursor = mode === 'append' ? state.olderCursor : page.olderCursor
  const historyComplete = mode === 'append' ? state.historyComplete : page.historyComplete
  const olderError = olderCursor === state.olderCursor ? state.olderError : null
  const rows = mergeLedgerRows(base.rows, page.rows, !historyComplete || Boolean(olderCursor))
  const pendingMetrics = new Map(base.pendingMetrics)
  for (const metrics of page.requestMetrics ?? []) {
    pendingMetrics.set(metrics.requestId, { ...pendingMetrics.get(metrics.requestId), ...metrics })
  }
  if (pendingMetrics.size) {
    for (const row of rows.values()) {
      if (row.kind !== 'assistant' || !row.requestId) continue
      const sample = pendingMetrics.get(row.requestId)
      if (sample && !row.isError) rows.set(row.id, { ...row, ...sample })
      pendingMetrics.delete(row.requestId)
      if (!pendingMetrics.size) break
    }
  }
  return {
    ...state,
    status: 'ready',
    error: mode === 'older' ? state.error : null,
    rows,
    pendingMetrics,
    snapshots: page.snapshots ?? base.snapshots,
    olderCursor,
    tailToken: mode === 'older' ? state.tailToken : page.tailToken,
    historyComplete,
    sourceMissing: Boolean(page.sourceMissing),
    loadingOlder: mode === 'append' && state.loadingOlder,
    olderError: mode === 'older' && olderCursor === state.olderCursor ? '' : olderError,
    version: state.version + 1,
  }
}

/**
 * Loads one trajectory scope (the main transcript or one subagent) and keeps
 * it current while visible. Nothing is fetched while `visible` is false, so a
 * mounted-but-hidden view costs no requests.
 */
export function useTrajectoryData(options: {
  sessionId: string
  agentId?: string
  phone?: PhoneWorkspace
  visible: boolean
  running: boolean
  /** Changes whenever the chat sees new activity; drives throttled appends. */
  activityKey: string | number
}) {
  const { sessionId, agentId, phone, running, activityKey } = options
  const [background, setBackground] = useState(false)
  useEffect(() => {
    if (!phone) return
    const pause = () => setBackground(true)
    const resume = () => setBackground(false)
    window.addEventListener('phone-background', pause)
    window.addEventListener('phone-foreground', resume)
    return () => {
      window.removeEventListener('phone-background', pause)
      window.removeEventListener('phone-foreground', resume)
    }
  }, [phone])
  const visible = options.visible && !background
  const key = trajectoryScopeKey(trajectoryConnectionId(), sessionId, phone, agentId)
  const [state, setState] = useState<TrajectoryDataState>(() => cache.get(key) ?? EMPTY_STATE)
  const stateRef = useRef(state)
  const keyRef = useRef(key)
  const inflight = useRef<AbortController | null>(null)
  const refreshing = useRef(false)
  const older = useRef<AbortController | null>(null)

  const commit = useCallback((forKey: string, update: (previous: TrajectoryDataState) => TrajectoryDataState) => {
    if (keyRef.current !== forKey) return
    const next = update(stateRef.current)
    stateRef.current = next
    remember(forKey, next)
    setState(next)
  }, [])

  useEffect(() => {
    keyRef.current = key
    const cached = cache.get(key) ?? EMPTY_STATE
    stateRef.current = cached
    setState(cached)
    return () => {
      refreshing.current = false
      inflight.current?.abort()
      inflight.current = null
      older.current?.abort()
      older.current = null
    }
  }, [key, visible])

  const read = useCallback(async (params: { cursor?: string; after?: string }, signal: AbortSignal) => {
    const checkHost = () => {
      if (phone && (phone !== getPhoneWorkspace() || !phone.connected || agentId)) {
        throw new Error('Phone trajectory unavailable')
      }
    }
    checkHost()
    const page = await pages.read(JSON.stringify([key, activeViews.get(key)?.generation, params]), signal, sharedSignal =>
      trajectoryApi.getPage(sessionId, { ...params, agentId }, { signal: sharedSignal }))
    checkHost()
    if (!phone) return page
    // A rejected cursor must not contribute rows or consume pending metrics.
    if (params.cursor && page.olderCursor === params.cursor) throw new Error('Phone trajectory cursor did not advance')
    const summary = projectPhoneTrajectory(page)
    // Older hosts may report only input and output. Normalize the projected
    // copy before per-response maxima and totals are computed across pages.
    for (const { usage } of summary.rows) {
      if (!usage) continue
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
        if (!Number.isSafeInteger(usage[field]) || usage[field] < 0) usage[field] = 0
      }
    }
    return summary
  }, [agentId, key, phone, sessionId])

  const discardRead = useCallback((error: unknown, signal: AbortSignal) => {
    if (signal.aborted || keyRef.current !== key) return true
    // A native port can abort a read before React retires its view.
    if (!phone) return isAbort(error)
    const denied = error instanceof ApiError && (error.status === 401 || error.status === 403)
    if (!denied && phone.connected && phone === getPhoneWorkspace()) return false

    // Discard both cursors and any concurrent read. Keep the failure in this
    // view only so reopening after authorization starts with a fresh tail.
    inflight.current?.abort()
    older.current?.abort()
    commit(key, () => ({ ...EMPTY_STATE, status: 'error', error: errorMessage(error, phone) }))
    cache.delete(key)
    return true
  }, [commit, key, phone])

  const loadTail = useCallback(async () => {
    const forKey = key
    inflight.current?.abort()
    older.current?.abort()
    older.current = null
    refreshing.current = true
    const controller = new AbortController()
    inflight.current = controller
    try {
      const page = await read({}, controller.signal)
      if (controller.signal.aborted) return
      commit(forKey, (previous) => applyPage(previous, page, 'tail'))
    } catch (error) {
      if (discardRead(error, controller.signal)) return
      commit(forKey, (previous) => ({ ...previous, loadingOlder: false, status: 'error', error: errorMessage(error, phone) }))
    } finally {
      if (inflight.current === controller) {
        inflight.current = null
        refreshing.current = false
      }
    }
  }, [commit, discardRead, key, phone, read])

  useEffect(() => {
    if (!visible) return
    const views = activeViews.get(key) ?? { generation: 0, tails: new Set<() => Promise<void>>() }
    activeViews.set(key, views)
    views.tails.add(loadTail)
    return () => {
      views.tails.delete(loadTail)
      if (!views.tails.size) activeViews.delete(key)
    }
  }, [key, loadTail, visible])

  const reload = useCallback(async () => {
    const views = activeViews.get(key)
    if (!views) return
    // A rewritten transcript invalidates every cursor for this scope. Share
    // the replacement tail without joining any previous in-flight request.
    views.generation++
    cache.delete(key)
    await Promise.all([...views.tails].map(refresh => refresh()))
  }, [key])

  const append = useCallback(async () => {
    const forKey = key
    const token = stateRef.current.tailToken
    if (inflight.current) return
    if (!token) return loadTail()
    const controller = new AbortController()
    inflight.current = controller
    try {
      const page = await read({ after: token }, controller.signal)
      if (controller.signal.aborted) return
      commit(forKey, (previous) => applyPage(previous, page, 'append'))
    } catch (error) {
      if (discardRead(error, controller.signal)) return
      if (inflight.current === controller) inflight.current = null
      // The transcript was rewritten (rewind, compaction rewrite): start over.
      if (error instanceof ApiError && error.status === 409) return reload()
      commit(forKey, (previous) => ({ ...previous, error: errorMessage(error, phone) }))
    } finally {
      if (inflight.current === controller) inflight.current = null
    }
  }, [commit, discardRead, key, loadTail, phone, read, reload])

  const loadOlder = useCallback(async () => {
    const forKey = key
    const cursor = stateRef.current.olderCursor
    if (!visible || refreshing.current || !cursor || stateRef.current.loadingOlder || stateRef.current.status === 'error') return false
    const controller = new AbortController()
    older.current = controller
    commit(forKey, (previous) => ({ ...previous, loadingOlder: true }))
    try {
      const page = await read({ cursor }, controller.signal)
      if (controller.signal.aborted) return false
      commit(forKey, (previous) => applyPage(previous, page, 'older'))
      return page.olderCursor !== cursor
    } catch (error) {
      if (discardRead(error, controller.signal)) return false
      const staleCursor = error instanceof ApiError && error.status === 409
      commit(forKey, (previous) => ({ ...previous, loadingOlder: staleCursor, olderError: errorMessage(error, phone) }))
      if (staleCursor) await reload()
      return false
    } finally {
      if (older.current === controller) older.current = null
    }
  }, [commit, discardRead, key, phone, read, reload, visible])

  const refresh = useCallback(() => {
    if (stateRef.current.error === null) void append()
  }, [append])

  const retry = useCallback(() => {
    if (inflight.current) return
    return stateRef.current.status === 'error' ? reload() : append()
  }, [append, reload])

  // First load, and a refresh of cached data when the view becomes visible.
  useEffect(() => {
    if (visible) refresh()
  }, [visible, refresh])

  // Activity-driven appends, trailing-throttled.
  const lastActivity = useRef(activityKey)
  useEffect(() => {
    if (!visible || lastActivity.current === activityKey) return
    lastActivity.current = activityKey
    const timer = setTimeout(refresh, APPEND_THROTTLE_MS)
    return () => clearTimeout(timer)
  }, [activityKey, refresh, visible])

  // Fallback poll while a turn runs, plus one final read when it ends.
  const wasRunning = useRef(running)
  useEffect(() => {
    if (!visible) return
    if (wasRunning.current && !running) refresh()
    wasRunning.current = running
    if (!running) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      refresh()
    }, RUNNING_POLL_MS)
    return () => clearInterval(timer)
  }, [refresh, running, visible])

  // A link back to the main transcript can retire a worker before the
  // scope-change effect has swapped its rows and cursor.
  return { state: keyRef.current === key ? state : EMPTY_STATE, loadOlder, reload, retry }
}
