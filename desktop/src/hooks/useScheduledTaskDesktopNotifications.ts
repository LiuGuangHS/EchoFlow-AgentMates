import { useEffect } from 'react'
import { getDefaultBaseUrl } from '../api/client'
import { subscribeConnection } from '../api/connectionLifetime'
import { tasksApi } from '../api/tasks'
import { notifyDesktop } from '../lib/desktopNotifications'
import { getServerBaseUrl, isDesktopRuntime, isLoopbackServerUrl, whenDesktopServerReady } from '../lib/desktopRuntime'
import { isSupportedDesktopSchema, readDesktopPersistenceVersion } from '../lib/legacyPreferenceMigration'
import type { CronTask, TaskRun } from '../types/task'

const POLL_INTERVAL_MS = 30_000
const NOTIFIED_RUNS_STORAGE_KEY = 'agentmates.notifiedDesktopTaskRuns.v1'
const NOTIFICATION_SCAN_STORAGE_KEY = 'agentmates.scheduledTaskNotificationScan.v1'
const RECENT_RUN_IDS = 200
const NOTIFICATION_PAGE_SIZE = 50
const DETAIL_BATCH_SIZE = 4

type NotificationBoundary = {
  runId: string
  startedAtMs: number
  terminal: boolean
  // Older v1 checkpoints have only a run ID and start time.
  taskId?: string
  sessionId?: string
}

type NotificationScanState = {
  initializedAtMs: number
  initializationPending?: boolean
  revisionToken?: string
  continueBoundaryTies?: boolean
  boundary?: NotificationBoundary
  cursor?: string
  scanHead?: NotificationBoundary
  scanLowWater?: NotificationBoundary
}

type NotificationProgress = {
  scan: NotificationScanState
  notified: Set<string>
  observed?: Map<string, number>
}

// Only outstanding native calls outlive their effect. A remount must join the
// actual result, since notifyDesktop returns false for both pending and failed.
const pendingDeliveries = new Map<string, { progress: NotificationProgress; result: Promise<boolean> }>()

function isTerminalRun(run: TaskRun): boolean {
  return run.status === 'completed' || run.status === 'failed' || run.status === 'timeout'
}

function hasDesktopNotification(task: CronTask | undefined): boolean {
  const notification = task?.notification
  return task?.notificationPolicy !== 'none' && notification?.enabled === true &&
    Array.isArray(notification.channels) && notification.channels.includes('desktop')
}

function runSessionId(run: TaskRun): string | undefined {
  const id = run.sessionId
  return typeof id === 'string' && id.length > 0 && id.trim() === id ? id : undefined
}

function notificationScope(): string | undefined {
  const base = getServerBaseUrl()
  // Keep local v1 history across sidecar port changes. H5 can switch servers
  // within one browser origin, so its scans and native dedupe need a host key.
  if (isLoopbackServerUrl(base) && (isDesktopRuntime() || base === getDefaultBaseUrl())) return ''
  try {
    const url = new URL(base)
    return ':' + encodeURIComponent(url.origin + url.pathname.replace(/\/+$/, ''))
  } catch {
    // The configured address may still be awaiting validation at startup.
    return undefined
  }
}

function readNotifiedRunIds(scope: string): Set<string> {
  try {
    const raw = localStorage.getItem(NOTIFIED_RUNS_STORAGE_KEY + scope)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

function isBoundary(value: unknown): value is NotificationBoundary {
  if (!value || typeof value !== 'object') return false
  const boundary = value as Partial<NotificationBoundary>
  return typeof boundary.runId === 'string' &&
    boundary.runId.length > 0 &&
    (boundary.taskId === undefined || typeof boundary.taskId === 'string') &&
    (boundary.sessionId === undefined || typeof boundary.sessionId === 'string') &&
    typeof boundary.startedAtMs === 'number' &&
    Number.isFinite(boundary.startedAtMs) &&
    typeof boundary.terminal === 'boolean'
}

function readNotificationScanState(scope: string): NotificationScanState | null {
  try {
    const raw = localStorage.getItem(NOTIFICATION_SCAN_STORAGE_KEY + scope)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<NotificationScanState>
    if (
      typeof parsed.initializedAtMs !== 'number' ||
      !Number.isFinite(parsed.initializedAtMs) ||
      (parsed.initializationPending !== undefined && typeof parsed.initializationPending !== 'boolean') ||
      (parsed.boundary !== undefined && !isBoundary(parsed.boundary)) ||
      (parsed.scanHead !== undefined && !isBoundary(parsed.scanHead)) ||
      (parsed.scanLowWater !== undefined && !isBoundary(parsed.scanLowWater)) ||
      (parsed.cursor !== undefined && typeof parsed.cursor !== 'string') ||
      (parsed.revisionToken !== undefined && typeof parsed.revisionToken !== 'string') ||
      (parsed.continueBoundaryTies !== undefined && typeof parsed.continueBoundaryTies !== 'boolean')
    ) return null
    return parsed as NotificationScanState
  } catch {
    return null
  }
}

function writeProgress(scope: string, state?: NotificationScanState, notified?: Set<string>): boolean {
  try {
    if (!isSupportedDesktopSchema(readDesktopPersistenceVersion(localStorage))) return false
    // The previous cursor must still be safe if saving the new one fails.
    if (notified) localStorage.setItem(NOTIFIED_RUNS_STORAGE_KEY + scope, JSON.stringify([...notified]))
    if (state) localStorage.setItem(NOTIFICATION_SCAN_STORAGE_KEY + scope, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

function checkpoint(scope: string, progress: NotificationProgress, page: TaskRun[], hasMore: boolean): void {
  const { scan, notified, observed } = progress
  progress.observed = undefined
  if (!writeProgress(scope, scan, notified)) return
  const { boundary } = scan
  if (!boundary || !observed || notified.size <= RECENT_RUN_IDS) return
  // A cursor resumed after a restart has no observations for its earlier pages.
  // A page ending inside the boundary timestamp may also hide more tied rows.
  const tail = page[page.length - 1]
  if (hasMore && (!tail || runStartedAtMs(tail) >= boundary.startedAtMs)) return
  const size = notified.size
  for (const id of notified) {
    if (notified.size <= RECENT_RUN_IDS) break
    const startedAt = observed.get(id)
    if (startedAt === undefined || startedAt < boundary.startedAtMs) notified.delete(id)
  }
  if (notified.size !== size) writeProgress(scope, undefined, notified)
}

function runStartedAtMs(run: TaskRun): number {
  const parsed = Date.parse(run.startedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function boundaryFromRun(run: TaskRun | undefined): NotificationBoundary | undefined {
  if (!run) return
  const terminal = isTerminalRun(run)
  return {
    runId: run.id,
    startedAtMs: runStartedAtMs(run),
    terminal,
    ...(!terminal && { taskId: run.taskId, sessionId: runSessionId(run) }),
  }
}

function oldestNonTerminalBoundary(
  desktopTasks: CronTask[],
  runs: TaskRun[],
): NotificationBoundary | undefined {
  const taskIds = new Set(desktopTasks.map(task => task.id))
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]
    if (run && taskIds.has(run.taskId) && !isTerminalRun(run)) {
      return boundaryFromRun(run)
    }
  }
  return undefined
}

function runsBeforeBoundary(
  runs: TaskRun[],
  boundary: NotificationBoundary | undefined,
  initializedAtMs: number,
  continueBoundaryTies = false,
): { candidates: TaskRun[]; reachedBoundary: boolean } {
  const candidates: TaskRun[] = []
  const oldestRelevantStartedAt = boundary && !boundary.terminal
    ? Math.min(initializedAtMs, boundary.startedAtMs)
    : initializedAtMs
  let boundaryTieTimestamp: number | null = null
  for (const run of runs) {
    const startedAtMs = runStartedAtMs(run)
    if (boundaryTieTimestamp !== null && startedAtMs < boundaryTieTimestamp) {
      return { candidates, reachedBoundary: true }
    }
    if (boundary && run.id === boundary.runId) {
      if (!boundary.terminal) candidates.push(run)
      if (continueBoundaryTies) {
        boundaryTieTimestamp = boundary.startedAtMs
        continue
      }
      return { candidates, reachedBoundary: true }
    }
    if (startedAtMs < oldestRelevantStartedAt) {
      return { candidates, reachedBoundary: true }
    }
    if (boundary && startedAtMs < boundary.startedAtMs) {
      return { candidates, reachedBoundary: true }
    }
    candidates.push(run)
  }
  return { candidates, reachedBoundary: false }
}

function completedAfterInitialization(run: TaskRun, initializedAtMs: number): boolean {
  const completedAtMs = Date.parse(run.completedAt ?? run.startedAt)
  return Number.isFinite(completedAtMs) && completedAtMs >= initializedAtMs
}

function formatTaskRunNotification(run: TaskRun): { title: string; body: string } {
  const status = run.status === 'completed'
    ? '完成'
    : run.status === 'failed'
      ? '失败'
      : '超时'
  const detail = [run.error, run.errorPreview, run.output, run.outputPreview, run.prompt]
    .find(value => typeof value === 'string' && value.length > 0)
  const body = detail
    ? `${status}: ${detail.slice(0, 160)}`
    : `状态: ${status}`

  return {
    title: `定时任务 ${run.taskName || run.taskId}`,
    body,
  }
}

function deliverTaskRunNotification(scope: string, run: TaskRun): Promise<boolean> {
  const notification = formatTaskRunNotification(run)
  const sessionId = runSessionId(run)
  return notifyDesktop({
    dedupeKey: `scheduled-task${scope}:${run.id}`,
    title: notification.title,
    body: notification.body,
    target: sessionId
      ? { type: 'session', sessionId, title: run.taskName || run.taskId }
      : { type: 'scheduled' },
  })
}

function permitsDelivery(task: CronTask | undefined, run: TaskRun): boolean {
  if (!hasDesktopNotification(task)) return false
  const policy = run.notificationPolicy ?? task?.notificationPolicy
  if (policy === 'none') return false
  if (policy === 'failed') return run.status === 'failed' || run.status === 'timeout'
  if (policy === 'important' && run.status === 'completed') return run.notificationDecision !== 'silent'
  return true
}

export function collectDesktopNotifiableRuns(
  tasks: CronTask[],
  runs: TaskRun[],
  notifiedRunIds: Set<string>,
): TaskRun[] {
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  return runs
    .filter((run) => isTerminalRun(run))
    .filter((run) => permitsDelivery(taskById.get(run.taskId), run))
    .filter((run) => !notifiedRunIds.has(run.id))
    .map((run) => {
      const taskName = taskById.get(run.taskId)?.name
      return !run.taskName && taskName ? { ...run, taskName } : run
    })
    .sort((a, b) => Date.parse(a.completedAt ?? a.startedAt) - Date.parse(b.completedAt ?? b.startedAt))
}

async function resolveNotificationRun(run: TaskRun, task: CronTask, signal: AbortSignal): Promise<TaskRun> {
  // Older servers may already return complete rows for a summary request.
  const needsDecision = (run.notificationPolicy ?? task.notificationPolicy) === 'important' &&
    run.status === 'completed' && run.notificationDecision === undefined
  const complete = run.taskName && typeof run.prompt === 'string'
  // A legacy unversioned task can already carry its session in a minimal row.
  // Modern projections omit the original policy and name even for bound sessions.
  const sessionId = runSessionId(run)
  const legacySession = sessionId && task.revision === undefined && !task.execution &&
    !task.notificationPolicy && run.hasOutput === undefined && run.hasError === undefined
  if (!needsDecision && (complete || legacySession)) return run
  const { run: detail } = await tasksApi.getRunDetail(encodeURIComponent(run.id), { signal })
  const detailSessionId = runSessionId(detail)
  if (detail.id !== run.id || detail.taskId !== run.taskId || detail.startedAt !== run.startedAt ||
      detail.status !== run.status || (run.completedAt && detail.completedAt && run.completedAt !== detail.completedAt) ||
      (sessionId && detailSessionId && sessionId !== detailSessionId)) {
    throw new Error('Scheduled run changed during notification lookup')
  }
  // Resolve the original routing and policy without copying private output
  // or prompts from the detail response into a summary notification.
  return {
    ...run,
    taskName: detail.taskName || run.taskName,
    sessionId: detailSessionId ?? sessionId,
    notificationPolicy: detail.notificationPolicy ?? run.notificationPolicy,
    notificationDecision: detail.notificationDecision ?? run.notificationDecision,
  }
}

async function resolveNotificationCandidates(
  tasks: CronTask[],
  runs: TaskRun[],
  notified: Set<string>,
  signal: AbortSignal,
) {
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const unique = new Map<string, TaskRun>()
  for (const run of runs) {
    if (isTerminalRun(run) && taskById.has(run.taskId) && !notified.has(run.id)) unique.set(run.id, run)
  }
  const candidates = [...unique.values()]
  const resolved: TaskRun[] = []
  let failed = false
  // Each detail reads the canonical log. Retry only unresolved rows on this page.
  for (let i = 0; i < candidates.length; i += DETAIL_BATCH_SIZE) {
    signal.throwIfAborted()
    const batch = candidates.slice(i, i + DETAIL_BATCH_SIZE)
    const results = await Promise.allSettled(batch.map(run => resolveNotificationRun(run, taskById.get(run.taskId)!, signal)))
    for (const result of results) {
      if (result.status === 'fulfilled') resolved.push(result.value)
      else failed = true
    }
  }
  return { pendingRuns: collectDesktopNotifiableRuns(tasks, resolved, notified), failed }
}

async function readBoundarySummary(boundary: NotificationBoundary, signal: AbortSignal): Promise<TaskRun | undefined> {
  try {
    const { run } = await tasksApi.getRunDetail(encodeURIComponent(boundary.runId), { signal })
    if (run.id !== boundary.runId || runStartedAtMs(run) !== boundary.startedAtMs || !isTerminalRun(run)) return
    // A running task may acquire a session, but a reset must not redirect a known one.
    if (boundary.taskId !== undefined && run.taskId !== boundary.taskId) return
    if (boundary.sessionId !== undefined && run.sessionId !== boundary.sessionId) return
    // Match the normal summary path. Details can contain private prompts and output.
    const { id, taskId, taskName, startedAt, completedAt, status, sessionId, notificationPolicy, notificationDecision } = run
    return { id, taskId, taskName, startedAt, completedAt, status, sessionId, notificationPolicy, notificationDecision, prompt: '' }
  } catch {
    // A retained boundary can age out. The ordinary page is still authoritative.
    return undefined
  }
}

export function useScheduledTaskDesktopNotifications(): void {
  useEffect(() => {
    let controller = new AbortController()
    let interval: number | undefined
    let unsubscribe: (() => void) | undefined
    let polling: AbortSignal | undefined
    const histories = new Map<string, NotificationProgress>()
    const startedAt = Date.now()

    const progressFor = (scope: string, initializedAtMs: number): NotificationProgress => {
      let progress = pendingDeliveries.get(scope)?.progress ?? histories.get(scope)
      if (!progress) {
        const stored = readNotificationScanState(scope)
        const scan = stored ?? { initializedAtMs, initializationPending: true }
        progress = { scan, notified: readNotifiedRunIds(scope) }
        if (!stored) writeProgress(scope, scan)
      }
      histories.set(scope, progress)
      return progress
    }

    // Establish the startup floor even if readiness stalls or changes the base URL.
    const initialScope = notificationScope()
    if (initialScope !== undefined) progressFor(initialScope, startedAt)

    const poll = async (floor = Date.now()) => {
      const { signal } = controller
      if (signal.aborted || signal === polling) return
      polling = signal
      try {
        const scope = notificationScope()
        if (scope === undefined) return
        const progress = progressFor(scope, floor)
        const pending = pendingDeliveries.get(scope)
        if (pending) {
          await pending.result
          if (signal.aborted) return
        }

        const { scan: scanState, notified } = progress
        const { tasks } = await tasksApi.list()
        if (signal.aborted) return
        const desktopTasks = tasks.filter(hasDesktopNotification)
        if (desktopTasks.length === 0) return

        const initializing = scanState.initializationPending === true
        const requestedCursor = scanState.cursor
        const { runs, nextCursor, revisionToken, reset = false } = await tasksApi.getRecentRuns(NOTIFICATION_PAGE_SIZE, {
          ...(requestedCursor ? { cursor: requestedCursor } : {}),
          summaryOnly: true,
          ...(initializing ? { completedAfterMs: scanState.initializedAtMs } : {}),
        })
        if (signal.aborted) return

        const pageRuns = runs.slice(0, NOTIFICATION_PAGE_SIZE)
        let nonterminalRuns: TaskRun[] | undefined
        if (initializing) {
          const snapshot = await tasksApi.getRecentRuns(2_147_483_647, {
            summaryOnly: true,
            nonterminalOnly: true,
          })
          if (signal.aborted) return
          if (revisionToken && snapshot.revisionToken && revisionToken !== snapshot.revisionToken) {
            // A run may finish between snapshots. Retry from the original floor.
            progress.scan = {
              ...scanState,
              cursor: undefined,
              revisionToken: undefined,
              scanHead: undefined,
              scanLowWater: undefined,
            }
            writeProgress(scope, progress.scan, notified)
            return
          }
          nonterminalRuns = snapshot.runs
        }

        const previousBoundary = scanState.boundary
        const revisionChanged = !!revisionToken &&
          !!scanState.revisionToken &&
          revisionToken !== scanState.revisionToken
        const continueBoundaryTies = !initializing &&
          (scanState.continueBoundaryTies === true || revisionChanged || reset)
        const page = initializing
          ? { candidates: pageRuns, reachedBoundary: false }
          : runsBeforeBoundary(pageRuns, previousBoundary, scanState.initializedAtMs, continueBoundaryTies)
        const resetProgress = reset && requestedCursor !== undefined
        const scanHead = resetProgress
          ? boundaryFromRun(pageRuns[0])
          : scanState.scanHead ?? boundaryFromRun(pageRuns[0])
        const scanLowWater = oldestNonTerminalBoundary(desktopTasks, nonterminalRuns ?? page.candidates) ??
          (resetProgress ? undefined : scanState.scanLowWater)
        const { pendingRuns, failed } = await resolveNotificationCandidates(
          desktopTasks,
          page.candidates.filter(run => completedAfterInitialization(run, scanState.initializedAtMs)),
          notified,
          signal,
        )
        if (signal.aborted) return

        // Continuous prepends can reset every cursor. Use one remaining slot
        // to check the known running boundary without advancing past the page.
        const running = previousBoundary && !previousBoundary.terminal ? previousBoundary : scanState.scanLowWater
        if (
          resetProgress && nextCursor && running && !notified.has(running.runId) &&
          pendingRuns.length < NOTIFICATION_PAGE_SIZE && !pageRuns.some(run => run.id === running.runId)
        ) {
          const summary = await readBoundarySummary(running, signal)
          if (signal.aborted) return
          if (summary && completedAfterInitialization(summary, scanState.initializedAtMs)) {
            pendingRuns.push(...collectDesktopNotifiableRuns(desktopTasks, [summary], notified))
          }
        }

        let deliveryFailed = failed
        for (const run of pendingRuns) {
          // A task can be muted or deleted during lookup or an earlier native call.
          const current = await tasksApi.list()
          if (signal.aborted) return
          if (!permitsDelivery(current.tasks.find(task => task.id === run.taskId), run)) continue
          const result = deliverTaskRunNotification(scope, run)
          pendingDeliveries.set(scope, { progress, result })
          try {
            if (await result) {
              // Accepted sends belong to their original scope, even after a reconnect.
              notified.add(run.id)
              writeProgress(scope, undefined, notified)
            } else deliveryFailed = true
          } finally {
            pendingDeliveries.delete(scope)
          }
          if (signal.aborted) return
        }

        if (!requestedCursor || resetProgress) progress.observed = new Map()
        for (const run of pageRuns) {
          if (notified.has(run.id)) progress.observed?.set(run.id, runStartedAtMs(run))
        }

        const cursor = deliveryFailed
          ? (resetProgress ? undefined : requestedCursor)
          : (page.reachedBoundary ? undefined : nextCursor)
        const scanning = deliveryFailed || !!cursor
        progress.scan = {
          ...scanState,
          initializationPending: (scanning && initializing) || undefined,
          revisionToken,
          continueBoundaryTies: (scanning && continueBoundaryTies) || undefined,
          boundary: scanning ? previousBoundary : scanLowWater ?? scanHead ?? previousBoundary,
          scanHead: scanning ? scanHead : undefined,
          scanLowWater: scanning ? scanLowWater : undefined,
          cursor,
        }
        if (scanning) writeProgress(scope, progress.scan, notified)
        else checkpoint(scope, progress, pageRuns, !!nextCursor)
      } catch (err) {
        if (!signal.aborted && typeof console !== 'undefined') {
          console.warn('[scheduledTaskNotifications] failed to poll task runs:', err)
        }
      } finally {
        if (polling === signal) polling = undefined
      }
    }

    void whenDesktopServerReady().then(() => {
      if (controller.signal.aborted) return
      unsubscribe = subscribeConnection(() => {
        controller.abort()
        controller = new AbortController()
        void poll()
      })
      void poll(startedAt)
      interval = window.setInterval(() => { void poll() }, POLL_INTERVAL_MS)
    })

    return () => {
      unsubscribe?.()
      controller.abort()
      if (interval !== undefined) window.clearInterval(interval)
    }
  }, [])
}
