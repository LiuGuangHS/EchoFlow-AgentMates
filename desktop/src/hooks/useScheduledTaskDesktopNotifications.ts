import { useEffect } from 'react'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { tasksApi } from '../api/tasks'
import { notifyDesktop } from '../lib/desktopNotifications'
import { getServerBaseUrl, isDesktopRuntime, whenDesktopServerReady } from '../lib/desktopRuntime'
import { isSupportedDesktopSchema, readDesktopPersistenceVersion } from '../lib/legacyPreferenceMigration'
import type { CronTask, TaskRun } from '../types/task'

const POLL_INTERVAL_MS = 30_000
const NOTIFIED_RUNS_STORAGE_KEY = 'agentmates.notifiedDesktopTaskRuns.v1'
const NOTIFICATION_SCAN_STORAGE_KEY = 'agentmates.scheduledTaskNotificationScan.v1'
const RECENT_RUN_IDS = 200
const NOTIFICATION_PAGE_SIZE = 50

type NotificationBoundary = {
  runId: string
  startedAtMs: number
  terminal: boolean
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
// The two legacy v1 values carry no server identity. Keep the last owner across
// effect remounts without persisting connection information in either value.
let lastSource: string | undefined

function isTerminalRun(run: TaskRun): boolean {
  return run.status === 'completed' || run.status === 'failed' || run.status === 'timeout'
}

function hasDesktopNotification(task: CronTask | undefined): boolean {
  return task?.notificationPolicy !== 'none' && !!task?.notification?.enabled && task.notification.channels.includes('desktop')
}

function readNotifiedRunIds(): Set<string> {
  try {
    const raw = localStorage.getItem(NOTIFIED_RUNS_STORAGE_KEY)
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
    typeof boundary.startedAtMs === 'number' &&
    Number.isFinite(boundary.startedAtMs) &&
    typeof boundary.terminal === 'boolean'
}

function readNotificationScanState(): NotificationScanState | null {
  try {
    const raw = localStorage.getItem(NOTIFICATION_SCAN_STORAGE_KEY)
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

function writeProgress(state?: NotificationScanState, notified?: Set<string>): boolean {
  try {
    if (!isSupportedDesktopSchema(readDesktopPersistenceVersion(localStorage))) return false
    // The previous cursor must still be safe if saving the new one fails.
    if (notified) localStorage.setItem(NOTIFIED_RUNS_STORAGE_KEY, JSON.stringify([...notified]))
    if (state) localStorage.setItem(NOTIFICATION_SCAN_STORAGE_KEY, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

function checkpoint(progress: NotificationProgress, page: TaskRun[], hasMore: boolean): void {
  const { scan, notified, observed } = progress
  progress.observed = undefined
  if (!writeProgress(scan, notified)) return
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
  if (notified.size !== size) writeProgress(undefined, notified)
}

function runStartedAtMs(run: TaskRun): number {
  const parsed = Date.parse(run.startedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function boundaryFromRun(run: TaskRun | undefined): NotificationBoundary | undefined {
  return run
    ? {
        runId: run.id,
        startedAtMs: runStartedAtMs(run),
        terminal: isTerminalRun(run),
      }
    : undefined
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

function deliverTaskRunNotification(run: TaskRun, source: string): Promise<boolean> {
  const notification = formatTaskRunNotification(run)
  return notifyDesktop({
    dedupeKey: source ? `scheduled-task:${source}:${run.id}` : `scheduled-task:${run.id}`,
    title: notification.title,
    body: notification.body,
    target: run.sessionId
      ? { type: 'session', sessionId: run.sessionId, title: run.taskName || run.taskId }
      : { type: 'scheduled' },
  })
}

export function collectDesktopNotifiableRuns(
  tasks: CronTask[],
  runs: TaskRun[],
  notifiedRunIds: Set<string>,
): TaskRun[] {
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  return runs
    .filter((run) => isTerminalRun(run))
    .filter((run) => hasDesktopNotification(taskById.get(run.taskId)))
    .filter((run) => {
      const policy = taskById.get(run.taskId)?.notificationPolicy
      if (policy === 'failed') return run.status === 'failed' || run.status === 'timeout'
      if (policy === 'important' && run.status === 'completed') return run.notificationDecision !== 'silent'
      return true
    })
    .filter((run) => !notifiedRunIds.has(run.id))
    .map((run) => {
      const taskName = taskById.get(run.taskId)?.name
      return taskName ? { ...run, taskName } : run
    })
    .sort((a, b) => Date.parse(a.completedAt ?? a.startedAt) - Date.parse(b.completedAt ?? b.startedAt))
}

async function resolveNotificationCandidates(tasks: CronTask[], runs: TaskRun[], notifiedRunIds: Set<string>): Promise<TaskRun[]> {
  const eligible = collectDesktopNotifiableRuns(tasks, runs, notifiedRunIds)
  const candidates = [...new Map(eligible.map(run => [run.id, run])).values()]
  const policies = new Map(tasks.map(task => [task.id, task.notificationPolicy]))
  // Summary rows intentionally omit the agent's decision. Resolve it before
  // advancing the scan boundary; a failed read retries on the next poll.
  const resolved = await Promise.all(candidates.map(async run => {
    if (policies.get(run.taskId) !== 'important' || run.status !== 'completed' || run.notificationDecision !== undefined) return run
    const { run: detail } = await tasksApi.getRunDetail(run.id)
    return { ...run, notificationDecision: detail.notificationDecision }
  }))
  return collectDesktopNotifiableRuns(tasks, resolved, notifiedRunIds)
}

async function readBoundarySummary(boundary: NotificationBoundary, signal: AbortSignal): Promise<TaskRun | undefined> {
  try {
    const { run } = await tasksApi.getRunDetail(encodeURIComponent(boundary.runId), { signal })
    if (run.id !== boundary.runId || runStartedAtMs(run) !== boundary.startedAtMs || !isTerminalRun(run)) return
    // Match the normal summary path. Details can contain private prompts and output.
    const { id, taskId, startedAt, completedAt, status, sessionId, notificationDecision } = run
    return { id, taskId, startedAt, completedAt, status, sessionId, notificationDecision, taskName: taskId, prompt: '' }
  } catch {
    // A retained boundary can age out. The ordinary page is still authoritative.
    return undefined
  }
}

export function useScheduledTaskDesktopNotifications(): void {
  useEffect(() => {
    let stopped = false
    let interval: number | undefined
    let unsubscribe: (() => void) | undefined
    let polling: AbortSignal | undefined
    const histories = new Map<string, NotificationProgress>()

    // Record the floor before server readiness, task lookup or history can stall.
    const stored = readNotificationScanState()
    let activeSource = stored && !isDesktopRuntime() ? lastSource : undefined
    const initial = stored ?? { initializedAtMs: Date.now(), initializationPending: true }
    if (!stored) writeProgress(initial)

    const poll = async () => {
      const signal = connectionSignal()
      if (stopped || signal === polling) return
      polling = signal
      const stale = () => stopped || signal.aborted
      try {
        // A local server can change ports. A verified browser server change,
        // however, must not inherit another server's cursor or delivery IDs.
        const source = isDesktopRuntime() ? '' : getServerBaseUrl()
        const switching = activeSource !== undefined && activeSource !== source
        const pending = pendingDeliveries.get(source)
        const progress: NotificationProgress = histories.get(source) ?? pending?.progress ?? (switching
          ? { scan: { initializedAtMs: Date.now(), initializationPending: true }, notified: new Set() }
          : { scan: initial, notified: readNotifiedRunIds() })
        histories.set(source, progress)
        if (switching) writeProgress(progress.scan, progress.notified)
        activeSource = source
        lastSource = source || undefined
        if (pending) {
          await pending.result
          if (stale()) return
          writeProgress(undefined, progress.notified)
        }

        const { scan: scanState, notified } = progress
        const { tasks } = await tasksApi.list()
        if (stale()) return
        const desktopTasks = tasks.filter(hasDesktopNotification)
        if (desktopTasks.length === 0) return

        const initializing = scanState.initializationPending === true
        const requestedCursor = scanState.cursor
        const { runs, nextCursor, revisionToken, reset = false } = await tasksApi.getRecentRuns(NOTIFICATION_PAGE_SIZE, {
          ...(requestedCursor ? { cursor: requestedCursor } : {}),
          summaryOnly: true,
          ...(initializing ? { completedAfterMs: scanState.initializedAtMs } : {}),
        })
        if (stale()) return

        const pageRuns = runs.slice(0, NOTIFICATION_PAGE_SIZE)
        let nonterminalRuns: TaskRun[] | undefined
        if (initializing) {
          const snapshot = await tasksApi.getRecentRuns(2_147_483_647, {
            summaryOnly: true,
            nonterminalOnly: true,
          })
          if (stale()) return
          if (revisionToken && snapshot.revisionToken && revisionToken !== snapshot.revisionToken) {
            // A run may finish between snapshots. Retry from the original floor.
            progress.scan = {
              ...scanState,
              cursor: undefined,
              revisionToken: undefined,
              scanHead: undefined,
              scanLowWater: undefined,
            }
            writeProgress(progress.scan, notified)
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
        const pendingRuns = await resolveNotificationCandidates(
          desktopTasks,
          page.candidates.filter(run => completedAfterInitialization(run, scanState.initializedAtMs)),
          notified,
        )
        if (stale()) return

        // Continuous prepends can reset every cursor. Use one remaining slot
        // to check the known running boundary without advancing past the page.
        const running = previousBoundary && !previousBoundary.terminal ? previousBoundary : scanState.scanLowWater
        if (
          resetProgress && nextCursor && running && !notified.has(running.runId) &&
          pendingRuns.length < NOTIFICATION_PAGE_SIZE && !pageRuns.some(run => run.id === running.runId)
        ) {
          const summary = await readBoundarySummary(running, signal)
          if (stale()) return
          if (summary && completedAfterInitialization(summary, scanState.initializedAtMs)) {
            pendingRuns.push(...collectDesktopNotifiableRuns(desktopTasks, [summary], notified))
          }
        }

        let deliveryFailed = false
        for (const run of pendingRuns) {
          const result = deliverTaskRunNotification(run, source)
          pendingDeliveries.set(source, { progress, result })
          try {
            if (await result) notified.add(run.id)
            else deliveryFailed = true
          } finally {
            pendingDeliveries.delete(source)
          }
          if (stale()) {
            if (!signal.aborted) writeProgress(undefined, notified)
            return
          }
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
        if (scanning) writeProgress(progress.scan, notified)
        else checkpoint(progress, pageRuns, !!nextCursor)
      } catch (err) {
        if (!stale() && typeof console !== 'undefined') {
          console.warn('[scheduledTaskNotifications] failed to poll task runs:', err)
        }
      } finally {
        if (polling === signal) polling = undefined
      }
    }

    void whenDesktopServerReady().then(() => {
      if (stopped) return
      const refresh = () => { void poll() }
      unsubscribe = subscribeConnection(refresh)
      refresh()
      interval = window.setInterval(refresh, POLL_INTERVAL_MS)
    })

    return () => {
      stopped = true
      unsubscribe?.()
      if (interval !== undefined) window.clearInterval(interval)
    }
  }, [])
}
