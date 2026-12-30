import { DesktopUiPreferencesService } from './desktopUiPreferencesService.js'
import { validateProjectAdditionalDirectories } from './projectDirectories.js'
import { ProjectDirectoryIoError, readProjectDirectory } from '../../services/mcp/projectDirectoryIo.js'
/**
 * CronScheduler — Execution engine for scheduled tasks
 *
 * Periodically checks all scheduled tasks and executes those whose cron
 * expression matches the current time. Tasks are run by spawning a CLI
 * subprocess with the task's prompt. Execution history is persisted to
 * ~/.claude/scheduled_tasks_log.json.
 */

import * as fs from 'fs/promises'
import { assertHeld, replaceLockedFile, type LockLease } from '../../utils/lockfile.js'
import { withScheduledTaskFileLock } from './scheduledTaskFileLock.js'
import { migrationMaintenance, waitForMigrationExit } from '../migrationMaintenance.js'
import { ApiError } from '../middleware/errorHandler.js'
import { existsSync, readFileSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs'
import * as path from 'path'
import * as os from 'os'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import * as crypto from 'crypto'
import { isBlankFileContent } from './blankFileContent.js'
import { CronService, type CronTask } from './cronService.js'
import { getScheduledSessionTaskExecutor, ScheduledTaskBusyError, withScheduledTaskExecution } from './scheduledTaskExecution.js'
import { powerActivityClock } from './powerActivityClock.js'
import { nextScheduledTime } from './scheduledTaskSchedule.js'
import { claimScheduledTaskReceipt, finishScheduledTaskReceipt, readScheduledTaskReceipt, readScheduledTaskReceipts, pruneScheduledTaskReceipts, isReceiptOwnerAlive, scheduledTaskReceiptsDir, type ScheduledTaskReceipt } from './scheduledTaskReceipts.js'
import { SessionService, sessionService } from './sessionService.js'
import { prepareScheduledReview, reviewRun, sameReviewTarget, scheduledReviewPrompt } from './scheduledReview.js'
import type { TaskReviewRun } from '../../shared/taskSchedule.js'
import { resolveClaudeCodeRuntimePath } from './claudeCodeRuntimeService.js'
import { sendTaskNotification } from './notificationService.js'
import { ProviderService } from './providerService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import { SettingsService } from './settingsService.js'
import { stripBOM } from '../../utils/jsonRead.js'
import { isProviderManagedEnvVar } from '../../utils/managedEnvConstants.js'
import {
  buildClaudeCliArgs,
  isMobileSidecar,
  resolveClaudeCliLauncher,
} from '../../utils/desktopBundledCli.js'
import { getProcessEnvWithTerminalShellEnvironment } from '../../utils/terminalShellEnvironment.js'
import { attributionHeaderEnvForModel } from './attributionHeaderPolicy.js'
import { diagnosticsService } from './diagnosticsService.js'
import {
  buildNetworkEnvironment,
  loadNetworkSettings,
  resolveProviderNetworkSettings,
} from './networkSettings.js'
import { resolveLocalIndexMode } from './localIndex/config.js'
import {
  captureScheduledRunReadModelTarget,
  deactivateScheduledRunReadModel,
  projectScheduledRunsAfterCanonicalWrite,
  readScheduledRunPage,
  type ScheduledRunReadModelTarget,
} from './localIndex/scheduledRunReadModel.js'
import {
  paginateScheduledRunRecords,
  type ScheduledRunSummary,
} from './localIndex/scheduledRunIndex.js'
import { deleteEnvWithLegacy, readEnvWithLegacy } from '../../shared/brandCompatibility.js'

// ─── Types ─────────────────────────────────────────────────────────────────────

export type TaskRun = {
  id: string // random ID
  taskId: string // references CronTask.id
  taskName: string
  startedAt: string // ISO timestamp
  completedAt?: string
  status: 'running' | 'completed' | 'failed' | 'timeout'
  review?: TaskReviewRun
  prompt: string
  output?: string // captured stdout summary
  error?: string
  exitCode?: number
  durationMs?: number
  occurrenceId?: string
  scheduledFor?: string
  notificationDecision?: 'notify' | 'silent'
  notificationPolicy?: 'important' | 'all' | 'failed' | 'none'
  sessionId?: string // links to a session for rich output rendering
}

export function buildCronTaskSpawnOptions(
  cwd: string,
  env: Record<string, string | undefined>,
) {
  return {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd,
    env,
    windowsHide: true,
  } as const
}

function isOneShot(task: CronTask): boolean {
  return task.schedule?.kind === 'once' || !task.recurring
}

export function shouldNotifyScheduledRun(task: CronTask, run: TaskRun): boolean {
  if (run.review?.outcome === 'skipped') return false
  if (task.notificationPolicy === 'none') return false
  if (task.notificationPolicy === 'failed') return run.status === 'failed' || run.status === 'timeout'
  if (task.notificationPolicy === 'important') return run.status !== 'completed' || run.notificationDecision !== 'silent'
  return true
}

// ─── Output extraction ────────────────────────────────────────────────────────

/**
 * Extract meaningful assistant text from raw CLI stream-json (NDJSON) output.
 *
 * The raw stdout contains system/init messages, tool_use blocks, tool_result
 * echoes, and thinking blocks — all of which are noise to the end user. The
 * actual AI answer (assistant text blocks + final result) is what matters.
 *
 * By extracting server-side we avoid the 10K naive truncation problem where
 * the useful content sits well past the first 10K characters.
 */
export function extractAssistantText(raw: string): string {
  if (!raw) return ''
  const lines = raw.split('\n')
  const parts: string[] = []

  for (const line of lines) {
    if (!line.trim()) continue
    let parsed: any
    try {
      parsed = JSON.parse(line)
    } catch {
      continue // skip non-JSON lines and truncated lines
    }

    const type = parsed?.type

    if (type === 'assistant') {
      const content = parsed?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type === 'text' && block.text?.trim()) {
          parts.push(block.text.trim())
        }
        // Skip tool_use, thinking blocks
      }
    }

    if (type === 'result') {
      const result = parsed?.result
      if (typeof result === 'string' && result.trim()) {
        const text = result.trim()
        if (text !== parts.at(-1) && text !== parts.join('\n\n')) {
          parts.push(text)
        }
      } else if (result?.message?.trim()) {
        const text = result.message.trim()
        if (text !== parts.at(-1) && text !== parts.join('\n\n')) {
          parts.push(text)
        }
      }
    }
  }

  return parts.join('\n\n')
}

// ─── Cron expression matching ──────────────────────────────────────────────────

/**
 * Check whether a single cron field matches a given numeric value.
 *
 * Supported syntax per field:
 *   *          — any value
 *   5          — exact match
 *   1,3,5      — list
 *   1-5        — inclusive range
 *   *​/2        — step from 0
 *   1-10/3     — step within a range
 */
export function fieldMatches(field: string, value: number): boolean {
  if (field === '*') return true

  // Comma-separated list — each element can be a range or step
  const parts = field.split(',')
  return parts.some((part) => singleFieldMatches(part.trim(), value))
}

function singleFieldMatches(part: string, value: number): boolean {
  // Step: */n or range/n
  if (part.includes('/')) {
    const [rangePart, stepStr] = part.split('/')
    const step = parseInt(stepStr, 10)
    if (isNaN(step) || step <= 0) return false

    if (rangePart === '*') {
      return value % step === 0
    }
    // range/step  e.g. 1-10/3
    if (rangePart.includes('-')) {
      const [startStr, endStr] = rangePart.split('-')
      const start = parseInt(startStr, 10)
      const end = parseInt(endStr, 10)
      if (value < start || value > end) return false
      return (value - start) % step === 0
    }
    // single/step  e.g. 5/2  — treat as start with step
    const start = parseInt(rangePart, 10)
    if (value < start) return false
    return (value - start) % step === 0
  }

  // Range: a-b
  if (part.includes('-')) {
    const [startStr, endStr] = part.split('-')
    const start = parseInt(startStr, 10)
    const end = parseInt(endStr, 10)
    return value >= start && value <= end
  }

  // Exact number
  return parseInt(part, 10) === value
}

/**
 * Check whether a standard 5-field cron expression matches the given date.
 * Fields: minute hour day-of-month month day-of-week
 */
export function cronMatches(cronExpr: string, date: Date): boolean {
  const fields = cronExpr.trim().split(/\s+/)
  if (fields.length !== 5) return false

  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields
  return (
    fieldMatches(minute, date.getMinutes()) &&
    fieldMatches(hour, date.getHours()) &&
    fieldMatches(dayOfMonth, date.getDate()) &&
    fieldMatches(month, date.getMonth() + 1) &&
    fieldMatches(dayOfWeek, date.getDay())
  )
}

// ─── Log file I/O ──────────────────────────────────────────────────────────────

type RunsFile = { runs: TaskRun[] }
type RunsFilePageSource = { data: RunsFile; cursorRevision: string }
type RunsFileMutationTarget = {
  sourcePath: string
  projectionTarget: ScheduledRunReadModelTarget
}

function mutateRunsFile(
  target: RunsFileMutationTarget,
  mutation: (data: RunsFile) => void | boolean,
): Promise<void> {
  return withScheduledTaskFileLock(target.sourcePath, async file => {
    const data = await readRunsFile(file)
    if (mutation(data) === false) return
    trimRuns(data)
    await writeRunsFile(data, target)
  })
}

function getLogFilePath(): string {
  return path.join(getEchoFlowConfigDir(), 'scheduled_tasks_log.json')
}

function captureRunsFileMutationTarget(): RunsFileMutationTarget {
  const sourcePath = getLogFilePath()
  return {
    sourcePath,
    projectionTarget: captureScheduledRunReadModelTarget(sourcePath),
  }
}

/**
 * Same tolerance as the task file (CronService.readTasksFile): a BOM is stripped and
 * a blank file — empty, whitespace or NUL padding — means no runs. Content that has
 * data but will not parse still throws, so a later write cannot replace it unseen.
 */
function parseRunsFile(raw: string): RunsFile {
  if (isBlankFileContent(raw)) return { runs: [] }
  const parsed = JSON.parse(stripBOM(raw)) as RunsFile
  return Array.isArray(parsed.runs) ? parsed : { runs: [] }
}

async function readRunsFile(filePath = getLogFilePath()): Promise<RunsFile> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8')
    return parseRunsFile(raw)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { runs: [] }
    }
    throw err
  }
}

async function readRunsFilePageSource(
  filePath = getLogFilePath(),
): Promise<RunsFilePageSource> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8')
    return {
      data: parseRunsFile(raw),
      cursorRevision: `file:${crypto.createHash('sha256').update(raw).digest('base64url')}`,
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { data: { runs: [] }, cursorRevision: 'file:missing' }
    }
    throw err
  }
}

async function writeRunsFile(
  data: RunsFile,
  target = captureRunsFileMutationTarget(),
): Promise<void> {
  const filePath = target.sourcePath
  const serialized = JSON.stringify(data, null, 2) + '\n'
  await replaceLockedFile(filePath, serialized)

  // The file is canonical. A derived-index failure must never turn a
  // successful task-history write into a failed business operation.
  if (resolveLocalIndexMode().mode === 'off') {
    deactivateScheduledRunReadModel(filePath)
  } else {
    void projectScheduledRunsAfterCanonicalWrite(
      filePath,
      serialized,
      data.runs,
      target.projectionTarget,
    ).catch(() => {})
  }
}

type ScheduledRunPageOptions = {
  taskId?: string
  limit?: number
  cursor?: string
  summaryOnly?: boolean
  nonterminalOnly?: boolean
  completedAfterMs?: number
}

type ScheduledRunPageResult = {
  runs: Array<TaskRun | ScheduledRunSummary>
  nextCursor?: string
  revision?: number
  revisionToken?: string
  reset?: boolean
}

function scheduledRunShadowDigest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function recordScheduledRunShadowComparison(
  operation: string,
  canonical: unknown[],
  projected: unknown[] | null,
): Promise<void> {
  const matched = projected !== null && JSON.stringify(canonical) === JSON.stringify(projected)
  if (matched) return
  await diagnosticsService.recordEvent({
    type: 'local_index_scheduled_run_shadow_comparison',
    severity: 'warn',
    summary: 'Scheduled-run index shadow comparison differed',
    details: {
      operation,
      fileCount: canonical.length,
      indexedCount: projected?.length ?? 0,
      fileHash: scheduledRunShadowDigest(canonical),
      indexedHash: scheduledRunShadowDigest(projected),
    },
  })
}

async function compareScheduledRunPageInShadow(
  sourcePath: string,
  source: RunsFilePageSource,
  options: ScheduledRunPageOptions,
  operation: string,
): Promise<void> {
  const comparisonOptions: ScheduledRunPageOptions = {
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.nonterminalOnly ? { nonterminalOnly: true } : {}),
    ...(options.completedAfterMs === undefined
      ? {}
      : { completedAfterMs: options.completedAfterMs }),
    limit: 2_147_483_647,
    summaryOnly: true,
  }
  const canonical = paginateScheduledRunRecords(
    source.data.runs,
    comparisonOptions,
    source.cursorRevision,
  ).runs
  const projected = await readScheduledRunPage(sourcePath, comparisonOptions)
  await recordScheduledRunShadowComparison(
    operation,
    canonical,
    projected?.runs ?? null,
  )
}

/** Append a run to the log and trim to keep at most MAX_RUNS_PER_TASK per task. */
async function appendRun(
  run: TaskRun,
  target = captureRunsFileMutationTarget(),
): Promise<void> {
  await mutateRunsFile(target, data => { data.runs.push(run) })
}

/** Update an existing run in the log (matched by run.id). */
async function updateRun(
  run: TaskRun,
  target = captureRunsFileMutationTarget(),
): Promise<void> {
  await mutateRunsFile(target, data => {
    const idx = data.runs.findIndex((r) => r.id === run.id)
    if (idx !== -1) data.runs[idx] = run
    else data.runs.push(run)
  })
}

const MAX_RUNS_PER_TASK = 100

/** Keep only the latest MAX_RUNS_PER_TASK entries per task. */
function trimRuns(data: RunsFile): void {
  const countByTask = new Map<string, number>()
  // Count from the end (newest first) and mark for removal
  const keep = new Array<boolean>(data.runs.length).fill(false)
  for (let i = data.runs.length - 1; i >= 0; i--) {
    const taskId = data.runs[i].taskId
    const count = countByTask.get(taskId) || 0
    if (count < MAX_RUNS_PER_TASK) {
      keep[i] = true
      countByTask.set(taskId, count + 1)
    }
  }
  data.runs = data.runs.filter((_, i) => keep[i])
}

// ─── Scheduler ─────────────────────────────────────────────────────────────────

const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes
const MIGRATION_INTERRUPTED = 'Interrupted for data migration'

export function resolveCronTaskTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = readEnvWithLegacy(env, 'TASK_TIMEOUT_MS')?.trim()
  if (!raw) return DEFAULT_TASK_TIMEOUT_MS

  const timeoutMs = Number(raw)
  return Number.isInteger(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TASK_TIMEOUT_MS
}

type CronCliResolutionOptions = {
  cliPath?: string | null
  execPath?: string
  appRoot?: string
  cwd?: string
  moduleDir?: string
  env?: NodeJS.ProcessEnv
}

function isSourceProjectRoot(root: string): boolean {
  return (
    existsSync(path.join(root, 'preload.ts')) &&
    existsSync(path.join(root, 'src', 'entrypoints', 'cli.tsx'))
  )
}

function findSourceProjectRoot(startDir: string): string | null {
  let current = path.resolve(startDir)

  while (true) {
    if (isSourceProjectRoot(current)) {
      return current
    }

    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export function resolveCronProjectRoot(
  options: CronCliResolutionOptions = {},
): string {
  const env = options.env ?? process.env
  const explicitRoot = readEnvWithLegacy(env, 'ROOT')?.trim()
  if (explicitRoot && isSourceProjectRoot(path.resolve(explicitRoot))) {
    return path.resolve(explicitRoot)
  }

  const cwdRoot = findSourceProjectRoot(options.cwd ?? process.cwd())
  if (cwdRoot) {
    return cwdRoot
  }

  const moduleRoot = findSourceProjectRoot(options.moduleDir ?? import.meta.dir)
  if (moduleRoot) {
    return moduleRoot
  }

  return path.resolve(options.moduleDir ?? import.meta.dir, '../../..')
}

export function buildCronCliArgs(
  baseArgs: string[],
  options: CronCliResolutionOptions = {},
): string[] {
  const env = options.env ?? process.env
  let cliPath = options.cliPath
  if (cliPath == null) {
    try {
      cliPath = resolveClaudeCodeRuntimePath(undefined, env)
    } catch {
      // An unavailable installed default must not prevent the existing fallback.
    }
  }
  const launcher = resolveClaudeCliLauncher({
    cliPath: cliPath ?? env.CLAUDE_CLI_PATH,
    execPath: options.execPath ?? process.execPath,
  })

  if (launcher) {
    return buildClaudeCliArgs(
      launcher,
      baseArgs,
      options.appRoot ?? env.CLAUDE_APP_ROOT,
    )
  }

  const projectRoot = resolveCronProjectRoot(options)
  return [
    'bun',
    '--preload',
    path.join(projectRoot, 'preload.ts'),
    path.join(projectRoot, 'src', 'entrypoints', 'cli.tsx'),
    ...baseArgs,
  ]
}

// Reserve a target before asynchronous admission/claim work. Separate scheduler
// instances in the same host must not claim competing tasks for one conversation.
const sessionTaskTargets = new Set<string>()

// Only startup preparation enters the bounded directory pool. Release before
// waiting for CLI/model output, including across scheduler instances in one host.
let taskPreparationQueue = Promise.resolve()

async function acquireTaskPreparation(): Promise<() => void> {
  const previous = taskPreparationQueue
  let release!: () => void
  taskPreparationQueue = new Promise<void>(resolve => { release = resolve })
  await previous
  return release
}

type TaskExecutionOptions = { createSession?: boolean; onStarted?: () => void; automatic?: boolean }

export class CronScheduler {
  private intervalId: ReturnType<typeof setInterval> | null = null
  private cancelActivation?: () => void
  private sessionTasks = new Map<string, AbortController>()
  private sessionTaskPromises = new Set<Promise<TaskRun | undefined>>()
  private standaloneTaskPromises = new Map<string, Promise<TaskRun>>()
  private pendingReceipts = new Set<{
    directory: string
    claim: ScheduledTaskReceipt
    source: 'execution' | 'startup'
  }>()
  private stopGeneration = 0
  private runningTasks = new Map<
    string,
    { proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>; leaseLoss: AbortSignal; startedAt: number; runId: string; resultReceived?: boolean; resultSucceeded?: boolean; migrationInterrupted?: boolean }
  >()
  /** Track which minute each task last fired (prevents same-process duplicate within a minute). */
  private lastFiredMinuteKey = new Map<string, string>()
  private cronService: CronService
  private sessionService: SessionService
  private providerService = new ProviderService()

  constructor(cronService?: CronService) {
    this.cronService = cronService || new CronService()
    this.sessionService = new SessionService()
  }

  /** Return a string key representing the calendar minute of `date`. */
  private static minuteKey(date: Date): string {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}-${date.getHours()}-${date.getMinutes()}`
  }

  /** A fresh phone has no work to poll until its first schedule is saved. */
  async resumeMobileTasks(): Promise<void> {
    const generation = this.stopGeneration
    const tasks = await this.cronService.listTasks()
    if (generation === this.stopGeneration && tasks.some(task => task.execution)) this.start()
  }

  // A queued tick or a manual request can outlive the startup watcher.
  private pendingInstallMarker(): string | undefined {
    if (this.intervalId) return
    const marker = process.env.ECHOFLOW_STANDALONE_INSTALL_MARKER
    if (marker && existsSync(marker)) return marker
  }

  /** Start the scheduler (called on server boot). */
  start(): void {
    if (migrationMaintenance.isActive) return
    if (this.intervalId || this.cancelActivation) return
    const marker = this.pendingInstallMarker()
    if (marker) {
      // Keep recovery and the first scan behind the installer's health check.
      this.waitForActivation(marker)
      return
    }
    console.log('[CronScheduler] Starting — checking every 60 s')
    // Clean up stale "running" entries left by previously crashed processes
    migrationMaintenance.track(this.cleanupStaleRuns()).catch((err) =>
      console.error('[CronScheduler] Error cleaning up stale runs:', err),
    )
    migrationMaintenance.track(this.recoverSessionTaskReceipts()).catch(error => console.error('[CronScheduler] Cannot recover scheduled receipts:', error))
    this.intervalId = setInterval(() => this.tick(), 60_000)
    // Immediate first check
    this.tick()
  }

  private waitForActivation(marker: string): void {
    let watcher: FSWatcher | undefined
    const cancel = () => {
      this.cancelActivation = undefined
      if (watcher) watcher.close()
      else unwatchFile(marker, activate)
    }
    const activate = () => {
      if (this.cancelActivation !== cancel || existsSync(marker)) return
      cancel()
      this.start()
    }
    const fallback = () => {
      if (this.cancelActivation !== cancel) return
      watcher?.close()
      watcher = undefined
      // A failed directory watch is not an activation signal.
      watchFile(marker, { interval: 500, persistent: false }, activate)
      activate()
    }
    this.cancelActivation = cancel
    try {
      watcher = watch(path.dirname(marker))
      watcher.on('change', activate)
      watcher.once('error', fallback)
    } catch {
      fallback()
      return
    }
    activate() // The installer may have finished while we registered the watcher.
  }

  /** Stop the scheduler and kill any running task processes. */
  stop(): void {
    this.stopGeneration++
    this.cancelActivation?.()
    const wasRunning = this.intervalId !== null || this.hasActiveWork()
    if (!wasRunning) return

    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }
    for (const controller of this.sessionTasks.values()) controller.abort(new Error('Scheduler stopped'))
    for (const [taskId, entry] of this.runningTasks) {
      try {
        if (!entry.leaseLoss?.aborted) entry.proc.kill()
      } catch {
        // process may have already exited
      }
      this.runningTasks.delete(taskId)
    }
    console.log('[CronScheduler] Stopped')
  }

  /** One tick of the scheduler — evaluate all tasks against the current time. */
  async tick(now = new Date()): Promise<void> {
    if (migrationMaintenance.isActive || this.cancelActivation || this.pendingInstallMarker()) return
    const generation = this.stopGeneration
    try {
      if (this.pendingReceipts.size) await migrationMaintenance.track(this.repairPendingReceipts())
      const tasks = await this.cronService.listTasks()
      const currentKey = CronScheduler.minuteKey(now)

      for (const task of tasks) {
        if (migrationMaintenance.isActive || generation !== this.stopGeneration) return
        if (task.reviewState?.pending && !this.sessionTasks.has(task.id)) {
          await migrationMaintenance.track(this.repairPendingReview(task))
          continue
        }
        // Skip disabled tasks
        if (task.enabled === false || task.reviewState?.blocked || (task.review && !task.execution) ||
            ((!task.execution || task.review) && isMobileSidecar())) continue

        // Legacy cron matches the tick's minute even if a newer run already fired.
        if (!task.schedule && task.lastFiredAt && Date.parse(task.lastFiredAt) >= Math.floor(now.getTime() / 60_000) * 60_000) continue
        const firedSinceAnchor = task.lastFiredAt && Date.parse(task.lastFiredAt) >= (task.scheduleAnchorAt ?? task.createdAt)
        if (task.execution) {
          if (task.schedule?.kind === 'once' && firedSinceAnchor) continue
          const due = task.schedule
            ? nextScheduledTime(task.schedule, Math.max(task.scheduleAnchorAt ?? task.createdAt, task.lastFiredAt ? Date.parse(task.lastFiredAt) : 0))
            : cronMatches(task.cron, now) ? Math.floor(now.getTime() / 60_000) * 60_000 : null
          if (due !== null && due <= now.getTime() && !this.sessionTasks.has(task.id)) {
            void this.launchSessionTask(task, new Date(due).toISOString()).catch(error => console.error('[CronScheduler] Session task failed:', error))
          }
          continue
        }

        // Skip if already running (in-memory guard — same process)
        if (this.runningTasks.has(task.id) || this.standaloneTaskPromises.has(task.id)) continue

        // A CLI can finish and persist its result even if disabling the task fails.
        if (isOneShot(task) && firedSinceAnchor) {
          const skip = await migrationMaintenance.track(this.skipClaimedStandaloneRun(task))
          if (skip || generation !== this.stopGeneration || migrationMaintenance.isActive) continue
        }

        // Skip if this process already fired the task in the current minute
        if (this.lastFiredMinuteKey.get(task.id) === currentKey) continue

        // Skip if ANY process already fired the task in the current minute
        // (cross-process guard via file-persisted lastFiredAt)
        if (task.lastFiredAt) {
          const lastFiredKey = CronScheduler.minuteKey(new Date(task.lastFiredAt))
          if (lastFiredKey === currentKey) continue
        }

        const scheduledDue = task.schedule ? nextScheduledTime(task.schedule, Math.max(task.scheduleAnchorAt ?? task.createdAt, task.lastFiredAt ? Date.parse(task.lastFiredAt) : 0)) : null
        if (task.schedule ? scheduledDue !== null && scheduledDue <= now.getTime() : cronMatches(task.cron, now)) {
          // Record the minute key BEFORE firing to prevent double-fire
          this.lastFiredMinuteKey.set(task.id, currentKey)
          // Fire and forget — don't await; we want all matching tasks to start
          this.executeTask(task, { automatic: true }).catch((err) => {
            if (err instanceof ScheduledTaskBusyError) {
              if (this.lastFiredMinuteKey.get(task.id) === currentKey) this.lastFiredMinuteKey.delete(task.id)
              return
            }
            console.error(
              `[CronScheduler] Unhandled error executing task ${task.id}:`,
              err,
            )
          })
        }
      }
    } catch (err) {
      console.error('[CronScheduler] Error during tick:', err)
    }
  }

  async startManualTask(task: CronTask): Promise<void> {
    migrationMaintenance.assertAvailable()
    if (this.sessionTasks.has(task.id) || this.standaloneTaskPromises.has(task.id)) {
      throw new ScheduledTaskBusyError('task')
    }
    const admission = Promise.withResolvers<void>()
    const completion = this.executeTask(task, { createSession: true, onStarted: admission.resolve })
    const earlyResult = await Promise.race([admission.promise, completion])
    if (earlyResult) throw new ApiError(503, 'Scheduled task could not start', 'SCHEDULED_TASK_UNAVAILABLE')
    void completion.catch(error => {
      console.error(`[ScheduledTasks] Manual run failed for task ${task.id}:`, error)
    })
  }

  /**
   * Execute a single task by spawning a CLI subprocess.
   * @param task The task to execute
   * @param options.createSession When true, creates a Session for rich output viewing (used for manual "Run Now")
   */
  executeTask(task: CronTask, options: TaskExecutionOptions = {}): Promise<TaskRun> {
    if (migrationMaintenance.isActive) return Promise.reject(new Error('Data migration is in progress'))
    if (task.review && (!task.execution || isMobileSidecar())) return Promise.reject(ApiError.badRequest('Git review requires a desktop session'))
    if (this.cancelActivation || this.pendingInstallMarker()) {
      return Promise.reject(new ApiError(503, 'Waiting for standalone activation', 'SCHEDULED_TASK_UNAVAILABLE'))
    }
    if (task.execution) return migrationMaintenance.track(this.launchSessionTask(task, new Date().toISOString(), options).then(run => {
      if (!run) throw ApiError.conflict('Scheduled task changed or this occurrence was already claimed')
      return run
    }))
    const existing = this.standaloneTaskPromises.get(task.id)
    if (existing) return existing
    powerActivityClock.changed()
    const generation = this.stopGeneration
    const ownership = new AbortController()
    const promise = migrationMaintenance.track(withScheduledTaskExecution(scheduledTaskReceiptsDir(), task, async () => {
      this.assertTaskPreparationAvailable(generation)
      if (options.automatic) {
        const latest = await this.cronService.getTask(task.id)
        if (!latest || latest.enabled === false || latest.lastFiredAt !== task.lastFiredAt ||
            (latest.revision ?? 1) !== (task.revision ?? 1)) throw ApiError.conflict('Task changed before preparation')
      }
      return this.executeTaskOnce(task, generation, options, ownership.signal)
    }, error => ownership.abort(error)))
    this.standaloneTaskPromises.set(task.id, promise)
    void promise.finally(() => {
      this.standaloneTaskPromises.delete(task.id)
      powerActivityClock.changed()
    }).catch(() => {})
    return promise
  }

  /** Includes admission, session creation and durable completion bookkeeping. */
  hasActiveWork(): boolean {
    return this.sessionTasks.size > 0 || this.sessionTaskPromises.size > 0
      || this.runningTasks.size > 0 || this.standaloneTaskPromises.size > 0
  }

  getProcessIds(): number[] {
    return [...this.runningTasks.values()].map(entry => entry.proc.pid).filter(pid => pid > 0)
  }

  async stopAndWait(): Promise<void> {
    this.stopGeneration++
    this.cancelActivation?.()
    for (const controller of this.sessionTasks.values()) controller.abort(new Error('Data migration is in progress'))
    await Promise.allSettled([...this.sessionTaskPromises])
    const entries = [...this.runningTasks.values()]
    for (const entry of entries) {
      if (!entry.resultReceived) entry.migrationInterrupted = true
    }
    if (this.intervalId) clearInterval(this.intervalId)
    this.intervalId = null
    for (const { proc, leaseLoss } of entries) {
      if (leaseLoss?.aborted) continue
      try {
        proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'end_session', reason: 'data_migration' } }) + '\n')
        proc.stdin.end()
      } catch {
        // A completed run may already have closed stdin; exit still must be confirmed.
      }
    }
    for (const { proc } of entries) {
      const exited = await waitForMigrationExit(proc.exited)
      if (!exited) throw new Error('Scheduled task process did not exit')
    }
    await Promise.allSettled([...this.standaloneTaskPromises.values()])
  }

  private launchSessionTask(task: CronTask, scheduledFor: string, manual?: TaskExecutionOptions): Promise<TaskRun | undefined> {
    powerActivityClock.changed()
    const promise = migrationMaintenance.track(this.executeSessionTask(task, scheduledFor, manual))
    this.sessionTaskPromises.add(promise)
    void promise.then(run => {
      if (run?.status === 'completed' && run.review?.outcome !== 'skipped') powerActivityClock.completed(true)
    }).finally(() => {
      this.sessionTaskPromises.delete(promise)
      powerActivityClock.changed()
    }).catch(() => {})
    return promise
  }

  private async executeSessionTask(task: CronTask, scheduledFor: string, manual?: TaskExecutionOptions): Promise<TaskRun | undefined> {
    if (this.sessionTasks.has(task.id)) return
    const executor = getScheduledSessionTaskExecutor()
    if (!executor) {
      if (manual) throw new ApiError(503, 'Scheduled task executor is unavailable', 'SCHEDULED_TASK_UNAVAILABLE')
      return
    }
    function busySession(): undefined {
      if (manual) throw new ScheduledTaskBusyError('session')
    }
    const directory = scheduledTaskReceiptsDir()
    const targetKey = task.execution?.kind === 'session' ? `${directory}\0${task.execution.targetSessionId}` : undefined
    if (targetKey && sessionTaskTargets.has(targetKey)) return busySession()
    if (targetKey) sessionTaskTargets.add(targetKey)
    const controller = new AbortController()
    this.sessionTasks.set(task.id, controller)
    const logTarget = captureRunsFileMutationTarget()
    let releasePreparation: (() => void) | undefined
    let unfinished: ScheduledTaskReceipt | undefined
    const execute = async (lease: LockLease) => {
      if (controller.signal.aborted || migrationMaintenance.isActive) return
      let plan: Awaited<ReturnType<typeof prepareScheduledReview>> | undefined
      if (task.review) {
        // Progress changes without invalidating editor revisions. Never plan from
        // a caller's stale snapshot, even for an explicit Run Now.
        const latest = await this.cronService.getTask(task.id)
        if (!latest?.review || !sameReviewTarget(latest, task) || latest.revision !== (task.revision ?? 1) ||
            (!manual && (latest.enabled === false || latest.lastFiredAt !== task.lastFiredAt))) return
        if (latest.reviewState?.pending || latest.reviewState?.blocked) {
          if (manual) throw ApiError.conflict('Check the previous Git review before running again')
          return
        }
        task = latest
        try {
          plan = await prepareScheduledReview(task, sessionService)
        } catch (error) {
          plan = { outcome: 'failed', error: error instanceof Error ? error.message : String(error) }
        }
        if (controller.signal.aborted || migrationMaintenance.isActive) return
      }
      const review = plan?.outcome === 'running' ? plan : undefined
      const noDelivery = plan && !review
      if (!noDelivery && task.execution?.kind === 'new-session') {
        releasePreparation = await acquireTaskPreparation()
        if (controller.signal.aborted || migrationMaintenance.isActive) return
      }
      let preflightError: string | undefined
      let ready = true
      try {
        if (!noDelivery) ready = await executor.canStart(task)
      } catch (error) {
        if (manual?.onStarted) {
          if (error instanceof ApiError) throw error
          throw new ApiError(503, 'Scheduled task executor is unavailable', 'SCHEDULED_TASK_UNAVAILABLE')
        }
        preflightError = String(error)
      }
      if (!ready) return busySession()
      const current = await this.cronService.getTask(task.id)
      if (!current || (current.revision ?? 1) !== (task.revision ?? 1) || controller.signal.aborted) return
      if (!!current.review !== !!plan || current.reviewState?.blocked || current.reviewState?.pending) return
      if (!manual && (current.enabled === false || current.lastFiredAt !== task.lastFiredAt)) return
      lease.assertHeld()
      const occurrenceId = manual ? `manual:${task.id}:${crypto.randomUUID()}` : `${task.id}:${task.revision ?? 1}:${scheduledFor}`
      const runId = crypto.createHash('sha256').update(occurrenceId).digest('hex').slice(0, 24)
      const startedAt = new Date().toISOString()
      const receipt: ScheduledTaskReceipt = { version: 1, occurrenceId, taskId: task.id, taskRevision: task.revision ?? 1, runId, scheduledFor, claimedAt: startedAt, ownerPid: process.pid, state: 'claimed' }
      if (plan) receipt.review = reviewRun(plan)
      if (manual) receipt.admitted = false
      if (!await claimScheduledTaskReceipt(receipt, directory)) return
      unfinished = receipt
      const prompt = review ? scheduledReviewPrompt(task.prompt, review.range) : task.prompt
      const run: TaskRun = {
        id: runId, taskId: task.id, taskName: task.name || task.prompt.slice(0, 60), prompt,
        startedAt, scheduledFor, occurrenceId, status: 'running', notificationPolicy: task.notificationPolicy,
        ...(receipt.review && { review: receipt.review }),
        ...(!noDelivery && task.execution?.kind === 'session' ? { sessionId: task.execution.targetSessionId } : {}),
      }
      let timeout: ReturnType<typeof setTimeout> | undefined
      let completed: TaskRun
      let admissionError: unknown
      let executing = false
      const active = () => lease.active && !controller.signal.aborted && !migrationMaintenance.isActive
      const isCurrent = async () => {
        const latest = await this.cronService.getTask(task.id)
        if (!latest || (!manual && latest.enabled === false) || (latest.revision ?? 1) !== (task.revision ?? 1)) return false
        if (!plan) return true
        return sameReviewTarget(latest, task) && !latest.reviewState?.blocked &&
          latest.reviewState?.pending?.runId === (receipt.admitted ? runId : undefined)
      }
      const canSend = async () => {
        // The host checks before creating a session, then again with a resolved target.
        // Only the latter check can consume a manual run and acknowledge the request.
        if (!active()) return false
        if (manual?.onStarted && run.sessionId && !receipt.admitted) {
          receipt.admitted = await this.cronService.admitManualRun(task, startedAt, run)
          if (receipt.admitted) {
            if (!active()) {
              // Stop won during the task write, before the host could submit this turn.
              receipt.admitted = false
              await this.cronService.releaseUnstartedRun(current, startedAt)
              return false
            }
            manual.onStarted()
            return true
          }
        } else if (await isCurrent()) {
          return active()
        }
        if (!receipt.admitted) admissionError = ApiError.conflict('Task changed before delivery')
        return false
      }
      try {
        await appendRun(run, logTarget)
        timeout = setTimeout(() => controller.abort(new Error('Scheduled task timed out')), resolveCronTaskTimeoutMs())
        if (manual) {
          controller.signal.throwIfAborted()
          migrationMaintenance.assertAvailable()
        }
        if (!manual?.onStarted || noDelivery) {
          receipt.admitted = manual
            ? await this.cronService.admitManualRun(task, startedAt, run)
            : await this.cronService.admitScheduledRun(task, startedAt, run)
          if (!receipt.admitted) throw ApiError.conflict('Task changed before delivery')
        }
        if (plan && plan.outcome !== 'running') {
          completed = {
            ...run, completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(startedAt),
            ...(plan.outcome === 'skipped'
              ? { status: 'completed', notificationPolicy: 'none', notificationDecision: 'silent' }
              : { status: 'failed', error: plan.error }),
          }
        } else {
          if (preflightError) throw new Error(preflightError)
          controller.signal.throwIfAborted()
          migrationMaintenance.assertAvailable()
          if (!await isCurrent()) throw ApiError.conflict('Task changed before delivery')
          controller.signal.throwIfAborted()
          executing = true
          const { delivery, ...result } = await executor.execute({
            task: review ? { ...task, prompt } : task, runId, occurrenceId, scheduledFor, signal: controller.signal,
            ...(review && { review: { workDir: review.workDir, range: review.range } }),
            onSessionResolved: async sessionId => {
              releasePreparation?.()
              run.sessionId = sessionId
              await updateRun(run, logTarget)
            },
            canSend,
          })
          completed = { ...run, ...result, completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(startedAt) }
          if (review) {
            const uncertain = delivery === 'uncertain' ||
              (delivery !== 'not-sent' && (result.status === 'timeout' || controller.signal.aborted))
            if (delivery === 'not-sent' && completed.status === 'completed') {
              completed.status = 'failed'
              completed.error = 'Review was not delivered'
            } else if (uncertain && completed.status === 'completed') {
              completed.status = 'timeout'
              completed.error = 'Review completion arrived after interruption'
            }
            completed.review = {
              range: review.range,
              outcome: uncertain ? 'uncertain' : completed.status === 'completed' ? 'reviewed' : 'failed',
            }
          }
        }
      } catch (error) {
        if (!receipt.admitted) admissionError = error
        completed = { ...run, status: 'failed', error: error instanceof Error ? error.message : String(error), completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(startedAt) }
        if (run.review) completed.review = { ...run.review, outcome: executing && receipt.admitted ? 'uncertain' : 'failed' }
      } finally { clearTimeout(timeout) }
      // Receipt first: a crash before the history write is repaired without resending a turn.
      if (completed.review) receipt.run = completed
      await finishScheduledTaskReceipt(receipt, completed, directory)
      if (receipt.review?.outcome === 'running') await this.cronService.settleReview(completed)
      await updateRun(completed, logTarget)
      // An automatic claim owns its occurrence even if the task write failed.
      // Leave it pending so recovery can advance that revision without replay.
      if (receipt.admitted === undefined) throw admissionError
      if (receipt.admitted && task.notification?.enabled && task.notification.channels.length > 0 && shouldNotifyScheduledRun(task, completed)) {
        void sendTaskNotification(completed, task.notification).catch(error => console.error('[CronScheduler] Notification error:', error))
      }
      if (receipt.admitted) await this.completeOneShot(task, completed.completedAt)
      await finishScheduledTaskReceipt(receipt, completed, directory, true)
      unfinished = undefined
      if (noDelivery && receipt.admitted) manual?.onStarted?.()
      await pruneScheduledTaskReceipts(task.id, directory).catch(error => console.error('[CronScheduler] Receipt retention failed:', error))
      if (manual?.onStarted && admissionError instanceof ApiError && admissionError.statusCode === 409) throw admissionError
      return completed
    }
    try {
      return await withScheduledTaskExecution(directory, task, execute, error => controller.abort(error))
    } catch (error) {
      if (!manual && error instanceof ScheduledTaskBusyError) return
      throw error
    } finally {
      if (unfinished) this.pendingReceipts.add({ directory, claim: unfinished, source: 'execution' })
      releasePreparation?.()
      this.sessionTasks.delete(task.id)
      if (targetKey) sessionTaskTargets.delete(targetKey)
    }
  }

  private async skipClaimedStandaloneRun(task: CronTask): Promise<boolean> {
    try {
      return await withScheduledTaskExecution(scheduledTaskReceiptsDir(), task, async () => {
        const current = await this.cronService.getTask(task.id)
        if (!current || current.revision !== task.revision || current.lastFiredAt !== task.lastFiredAt) return true
        const { runs } = await readRunsFile()
        const run = runs.findLast(item =>
          item.taskId === task.id && item.startedAt === task.lastFiredAt && !item.occurrenceId,
        )
        // Only a graceful migration interruption explicitly keeps the next schedule.
        if (run?.status === 'failed' && run.exitCode === 0 && run.error === MIGRATION_INTERRUPTED) return false
        // An incomplete or missing log cannot establish that the CLI never ran.
        if (!run || run.status === 'running' || (run.status === 'failed' && run.exitCode === undefined)) return true
        await this.completeOneShot(task, run.completedAt, task.revision)
        return true
      })
    } catch (error) {
      if (!(error instanceof ScheduledTaskBusyError)) console.error('[CronScheduler] Cannot repair standalone task:', error)
      return true
    }
  }

  private async completeOneShot(task: CronTask, completedAt: string | undefined, expectedRevision?: number): Promise<void> {
    if (!isOneShot(task)) return
    try {
      await this.cronService.updateTask(task.id, {
        enabled: false,
        ...(task.schedule || task.execution ? { completedAt } : {}),
      }, { expectedSchedule: task, expectedRevision })
    } catch (error) {
      // Deleted, paused or rescheduled tasks need no further bookkeeping.
      if (error instanceof ApiError && (error.statusCode === 404 || error.statusCode === 409)) return
      if (task.execution) throw error
      // Standalone runs have no recovery receipt. Preserve the actual CLI result.
      console.error(`[CronScheduler] Could not disable one-shot task ${task.id}:`, error)
    }
  }

  private async repairPendingReceipts(): Promise<void> {
    const directory = scheduledTaskReceiptsDir()
    const target = captureRunsFileMutationTarget()
    for (const pending of [...this.pendingReceipts]) {
      if (pending.directory !== directory) continue
      const { claim } = pending
      try {
        await withScheduledTaskExecution(directory, { id: claim.taskId }, async () => {
          const receipt = await readScheduledTaskReceipt(claim.occurrenceId, directory)
          if (!receipt || receipt.historyWritten || receipt.ownerPid !== claim.ownerPid ||
              receipt.runId !== claim.runId || receipt.taskId !== claim.taskId ||
              receipt.taskRevision !== claim.taskRevision || receipt.claimedAt !== claim.claimedAt ||
              receipt.scheduledFor !== claim.scheduledFor) return
          // Only the original executor can supply admission or a result lost before rename.
          const localClaim = pending.source === 'execution' ? claim : undefined
          if (!localClaim && receipt.state === 'claimed' && isReceiptOwnerAlive(receipt.ownerPid)) return
          await this.recoverSessionTaskReceipt(receipt, directory, target, localClaim)
        })
        this.pendingReceipts.delete(pending)
      } catch (error) {
        if (!(error instanceof ScheduledTaskBusyError)) console.error('[CronScheduler] Cannot repair scheduled receipt:', error)
      }
    }
  }

  private async repairPendingReview(task: CronTask): Promise<void> {
    const pending = task.reviewState?.pending
    if (!pending) return
    const directory = scheduledTaskReceiptsDir()
    const target = captureRunsFileMutationTarget()
    try {
      await withScheduledTaskExecution(directory, { id: task.id }, async () => {
        const current = await this.cronService.getTask(task.id)
        if (current?.reviewState?.pending?.runId !== pending.runId) return
        const receipt = await readScheduledTaskReceipt(pending.occurrenceId, directory)
        if (receipt?.review?.outcome === 'running' && receipt.taskId === task.id && receipt.runId === pending.runId) {
          await this.recoverSessionTaskReceipt(receipt, directory, target)
          return
        }
        // A damaged or future receipt cannot authorize replay or advancement.
        // Leave its bytes intact and expose the admitted range for human review.
        const existing = await this.getRunDetail(pending.runId)
        const run: TaskRun = {
          id: pending.runId, occurrenceId: pending.occurrenceId, taskId: task.id,
          taskName: current.name ?? task.id, prompt: existing?.prompt ?? current.prompt,
          startedAt: existing?.startedAt ?? current.lastFiredAt ?? new Date().toISOString(),
          completedAt: new Date().toISOString(), sessionId: existing?.sessionId,
          status: 'failed', error: 'Cannot confirm the scheduled review receipt.',
          review: { outcome: 'uncertain', range: pending.range },
        }
        await updateRun(run, target)
        await this.cronService.settleReview(run)
      })
    } catch (error) {
      if (!(error instanceof ScheduledTaskBusyError)) console.error('[CronScheduler] Cannot repair pending review:', error)
    }
  }

  private async recoverSessionTaskReceipts(): Promise<void> {
    const directory = scheduledTaskReceiptsDir()
    const target = captureRunsFileMutationTarget()
    for (const receipt of await readScheduledTaskReceipts(directory)) {
      if (receipt.state === 'finished' && receipt.historyWritten) continue
      if (receipt.state === 'claimed' && isReceiptOwnerAlive(receipt.ownerPid)) continue
      if (receipt.review) {
        // The cursor can be settled before history is written. Keep the receipt
        // queued across busy ticks even when the task no longer has a pending range.
        this.pendingReceipts.add({ directory, claim: receipt, source: 'startup' })
        continue
      }
      await this.recoverSessionTaskReceipt(receipt, directory, target)
    }
    if (this.pendingReceipts.size) await this.repairPendingReceipts()
  }

  private async recoverSessionTaskReceipt(
    receipt: ScheduledTaskReceipt, directory: string, target: RunsFileMutationTarget, localClaim?: ScheduledTaskReceipt,
  ): Promise<void> {
    const existing = await this.getRunDetail(receipt.runId)
    const task = await this.cronService.getTask(receipt.taskId)
    if (receipt.state === 'claimed') {
      // Only a crashed owner needs admission inferred from the task write.
      if (localClaim) receipt.admitted = localClaim.admitted
      else if (receipt.admitted === false && task?.lastFiredAt === receipt.claimedAt) receipt.admitted = true
    }
    const review = receipt.review
    const pending = task?.reviewState?.pending
    const unresolved = review?.outcome === 'running' && pending?.runId === receipt.runId && pending.occurrenceId === receipt.occurrenceId
    if (unresolved) receipt.admitted = true
    // A stale running row may have been marked failed by startup cleanup.
    // Only the terminal receipt (or its original live owner) proves the outcome.
    const terminal = receipt.state === 'finished' ? receipt.run : localClaim?.run
    const recorded = terminal?.id === receipt.runId && terminal.taskId === receipt.taskId &&
      (!review || terminal.occurrenceId === receipt.occurrenceId) ? terminal : undefined
    const run: TaskRun = recorded ?? (!review && existing && existing.status !== 'running' ? existing : undefined) ?? {
      id: receipt.runId, taskId: receipt.taskId, taskName: task?.name ?? existing?.taskName ?? receipt.taskId,
      prompt: existing?.prompt ?? task?.prompt ?? '', startedAt: receipt.claimedAt, completedAt: new Date().toISOString(),
      scheduledFor: receipt.scheduledFor, occurrenceId: receipt.occurrenceId, status: 'failed',
      ...(review && { review: { ...review, outcome: unresolved ? 'uncertain' : 'failed' } as TaskReviewRun }),
      error: receipt.admitted === false ? 'Task admission was interrupted before delivery.'
        : 'Execution was interrupted. Delivery may have occurred; automatic replay was suppressed.',
      ...(existing?.sessionId ? { sessionId: existing.sessionId } : task?.execution?.kind === 'session' ? { sessionId: task.execution.targetSessionId } : {}),
    }
    assertHeld()
    if (receipt.state !== 'finished') await finishScheduledTaskReceipt(receipt, run, directory)
    if (review?.outcome === 'running') await this.cronService.settleReview(run)
    // Upsert under the log mutation queue: concurrent recovery must not append duplicates.
    await updateRun(run, target)
    // A claim interrupted before appendRun/updateLastFired must advance its original
    // revision. A known refusal only needs its failed history repaired.
    if (receipt.admitted !== false) {
      const recoveryAnchor = new Date(Math.max(Date.parse(receipt.claimedAt), Date.parse(receipt.scheduledFor))).toISOString()
      await this.cronService.updateLastFired(receipt.taskId, recoveryAnchor, { expectedRevision: receipt.taskRevision })
      if (task) await this.completeOneShot(task, run.completedAt, receipt.taskRevision)
    }
    assertHeld()
    await finishScheduledTaskReceipt(receipt, run, directory, true)
  }

  private assertTaskPreparationAvailable(generation: number): void {
    assertHeld()
    migrationMaintenance.assertAvailable()
    if (generation !== this.stopGeneration) throw new Error('Scheduler stopped')
  }

  private async executeTaskOnce(task: CronTask, generation: number, options: TaskExecutionOptions, leaseLoss: AbortSignal): Promise<TaskRun> {
    const runLogTarget = captureRunsFileMutationTarget()
    const manual = !options.automatic

    // Prevent concurrent executions of the same task
    const existing = this.runningTasks.get(task.id)
    if (existing) {
      console.log(
        `[CronScheduler] Task ${task.id} is already running (runId=${existing.runId}), skipping`,
      )
      return {
        id: existing.runId,
        taskId: task.id,
        taskName: task.name || task.prompt.slice(0, 60),
        startedAt: new Date(existing.startedAt).toISOString(),
        status: 'running',
        prompt: task.prompt,
      }
    }

    const runId = crypto.randomBytes(6).toString('hex')
    // Rearming can advance the anchor by 1 ms before the wall clock ticks.
    const anchor = isOneShot(task) ? task.scheduleAnchorAt ?? 0 : 0
    const startedMs = Math.max(Date.now(), anchor)
    const startedAt = new Date(startedMs).toISOString()
    const finishTiming = () => {
      const endMs = Math.max(Date.now(), startedMs)
      return { completedAt: new Date(endMs).toISOString(), durationMs: endMs - startedMs }
    }
    let workDir = task.folderPath || os.homedir()
    let additionalDirectories: string[] = []
    let directoryError: string | undefined
    let beforeAdmission = task
    let sessionId: string | undefined
    const releasePreparation = await acquireTaskPreparation()
    try {
      this.assertTaskPreparationAvailable(generation)
      try {
        try {
          workDir = (await readProjectDirectory({ kind: 'identity', path: path.resolve(workDir) })).directory
        } catch (error) {
          // Only a proven missing/non-directory legacy task target falls back.
          // A stalled or inaccessible target must never silently execute in HOME.
          if (!task.folderPath || !(error instanceof ProjectDirectoryIoError) ||
            (error.reason !== 'missing' && error.reason !== 'not-directory')) throw error
          console.warn(`[cron] task ${task.id}: folderPath "${task.folderPath}" is not a valid directory, falling back to homedir`)
          workDir = (await readProjectDirectory({ kind: 'identity', path: os.homedir() })).directory
        }
        const project = await new DesktopUiPreferencesService().getProjectDirectories(workDir)
        additionalDirectories = await validateProjectAdditionalDirectories(workDir, project.additionalDirectories)
      } catch (error) {
        directoryError = error instanceof Error ? error.message : String(error)
      }

      if (manual) {
        const current = await this.cronService.getTask(task.id)
        if (!current || current.revision !== (task.revision ?? 1)) throw ApiError.conflict('Task changed during preparation')
        // Another run can advance lastFiredAt without changing the revision.
        beforeAdmission = current
      }
      this.assertTaskPreparationAvailable(generation)
      // Only create a session when explicitly requested (manual "Run Now"),
      // not for automatic cron runs — avoids flooding the sidebar.
      if (options.createSession && !directoryError) {
        try {
          const result = await this.sessionService.createSession(
            workDir,
            undefined,
            'bypassPermissions',
          )
          sessionId = result.sessionId
          // Delete the placeholder JSONL file so the CLI can create it fresh
          // with actual content. Same pattern as conversationService.ts.
          await this.sessionService.deleteSessionFile(sessionId)
        } catch (error) {
          // Session creation repeats directory admission. Its scope validation
          // failures must not grant a CLI launch without a session instead.
          if (error instanceof ProjectDirectoryIoError || error instanceof ApiError) {
            directoryError = error.message
          }
          // Other optional history failures retain the legacy no-session path.
        }
      }
    } finally {
      releasePreparation()
    }
    this.assertTaskPreparationAvailable(generation)

    const run: TaskRun = {
      id: runId,
      taskId: task.id,
      taskName: task.name || task.prompt.slice(0, 60),
      startedAt,
      status: 'running',
      prompt: task.prompt,
      notificationPolicy: task.notificationPolicy,
      sessionId,
    }

    // Persist the "running" state
    await appendRun(run, runLogTarget)
    let admitted = false
    const failBeforeLaunch = async (error: unknown) => {
      if (admitted && !directoryError && (options.onStarted || isOneShot(task))) {
        await this.cronService.releaseUnstartedRun(beforeAdmission, startedAt).catch(cause => {
          console.error(`[CronScheduler] Cannot release unstarted task ${task.id}:`, cause)
        })
      }
      const failedRun: TaskRun = {
        ...run, status: 'failed', error: error instanceof Error ? error.message : String(error),
        ...finishTiming(),
      }
      await updateRun(failedRun, runLogTarget)
      if (options.onStarted && error instanceof ApiError && error.statusCode === 409) throw error
      return failedRun
    }
    let childEnv: Record<string, string | undefined> = {}
    try {
      this.assertTaskPreparationAvailable(generation)
      if (!manual) {
        const current = await this.cronService.getTask(task.id)
        if (!current || current.enabled === false || current.revision !== (task.revision ?? 1)) {
          throw ApiError.conflict('Task changed during preparation')
        }
        this.assertTaskPreparationAvailable(generation)
      }
      if (directoryError && options.onStarted) return failBeforeLaunch(directoryError)
      if (!directoryError) childEnv = await this.buildTaskChildEnv(workDir, task)
      this.assertTaskPreparationAvailable(generation)
      admitted = manual
        ? await this.cronService.admitManualRun(task, startedAt)
        : await this.cronService.admitScheduledRun(task, startedAt)
      if (!admitted) throw ApiError.conflict('Task changed before launch')
      this.assertTaskPreparationAvailable(generation)
    } catch (error) {
      return failBeforeLaunch(error)
    }
    if (directoryError) {
      const failedRun = await failBeforeLaunch(directoryError)
      if (task.notification?.enabled && task.notification.channels.length > 0 && shouldNotifyScheduledRun(task, failedRun)) {
        migrationMaintenance.track(sendTaskNotification(failedRun, task.notification)).catch((err) => {
          console.error(`[CronScheduler] Notification error for task ${task.id}:`, err)
        })
      }
      await this.completeOneShot(task, failedRun.completedAt)
      return failedRun
    }

    const inputPayload = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: task.prompt }],
      },
      parent_tool_use_id: null,
      session_id: sessionId || '',
    }) + '\n'

    const taskTimeoutMs = resolveCronTaskTimeoutMs()
    let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
    try {
      const cliArgs = buildCronCliArgs([
        '--print',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        ...(sessionId ? ['--session-id', sessionId] : []),
        ...additionalDirectories.flatMap(directory => ['--add-dir', directory]),
        ...this.getRuntimeArgs(task),
      ])
      if (!hahaOAuthService.syncDesktopOAuthEnv(childEnv)) {
        throw ApiError.conflict('Claude OAuth login changed before the scheduled launch')
      }
      assertHeld()
      proc = Bun.spawn(cliArgs, buildCronTaskSpawnOptions(workDir, childEnv))
    } catch (error) {
      return failBeforeLaunch(error)
    }

    const runningEntry = { proc, leaseLoss, startedAt: Date.now(), runId, resultReceived: false, resultSucceeded: false, migrationInterrupted: false }
    this.runningTasks.set(task.id, runningEntry)
    // A late renewal callback belongs only to this child. Keep tracking it
    // until exit even if the lease was lost during spawn.
    const killChild = () => {
      if (this.runningTasks.get(task.id) !== runningEntry) return
      try { proc.kill() } catch { /* already exited */ }
    }
    if (leaseLoss.aborted) killChild()
    else {
      leaseLoss.addEventListener('abort', killChild, { once: true })
      options.onStarted?.()
    }

    // Keep the control stream open until the terminal result so migration can
    // request a graceful stop even while this scheduled turn is running.
    try {
      if (!leaseLoss.aborted) proc.stdin.write(inputPayload)
    } catch {
      // If writing fails, the process may have already exited
    }

    // Set up a timeout
    const timeoutId = setTimeout(killChild, taskTimeoutMs)

    try {
      // Collect stdout
      const stdoutChunks: string[] = []
      let pendingLine = ''
      if (proc.stdout) {
        const reader = proc.stdout.getReader()
        const decoder = new TextDecoder()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const chunk = decoder.decode(value, { stream: true })
            stdoutChunks.push(chunk)
            pendingLine += chunk
            const lines = pendingLine.split('\n')
            pendingLine = lines.pop() ?? ''
            for (const line of lines) {
              try {
                const message = JSON.parse(line)
                if (message.type === 'result' && !message.parent_tool_use_id) {
                  runningEntry.resultReceived = true
                  runningEntry.resultSucceeded = message.is_error === false && (!message.subtype || message.subtype === 'success')
                  proc.stdin.end()
                }
              } catch {
                // Non-JSON diagnostic output does not affect the run.
              }
            }
          }
        } catch {
          // stream may be interrupted on kill
        }
      }

      // Wait for exit
      const exitCode = await proc.exited

      clearTimeout(timeoutId)
      this.runningTasks.delete(task.id)
      leaseLoss.throwIfAborted()

      const { completedAt, durationMs } = finishTiming()
      const rawOutput = stdoutChunks.join('')

      // Determine if this was a timeout
      const wasTimeout = durationMs >= taskTimeoutMs

      // Extract only meaningful AI text responses from raw NDJSON output.
      // The raw stream contains system/init messages, tool_use blocks, and
      // tool_result echoes that consume thousands of chars before any actual
      // AI answer appears. A naive .slice(0, 10_000) would lose the answer.
      const output = extractAssistantText(rawOutput)

      const completedRun: TaskRun = {
        ...run,
        completedAt,
        status: runningEntry.migrationInterrupted ? 'failed' : wasTimeout ? 'timeout' : exitCode === 0 ? 'completed' : 'failed',
        ...(runningEntry.migrationInterrupted ? { error: MIGRATION_INTERRUPTED } : {}),
        output: output.slice(0, 50_000), // cap after extraction
        exitCode,
        durationMs,
      }

      // Collect stderr for error field
      if (exitCode !== 0 && proc.stderr) {
        try {
          const stderrText = await new Response(proc.stderr).text()
          completedRun.error = stderrText.slice(0, 5_000)
        } catch {
          // ignore
        }
      }

      await this.persistScheduledSessionPermission(sessionId, workDir, additionalDirectories)
      await updateRun(completedRun, runLogTarget)

      leaseLoss.throwIfAborted()
      // Send IM notification if configured
      if (task.notification?.enabled && task.notification.channels.length > 0 && shouldNotifyScheduledRun(task, completedRun)) {
        migrationMaintenance.track(sendTaskNotification(completedRun, task.notification)).catch((err) => {
          console.error(`[CronScheduler] Notification error for task ${task.id}:`, err)
        })
      }

      if (!runningEntry.migrationInterrupted) await this.completeOneShot(task, completedAt)

      if (completedRun.status === 'completed' && runningEntry.resultSucceeded) powerActivityClock.completed(true)

      return completedRun
    } catch (err) {
      clearTimeout(timeoutId)
      this.runningTasks.delete(task.id)
      leaseLoss.throwIfAborted()

      const failedRun: TaskRun = {
        ...run,
        ...finishTiming(),
        status: 'failed',
        error: (err as Error).message,
      }

      await this.persistScheduledSessionPermission(sessionId, workDir, additionalDirectories)
      await updateRun(failedRun, runLogTarget)

      return failedRun
    } finally {
      leaseLoss.removeEventListener('abort', killChild)
    }
  }

  private async persistScheduledSessionPermission(
    sessionId: string | undefined,
    workDir: string,
    additionalDirectories: string[],
  ): Promise<void> {
    if (!sessionId) return
    await this.sessionService.appendSessionMetadata(sessionId, {
      workDir,
      permissionMode: 'bypassPermissions',
      additionalDirectories,
    }).catch(() => {
      // The task result is still valid even if session metadata refresh fails.
    })
  }

  private getRuntimeArgs(task: CronTask): string[] {
    const model = task.model?.trim()
    return [
      ...(model ? ['--model', model] : []),
      '--dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
    ]
  }

  private async buildTaskChildEnv(
    workDir: string,
    task: CronTask,
  ): Promise<Record<string, string | undefined>> {
    const cleanEnv = await getProcessEnvWithTerminalShellEnvironment()
    delete cleanEnv.CLAUDE_CODE_OAUTH_TOKEN
    delete cleanEnv.CLAUDE_CODE_ACCOUNT_UUID
    delete cleanEnv.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    deleteEnvWithLegacy(cleanEnv, 'AGENT_TEAMS_ENABLED')

    if (this.shouldStripInheritedProviderEnv(task.providerId)) {
      for (const key of Object.keys(cleanEnv)) {
        if (isProviderManagedEnvVar(key)) {
          delete cleanEnv[key]
        }
      }
    }

    const explicitProviderEnv =
      typeof task.providerId === 'string'
        ? await this.providerService.getProviderRuntimeEnv(task.providerId)
        : null
    // The provider's own proxy override (direct / manual) wins over the global setting, the same
    // way an interactive session resolves it.
    const explicitProvider =
      typeof task.providerId === 'string'
        ? await this.providerService.getProvider(task.providerId).catch(() => null)
        : null
    if (explicitProviderEnv && task.model?.trim()) {
      explicitProviderEnv.ANTHROPIC_MODEL = task.model.trim()
    }
    const attributionHeaderEnv = attributionHeaderEnvForModel(
      task.model?.trim() ||
        explicitProviderEnv?.ANTHROPIC_MODEL ||
        cleanEnv.ANTHROPIC_MODEL,
    )
    const networkEnv = buildNetworkEnvironment(
      resolveProviderNetworkSettings(
        await loadNetworkSettings(),
        explicitProvider?.proxy,
      ),
      cleanEnv,
    )
    const agentTeamsEnabled = await new SettingsService().getAgentTeamsEnabled()
    const officialOAuthEnv = this.shouldMarkManagedOAuth(task.providerId)
      ? await hahaOAuthService.prepareDesktopOAuthEnv(cleanEnv)
      : undefined

    return {
      ...cleanEnv,
      CLAUDE_CODE_ENABLE_TASKS: '1',
      ECHOFLOW_AGENT_TEAMS_ENABLED: agentTeamsEnabled ? '1' : '0',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
      CALLER_DIR: workDir,
      PWD: workDir,
      ECHOFLOW_SKIP_DOTENV: '1',
      ...(explicitProviderEnv
        ? {
            CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
            CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
          }
        : {}),
      ...(explicitProviderEnv ?? {}),
      ...officialOAuthEnv,
      ...networkEnv,
      ...attributionHeaderEnv,
    }
  }

  private getConfigDir(): string {
    return getEchoFlowConfigDir()
  }

  private shouldStripInheritedProviderEnv(providerId?: string | null): boolean {
    if (providerId !== undefined) {
      return true
    }

    const internalDir = getEchoFlowInternalDir(this.getConfigDir())
    if (existsSync(path.join(internalDir, 'providers.json'))) {
      return true
    }

    try {
      const raw = readFileSync(path.join(internalDir, 'settings.json'), 'utf-8')
      const parsed = JSON.parse(raw) as { env?: Record<string, string> }
      const env = parsed.env ?? {}
      return Object.entries(env).some(
        ([key, value]) =>
          isProviderManagedEnvVar(key) &&
          typeof value === 'string' &&
          value.trim().length > 0,
      )
    } catch {
      return false
    }
  }

  private shouldMarkManagedOAuth(providerId?: string | null): boolean {
    if (providerId === null) {
      return true
    }
    if (typeof providerId === 'string') {
      return false
    }

    try {
      const raw = readFileSync(
        path.join(getEchoFlowInternalDir(this.getConfigDir()), 'settings.json'),
        'utf-8',
      )
      const parsed = JSON.parse(raw) as { env?: Record<string, string> }
      const env = parsed.env ?? {}
      const hasProviderEnv = [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
      ].some(
        (key) =>
          typeof env[key] === 'string' && env[key]!.trim().length > 0,
      )
      return !hasProviderEnv
    } catch {
      return true
    }
  }

  // ─── Cleanup ───────────────────────────────────────────────────────────────

  /**
   * Mark stale "running" entries as "failed" on startup.
   * These are leftover from previous process instances that crashed or were
   * killed before they could update the run log.
   */
  private async cleanupStaleRuns(): Promise<void> {
    const target = captureRunsFileMutationTarget()
    const now = Date.now()
    const taskTimeoutMs = resolveCronTaskTimeoutMs()

    await mutateRunsFile(target, data => {
      let changed = false
      for (const run of data.runs) {
        if (run.status !== 'running') continue
        const startedAt = new Date(run.startedAt).getTime()
        // If "running" for longer than the task timeout + 1-minute buffer,
        // the owning process is certainly dead.
        if (now - startedAt > taskTimeoutMs + 60_000) {
          run.status = 'failed'
          run.error = 'Process terminated before task could complete'
          run.completedAt = new Date().toISOString()
          run.durationMs = now - startedAt
          changed = true
          console.log(
            `[CronScheduler] Cleaned up stale run ${run.id} for task ${run.taskId}`,
          )
        }
      }
      return changed
    })
  }

  // ─── Query helpers ─────────────────────────────────────────────────────────

  /** Get execution history for a specific task. */
  async getTaskRuns(taskId: string): Promise<TaskRun[]> {
    const sourcePath = getLogFilePath()
    const mode = resolveLocalIndexMode().mode
    if (mode === 'off' || mode === 'shadow') {
      if (mode === 'off') deactivateScheduledRunReadModel(sourcePath)
      const source = await readRunsFilePageSource(sourcePath)
      const canonical = paginateScheduledRunRecords(
        source.data.runs,
        { taskId, limit: 2_147_483_647 },
        source.cursorRevision,
      ).runs as TaskRun[]
      if (mode === 'shadow') {
        await compareScheduledRunPageInShadow(
          sourcePath,
          source,
          { taskId },
          'getTaskRuns',
        )
      }
      return canonical
    }
    const projected = await readScheduledRunPage(sourcePath, {
      taskId,
      limit: 2_147_483_647,
    })
    if (projected) return projected.runs as TaskRun[]
    const data = await readRunsFile(sourcePath)
    return data.runs
      .filter((r) => r.taskId === taskId)
      .sort(
        (a, b) =>
          new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      )
  }

  /** Get recent runs across all tasks. */
  async getRecentRuns(limit = 50): Promise<TaskRun[]> {
    const sourcePath = getLogFilePath()
    const mode = resolveLocalIndexMode().mode
    if (mode === 'off' || mode === 'shadow') {
      if (mode === 'off') deactivateScheduledRunReadModel(sourcePath)
      const source = await readRunsFilePageSource(sourcePath)
      const canonical = paginateScheduledRunRecords(
        source.data.runs,
        { limit },
        source.cursorRevision,
      ).runs as TaskRun[]
      if (mode === 'shadow') {
        await compareScheduledRunPageInShadow(
          sourcePath,
          source,
          {},
          'getRecentRuns',
        )
      }
      return canonical
    }
    const projected = await readScheduledRunPage(sourcePath, { limit })
    if (projected) return projected.runs as TaskRun[]
    const data = await readRunsFile(sourcePath)
    return data.runs
      .sort(
        (a, b) =>
          new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      )
      .slice(0, limit)
  }

  async getRunsPage(options: ScheduledRunPageOptions = {}): Promise<ScheduledRunPageResult> {
    const sourcePath = getLogFilePath()
    const mode = resolveLocalIndexMode().mode
    if (mode === 'off' || mode === 'shadow') {
      if (mode === 'off') deactivateScheduledRunReadModel(sourcePath)
      const source = await readRunsFilePageSource(sourcePath)
      const canonical = paginateScheduledRunRecords(
        source.data.runs,
        options,
        source.cursorRevision,
      ) as ScheduledRunPageResult
      if (mode === 'shadow') {
        await compareScheduledRunPageInShadow(
          sourcePath,
          source,
          options,
          'getRunsPage',
        )
      }
      return canonical
    }
    const projected = await readScheduledRunPage(sourcePath, options)
    if (projected) return projected as {
      runs: Array<TaskRun | ScheduledRunSummary>
      nextCursor?: string
      revision: number
      revisionToken: string
      reset?: boolean
    }

    const source = await readRunsFilePageSource(sourcePath)
    return paginateScheduledRunRecords(
      source.data.runs,
      options,
      source.cursorRevision,
    ) as {
      runs: Array<TaskRun | ScheduledRunSummary>
      nextCursor?: string
      revisionToken?: string
      reset?: boolean
    }
  }

  async getRunDetail(runId: string): Promise<TaskRun | null> {
    const sourcePath = getLogFilePath()
    const mode = resolveLocalIndexMode().mode
    if (mode === 'off') deactivateScheduledRunReadModel(sourcePath)
    const data = await readRunsFile(sourcePath)
    return data.runs.find(run => run.id === runId) ?? null
  }
}

// ─── Singleton export ──────────────────────────────────────────────────────────

export const cronScheduler = new CronScheduler()
