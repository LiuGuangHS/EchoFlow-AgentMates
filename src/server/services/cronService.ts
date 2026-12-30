/**
 * CronService — 管理定时任务的增删改查
 *
 * 任务持久化到产品数据目录中的 scheduled_tasks.json。
 * 文件格式: { "tasks": [ CronTask, ... ] }
 */

import { isDeepStrictEqual } from 'node:util'
import {
  readScheduledTaskSnapshot,
  withScheduledTaskFileLock,
  writeScheduledTaskSnapshot,
  type ScheduledTaskSnapshot,
} from './scheduledTaskFileLock.js'
import * as path from 'path'
import { getEchoFlowConfigDir } from './echoFlowConfigRoot.js'
import * as crypto from 'crypto'
import { ApiError } from '../middleware/errorHandler.js'
import type { TaskExecution, TaskReview, TaskReviewState } from '../../shared/taskSchedule.js'
import { parseCronExpression } from '../../utils/cron.js'
import type { TaskRun } from './cronScheduler.js'
import { sameReviewScope, validateScheduledReview } from './scheduledReview.js'
import { withScheduledTaskExecution } from './scheduledTaskExecution.js'
import { scheduledTaskReceiptsDir } from './scheduledTaskReceipts.js'
import { nextScheduledTime, sameHostCron, validateTaskSchedule, type TaskSchedule } from './scheduledTaskSchedule.js'

export type TaskNotificationConfig = {
  enabled: boolean
  channels: ('desktop' | 'telegram' | 'feishu')[]
}

export type CronTask = {
  id: string
  revision?: number
  completedAt?: string
  scheduleAnchorAt?: number
  sourceSessionId?: string
  execution?: TaskExecution
  review?: TaskReview | null
  reviewState?: TaskReviewState
  schedule?: TaskSchedule
  notificationPolicy?: 'important' | 'all' | 'failed' | 'none'
  nextRunAt?: number
  readonly deferredReason?: 'session_busy'
  scheduleState?: 'active' | 'paused' | 'completed'
  name?: string
  description?: string
  cron: string // 5-field cron expression
  prompt: string
  createdAt: number // epoch ms
  lastFiredAt?: string // ISO timestamp of last execution
  enabled?: boolean // allow disabling without deleting (default true)
  recurring?: boolean
  permanent?: boolean
  permissionMode?: string
  model?: string
  providerId?: string | null
  folderPath?: string
  useWorktree?: boolean
  notification?: TaskNotificationConfig
}

type TaskSnapshot = CronTask & { cronRunsOnce?: true }

// Only an automatic scan can record a busy occurrence. An old editor can
// preserve unknown fields, so the stored observation identifies its revision.
type StoredCronTask = CronTask & {
  deferredScheduledFor?: {
    at: number
    revision: number
    targetSessionId: string
    cron: string
    scheduleKind?: TaskSchedule['kind']
  }
}

type TasksFile = {
  schemaVersion?: number
  tasks: StoredCronTask[]
  creations?: Record<string, { input: string; taskId: string }>
  [key: string]: unknown
}

export type CreateCronTaskInput = Omit<CronTask, 'id' | 'createdAt' | 'cron' | 'reviewState' | 'deferredReason'> & { cron?: string }
type ReviewAdmission = Pick<TaskRun, 'id' | 'occurrenceId' | 'review'>

const TASKS_FILE_WRITE_ATTEMPTS = 2

// An editor can echo a full snapshot. The host computes these fields for
// each read, and only the scheduler can persist an observed wait.
const resetScheduleProjection = {
  cronRunsOnce: undefined,
  nextRunAt: undefined,
  scheduleState: undefined,
  deferredReason: undefined,
  deferredScheduledFor: undefined,
}

function sameOnceInstant(a?: TaskSchedule, b?: TaskSchedule): boolean {
  return a?.kind === 'once' && b?.kind === 'once' && Date.parse(a.runAt) === Date.parse(b.runAt)
}

function sameCronMirror(saved: string, submitted: string): boolean {
  if (saved === submitted) return true
  if (typeof saved !== 'string' || typeof submitted !== 'string') return false
  const fields = parseCronExpression(submitted)
  return fields !== null && isDeepStrictEqual(fields, parseCronExpression(saved))
}

export function isOneShot(task: CronTask): boolean {
  return task.schedule?.kind === 'once' || !task.recurring
}

export function hasFiredSinceAnchor(task: CronTask): boolean {
  return !!task.lastFiredAt && Date.parse(task.lastFiredAt) >= (task.scheduleAnchorAt ?? task.createdAt)
}

function waitingTime(task: StoredCronTask, next: number | null): number | undefined {
  const wait = task.deferredScheduledFor
  if (!wait || task.enabled === false || task.reviewState?.blocked || task.reviewState?.pending ||
      task.execution?.kind !== 'session' || (isOneShot(task) && hasFiredSinceAnchor(task)) ||
      wait.targetSessionId !== task.execution.targetSessionId || wait.revision !== (task.revision ?? 1) ||
      wait.cron !== task.cron || wait.scheduleKind !== task.schedule?.kind) return
  const { at } = wait
  if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime()) || (task.lastFiredAt && Date.parse(task.lastFiredAt) >= at)) return
  // Structured schedules already determine their next instant, down to the millisecond.
  if (task.schedule) return next === at ? at : undefined
  if (at % 60_000 !== 0 || at + 60_000 <= (task.scheduleAnchorAt ?? task.createdAt)) return
  return at
}

function recordWait(task: StoredCronTask, at: number): void {
  if (task.execution?.kind !== 'session') return
  task.deferredScheduledFor = {
    at, revision: task.revision ?? 1, targetSessionId: task.execution.targetSessionId,
    cron: task.cron, scheduleKind: task.schedule?.kind,
  }
}

export function matchesScheduledTaskSnapshot(current: CronTask, observed: CronTask): boolean {
  if (current.enabled === false || (current.revision ?? 1) !== (observed.revision ?? 1) ||
      current.lastFiredAt !== observed.lastFiredAt) return false
  if (observed.execution?.kind !== 'session') return true
  return current.createdAt === observed.createdAt && current.scheduleAnchorAt === observed.scheduleAnchorAt &&
    current.cron === observed.cron && isDeepStrictEqual(current.schedule, observed.schedule) &&
    current.execution?.kind === 'session' && current.execution.targetSessionId === observed.execution.targetSessionId
}

function resetReviewProgress(state?: TaskReviewState): TaskReviewState | undefined {
  if (!state) return
  const remaining = { ...state }
  delete remaining.cursor
  delete remaining.firstCommit
  delete remaining.pending
  delete remaining.blocked
  return Object.keys(remaining).length ? remaining : undefined
}

function canCompleteSchedule(current: CronTask, expected: CronTask): boolean {
  if (current.createdAt !== expected.createdAt || current.scheduleAnchorAt !== expected.scheduleAnchorAt) return false
  if (sameOnceInstant(current.schedule, expected.schedule)) {
    // A pause after admission cannot undo a delivery. A manual run started
    // while already paused must leave the original pause intact.
    return expected.enabled !== false && (current.enabled !== false || (!!current.lastFiredAt && !current.completedAt))
  }
  return current.enabled !== false && current.cron === expected.cron &&
    !!current.recurring === !!expected.recurring && JSON.stringify(current.schedule) === JSON.stringify(expected.schedule)
}

export class CronService {
  /** 任务文件路径 */
  private getTasksFilePath(): string {
    const configDir = getEchoFlowConfigDir()
    return path.join(configDir, 'scheduled_tasks.json')
  }

  // ---------------------------------------------------------------------------
  // 公开方法
  // ---------------------------------------------------------------------------

  /** 获取所有任务 */
  async listTasks(): Promise<TaskSnapshot[]> {
    const { data } = await this.readTasksFile()
    return data.tasks.map(task => this.snapshot(task))
  }

  /** 创建新任务 */
  async createTask(
    task: CreateCronTaskInput,
    options?: { sourceSessionId?: string; requestId?: string },
  ): Promise<TaskSnapshot> {
    if ((!task.cron && !task.schedule) || !task.prompt) {
      throw ApiError.badRequest('Fields "cron" and "prompt" are required')
    }

    this.validateTask(task)
    if ('reviewState' in task) throw ApiError.badRequest('Review progress is server-managed')
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const { data } = snapshot
      const creationKey = options?.requestId ? `${options.sourceSessionId ?? task.sourceSessionId ?? ''}:${options.requestId}` : undefined
      // JSON drops named properties on arrays, which would lose the receipt on restart.
      if (creationKey && data.creations !== undefined &&
          (!data.creations || typeof data.creations !== 'object' || Array.isArray(data.creations))) {
        throw ApiError.internal('Invalid scheduled task creation receipts')
      }
      const input = JSON.stringify(task)
      const previous = creationKey ? data.creations?.[creationKey] : undefined
      if (previous !== undefined) {
        if (!previous || typeof previous.input !== 'string' || typeof previous.taskId !== 'string') {
          throw ApiError.internal('Invalid scheduled task creation receipt')
        }
        if (previous.input !== input) throw ApiError.conflict('Request ID was already used with different task input')
        const existing = data.tasks.find(item => item.id === previous.taskId)
        if (!existing) throw ApiError.conflict('The task created by this request was deleted')
        return this.snapshot(existing)
      }
      if (task.schedule?.kind === 'once' && Date.parse(task.schedule.runAt) <= Date.now()) throw ApiError.badRequest('One-time task must be scheduled in the future')
      const newTask: StoredCronTask = {
        ...task,
        ...resetScheduleProjection,
        cron: task.schedule?.kind === 'cron' ? task.schedule.expression : task.cron ?? '',
        ...(task.execution ? {} : { permissionMode: 'bypassPermissions' }),
        sourceSessionId: options?.sourceSessionId ?? task.sourceSessionId,
        recurring: task.schedule ? task.schedule.kind === 'cron' : task.recurring,
        revision: 1,
        id: crypto.randomBytes(4).toString('hex'),
        createdAt: Date.now(),
      }
      data.tasks.push(newTask)
      if (creationKey) (data.creations ??= {})[creationKey] = { input, taskId: newTask.id }
      await this.writeTasksFile(snapshot)
      return this.snapshot(newTask)
    })
  }

  /** 更新已有任务 */
  async updateTask(id: string, updates: Partial<CronTask>, options?: {
    expectedRevision?: number
    expectedSchedule?: CronTask
    reviewResetRunId?: string
  }): Promise<TaskSnapshot> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const { data } = snapshot
      const index = data.tasks.findIndex((t) => t.id === id)
      if (index === -1) {
        throw ApiError.notFound(`Task not found: ${id}`)
      }

      if (options?.expectedRevision !== undefined && options.expectedRevision !== (data.tasks[index].revision ?? 1)) throw ApiError.conflict('Task was changed; reload before updating')
      // A rename may race completion. Only retire the schedule that actually ran.
      const expected = options?.expectedSchedule
      const current = data.tasks[index]
      if (expected && !canCompleteSchedule(current, expected)) {
        throw ApiError.conflict('Task schedule changed before completion')
      }
      // 不允许修改 id 和 createdAt
      const { id: _id, createdAt: _ca, revision: _revision, reviewState: _reviewState, ...safeUpdates } = updates
      if (safeUpdates.review === undefined) delete safeUpdates.review
      else if (safeUpdates.review && current.review) {
        safeUpdates.review = { ...current.review, ...safeUpdates.review, startAfter: safeUpdates.review.startAfter }
      }
      if (current.schedule && safeUpdates.schedule === undefined) {
        // Older forms echo normalized cron text on rename. Keep the saved
        // mirrors, including historical discrepancies, until an explicit replan.
        const { cron, recurring } = safeUpdates
        if ((cron !== undefined && !sameCronMirror(current.cron, cron)) ||
            (recurring !== undefined && recurring !== !!current.recurring)) {
          throw ApiError.badRequest('Provide "schedule" to change cron or recurring on a structured task')
        }
        delete safeUpdates.schedule
        delete safeUpdates.cron
        delete safeUpdates.recurring
      }
      // Strict clients send only known fields. Preserve extensions while
      // removing the previous variant's timing and session target.
      if (safeUpdates.schedule && current.schedule) {
        const saved: Record<string, unknown> = { ...current.schedule }
        delete saved.expression
        delete saved.runAt
        safeUpdates.schedule = { ...saved, ...safeUpdates.schedule }
      }
      if (safeUpdates.execution && current.execution) {
        const saved: Record<string, unknown> = { ...current.execution }
        delete saved.targetSessionId
        safeUpdates.execution = { ...saved, ...safeUpdates.execution }
      }
      if (safeUpdates.notification && current.notification) {
        safeUpdates.notification = { ...current.notification, ...safeUpdates.notification }
      }
      const candidate = { ...current, ...safeUpdates }
      this.validateTask(candidate)
      const reset = options?.reviewResetRunId
      const blocked = current.reviewState?.blocked
      const changeReview = !await sameReviewScope(current, candidate)
      if (reset !== undefined && (!options?.expectedRevision || !blocked || reset !== blocked.runId)) {
        throw ApiError.conflict('Review changed before confirmation')
      }
      if (changeReview && (current.reviewState?.pending || (blocked && !reset))) {
        throw ApiError.conflict('Resolve the pending review before changing its range')
      }
      const schedule = updates.schedule ?? current.schedule
      // An older editor may echo an equivalent host-local expression on rename.
      if (!schedule && !current.recurring && safeUpdates.cron !== undefined &&
          sameHostCron(current.cron, safeUpdates.cron)) delete safeUpdates.cron
      const newSchedule = !!updates.schedule && !sameOnceInstant(current.schedule, updates.schedule)
      const resume = updates.enabled === true && current.enabled === false
      if (resume && !newSchedule && schedule?.kind === 'once' && current.completedAt) {
        throw ApiError.badRequest('Choose a new schedule before enabling a completed one-time task')
      }
      if ((newSchedule || updates.enabled === true) && schedule?.kind === 'once' && Date.parse(schedule.runAt) <= Date.now()) {
        throw ApiError.badRequest('One-time task must be scheduled in the future')
      }
      // A legacy cron edit has no schedule object to advance its one-shot anchor.
      const rearmLegacy = !current.schedule && !(safeUpdates.recurring ?? current.recurring)
        && (current.recurring || (safeUpdates.cron !== undefined && safeUpdates.cron !== current.cron))
      // A pending one-shot already has an anchor, possibly 1 ms ahead of the
      // wall clock after a replan. Moving it on resume can fence out completion.
      const resumeClaimedOnce = resume && !newSchedule && current.schedule?.kind === 'once' && hasFiredSinceAnchor(current)
      const rearm = newSchedule || rearmLegacy || resumeClaimedOnce || (resume && schedule?.kind !== 'once')
      data.tasks[index] = {
        ...data.tasks[index],
        ...safeUpdates,
        ...resetScheduleProjection,
        ...(changeReview || reset ? { reviewState: candidate.review ? resetReviewProgress(current.reviewState) : undefined } : {}),
        ...((safeUpdates.execution ?? data.tasks[index].execution) ? {} : { permissionMode: 'bypassPermissions' }),
        ...(safeUpdates.schedule ? { cron: safeUpdates.schedule.kind === 'cron' ? safeUpdates.schedule.expression : '', recurring: safeUpdates.schedule.kind === 'cron' } : {}),
        ...(rearm ? { completedAt: undefined, scheduleAnchorAt: Math.max(Date.now(), current.lastFiredAt ? Date.parse(current.lastFiredAt) + 1 : 0) } : {}),
        revision: (data.tasks[index].revision ?? 1) + 1,
      }
      const save = () => this.writeTasksFile(snapshot, expected !== undefined)
      if (resumeClaimedOnce) {
        // A paused task may also have a previous manual run. Only an in-flight
        // owner should block resume here. The task lease fails fast if busy.
        await withScheduledTaskExecution(scheduledTaskReceiptsDir(), { id }, save)
      } else {
        await save()
      }
      return this.snapshot(data.tasks[index])
    })
  }

  /** 删除任务 */
  async deleteTask(id: string, options?: { expectedRevision?: number }): Promise<void> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const { data } = snapshot
      const index = data.tasks.findIndex((t) => t.id === id)
      if (index === -1) {
        throw ApiError.notFound(`Task not found: ${id}`)
      }
      if (options?.expectedRevision !== undefined && options.expectedRevision !== (data.tasks[index].revision ?? 1)) throw ApiError.conflict('Task was changed; reload before deleting')
      data.tasks.splice(index, 1)
      await this.writeTasksFile(snapshot)
    })
  }

  // Waiting does not consume a run or invalidate a user's confirmed revision.
  async deferSessionRun(observed: CronTask, at: number, active: () => boolean): Promise<void> {
    if (observed.execution?.kind !== 'session' || observed.deferredReason || !active()) return
    await withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const current = snapshot.data.tasks.find(task => task.id === observed.id)
      if (!active() || !current || current.reviewState?.pending || current.reviewState?.blocked ||
          !matchesScheduledTaskSnapshot(current, observed)) return
      const latest = this.snapshot(current)
      if (current.schedule && latest.nextRunAt !== at) return
      if (latest.deferredReason && (latest.nextRunAt ?? Infinity) <= at) return
      recordWait(current, at)
      await this.writeTasksFile(snapshot)
    })
  }

  /** 更新任务的最后执行时间 */
  async updateLastFired(taskId: string, timestamp: string, options?: { expectedRevision?: number }): Promise<void> {
    await this.recordLastFired(taskId, timestamp, options?.expectedRevision)
  }

  // Unlike recovery, launches need a positive decision from the task-file mutation queue.
  admitManualRun(task: CronTask, timestamp: string, run?: ReviewAdmission): Promise<boolean> {
    return this.recordLastFired(task.id, timestamp, task.revision ?? 1, 'manual', run)
  }

  admitScheduledRun(task: CronTask, timestamp: string, run?: ReviewAdmission): Promise<boolean> {
    return this.recordLastFired(task.id, timestamp, task.revision ?? 1, task, run)
  }

  private recordLastFired(taskId: string, timestamp: string, expectedRevision?: number, admission?: CronTask | 'manual', run?: ReviewAdmission): Promise<boolean> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const { data } = snapshot
      const task = data.tasks.find(t => t.id === taskId)
      if (!task || (expectedRevision !== undefined && expectedRevision !== (task.revision ?? 1))) return false
      // Another scheduler can advance the same revision during asynchronous preparation.
      if (admission && admission !== 'manual' && !matchesScheduledTaskSnapshot(task, admission)) return false
      // Persist the exact in-flight range in the same write as admission. A new
      // occurrence cannot race crash recovery, even if its receipt is damaged.
      const review = run?.review
      if (review && run) {
        if (!task.review || !run.occurrenceId || task.reviewState?.blocked || task.reviewState?.pending) return false
        // A recovered pre-admission failure owns the occurrence and its first
        // SHA, but there is no in-flight delivery to settle.
        if (review.outcome === 'running' || (review.outcome === 'failed' && review.range)) {
          const range = review.range
          if (!range || range.branch !== task.review.branch) return false
          const state = task.reviewState ??= {}
          if (!state.cursor && !task.review.startAfter) state.firstCommit ??= range.head
          if (review.outcome === 'running') state.pending = { runId: run.id, occurrenceId: run.occurrenceId, range }
        } else if (review.outcome === 'diverged') {
          const state = task.reviewState ??= {}
          state.blocked = { runId: run.id, reason: 'diverged' }
        }
      }
      // Recovery may race a later occurrence; an older receipt must not rewind it.
      const wait = task.deferredScheduledFor
      const consumeWait = wait && (admission || wait.at <= Date.parse(timestamp))
      if (consumeWait) delete task.deferredScheduledFor
      if (!task.lastFiredAt || Date.parse(task.lastFiredAt) < Date.parse(timestamp)) task.lastFiredAt = timestamp
      else if (!review && !consumeWait) return true
      await this.writeTasksFile(snapshot)
      return true
    })
  }

  // There may be no pending run to settle, e.g. a damaged exclusive claim.
  // Fence the same snapshot without consuming a future one-shot.
  async blockReview(task: CronTask, runId: string, reason: 'uncertain' | 'diverged'): Promise<boolean> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const current = snapshot.data.tasks.find(item => item.id === task.id)
      if (!current?.review || current.createdAt !== task.createdAt || current.revision !== task.revision ||
          current.lastFiredAt !== task.lastFiredAt || current.reviewState?.pending || current.reviewState?.blocked) return false
      const state = current.reviewState ??= {}
      state.blocked = { runId, reason }
      await this.writeTasksFile(snapshot)
      return true
    })
  }

  // A rename or pause may change revision after dispatch. Only the matching
  // pending range can be settled, so an old receipt cannot rewind a newer run.
  async settleReview(run: Pick<TaskRun, 'taskId' | 'id' | 'occurrenceId' | 'status' | 'review'>): Promise<void> {
    await withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const task = snapshot.data.tasks.find(item => item.id === run.taskId)
      const state = task?.reviewState
      const pending = state?.pending
      if (!state || !pending || pending.runId !== run.id || pending.occurrenceId !== run.occurrenceId) return
      const review = run.review
      const sameRange = isDeepStrictEqual(pending.range, review?.range)
      if (sameRange && run.status === 'completed' && review?.outcome === 'reviewed') {
        state.cursor = pending.range.head
        delete state.firstCommit
      } else if (!sameRange || review?.outcome !== 'failed' || !['failed', 'timeout'].includes(run.status)) {
        state.blocked = { runId: run.id, reason: 'uncertain' }
      }
      delete state.pending
      await this.writeTasksFile(snapshot)
    })
  }

  // Only the execution owner can undo its own pre-spawn admission. This is
  // bookkeeping, so it must not invalidate the user's confirmed task revision.
  async releaseUnstartedRun(task: CronTask, startedAt: string): Promise<void> {
    await withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const snapshot = await this.readTasksFile(file)
      const { data } = snapshot
      const current = data.tasks.find(item => item.id === task.id)
      if (!current || current.createdAt !== task.createdAt || current.lastFiredAt !== startedAt ||
          (current.revision ?? 1) !== (task.revision ?? 1)) return
      current.lastFiredAt = task.lastFiredAt
      if (task.deferredReason === 'session_busy' && task.nextRunAt !== undefined) recordWait(current, task.nextRunAt)
      await this.writeTasksFile(snapshot)
    })
  }

  async getTask(id: string): Promise<TaskSnapshot | undefined> {
    return (await this.listTasks()).find(task => task.id === id)
  }

  private validateTask(task: CreateCronTaskInput): void {
    if (typeof task.prompt !== 'string' || !task.prompt.trim()) throw ApiError.badRequest('Task prompt is required')
    if (task.schedule) validateTaskSchedule(task.schedule)
    else if (typeof task.cron !== 'string' || !parseCronExpression(task.cron)) throw ApiError.badRequest('Invalid 5-field cron expression')
    if (task.execution && (task.execution.kind !== 'new-session' && (task.execution.kind !== 'session' || typeof task.execution.targetSessionId !== 'string' || !task.execution.targetSessionId.trim()))) throw ApiError.badRequest('Invalid task execution target')
    validateScheduledReview(task)
    if (task.notificationPolicy !== undefined && !['important', 'all', 'failed', 'none'].includes(task.notificationPolicy)) throw ApiError.badRequest('Invalid notification policy')
  }

  private snapshot(task: StoredCronTask): TaskSnapshot {
    const { deferredScheduledFor: _wait, deferredReason: _reason, ...visible } = task
    const oneShot = isOneShot(task)
    const next = task.enabled !== false && !task.reviewState?.blocked && task.schedule && !(oneShot && hasFiredSinceAnchor(task))
      ? nextScheduledTime(task.schedule, Math.max(task.scheduleAnchorAt ?? task.createdAt, task.lastFiredAt ? Date.parse(task.lastFiredAt) : 0))
      : null
    const waiting = waitingTime(task, next)
    return {
      ...visible, revision: task.revision ?? 1,
      cronRunsOnce: oneShot && task.schedule?.kind !== 'once' ? true : undefined,
      ...(task.execution ? {} : { permissionMode: 'bypassPermissions' }),
      nextRunAt: next ?? waiting,
      ...(waiting !== undefined && { deferredReason: 'session_busy' as const }),
      scheduleState: task.enabled === false ? (task.schedule?.kind === 'once' && task.completedAt ? 'completed' : 'paused')
        : task.reviewState?.blocked ? 'paused' : 'active',
    }
  }

  // ---------------------------------------------------------------------------
  // 内部: 文件读写
  // ---------------------------------------------------------------------------

  /**
   * 读取任务 JSON 文件。文件不存在、或内容为空（空白 / 全 NUL，见 isBlankFileContent）
   * 时返回空列表；带 UTF-8 BOM 的文件（PowerShell 5.x 默认写入）照常解析。
   * 有实际内容却无法解析时仍然抛错：此时文件可能还能人工恢复，绝不能让后续写入悄悄覆盖它。
   */
  private async readTasksFile(file = this.getTasksFilePath()) {
    try {
      const snapshot = await readScheduledTaskSnapshot(file)
      return { ...snapshot, data: snapshot.data as TasksFile }
    } catch (err: unknown) {
      throw ApiError.internal(
        `Failed to read scheduled tasks: ${(err as Error).message}`,
      )
    }
  }

  /** 原子写入任务 JSON 文件 */
  private async writeTasksFile(snapshot: ScheduledTaskSnapshot, completingSchedule = false): Promise<void> {
    try {
      await writeScheduledTaskSnapshot(snapshot, TASKS_FILE_WRITE_ATTEMPTS)
    } catch (error) {
      // The scheduler retires a receipt on a schedule-level 409. A file-wide
      // conflict can be an unrelated edit, so keep completion pending for recovery.
      if (error instanceof ApiError && !completingSchedule) throw error
      throw ApiError.internal(`Failed to write scheduled tasks: ${(error as Error).message}`)
    }
  }
}
