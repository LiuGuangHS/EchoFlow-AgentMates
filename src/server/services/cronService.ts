/**
 * CronService — 管理定时任务的增删改查
 *
 * 任务持久化到产品数据目录中的 scheduled_tasks.json。
 * 文件格式: { "tasks": [ CronTask, ... ] }
 */

import * as fs from 'fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { replaceLockedFile } from '../../utils/lockfile.js'
import { withScheduledTaskFileLock } from './scheduledTaskFileLock.js'
import * as path from 'path'
import { getEchoFlowConfigDir } from './echoFlowConfigRoot.js'
import * as crypto from 'crypto'
import { decodeJsonText } from '../../utils/jsonRead.js'
import { ApiError } from '../middleware/errorHandler.js'
import { isBlankFileContent } from './blankFileContent.js'
import { parseCronExpression } from '../../utils/cron.js'
import { withScheduledTaskExecution } from './scheduledTaskExecution.js'
import { migrateScheduledTasks } from './scheduledTaskMigrations.js'
import { scheduledTaskReceiptsDir } from './scheduledTaskReceipts.js'
import { nextScheduledTime, validateTaskSchedule, type TaskSchedule } from './scheduledTaskSchedule.js'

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
  execution?: { kind: 'session'; targetSessionId: string } | { kind: 'new-session' }
  schedule?: TaskSchedule
  notificationPolicy?: 'important' | 'all' | 'failed' | 'none'
  nextRunAt?: number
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

type TasksFile = {
  schemaVersion?: number
  tasks: CronTask[]
  creations?: Record<string, { input: string; taskId: string }>
  [key: string]: unknown
}

export type CreateCronTaskInput = Omit<CronTask, 'id' | 'createdAt' | 'cron'> & { cron?: string }

const TASKS_FILE_WRITE_ATTEMPTS = 2

function sameOnceInstant(a?: TaskSchedule, b?: TaskSchedule): boolean {
  return a?.kind === 'once' && b?.kind === 'once' && Date.parse(a.runAt) === Date.parse(b.runAt)
}

function sameCronMirror(saved: string, submitted: string): boolean {
  if (saved === submitted) return true
  if (typeof saved !== 'string' || typeof submitted !== 'string') return false
  const fields = parseCronExpression(submitted)
  return fields !== null && isDeepStrictEqual(fields, parseCronExpression(saved))
}

function onceAlreadyClaimed(task: CronTask): boolean {
  return task.schedule?.kind === 'once' && !!task.lastFiredAt &&
    Date.parse(task.lastFiredAt) >= (task.scheduleAnchorAt ?? task.createdAt)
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
  async listTasks(): Promise<CronTask[]> {
    const data = await this.readTasksFile()
    return data.tasks.map(task => this.snapshot(task))
  }

  /** 创建新任务 */
  async createTask(
    task: CreateCronTaskInput,
    options?: { sourceSessionId?: string; requestId?: string },
  ): Promise<CronTask> {
    if ((!task.cron && !task.schedule) || !task.prompt) {
      throw ApiError.badRequest('Fields "cron" and "prompt" are required')
    }

    this.validateTask(task)
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const data = await this.readTasksFile(file)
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
      const newTask: CronTask = {
        ...task,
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
      await this.writeTasksFile(file, data)
      return this.snapshot(newTask)
    })
  }

  /** 更新已有任务 */
  async updateTask(id: string, updates: Partial<CronTask>, options?: { expectedRevision?: number; expectedSchedule?: CronTask }): Promise<CronTask> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const data = await this.readTasksFile(file)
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
      const { id: _id, createdAt: _ca, revision: _revision, nextRunAt: _next, scheduleState: _state, ...safeUpdates } = updates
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
      this.validateTask({ ...current, ...safeUpdates })
      const schedule = updates.schedule ?? current.schedule
      const newSchedule = !!updates.schedule && !sameOnceInstant(current.schedule, updates.schedule)
      const resume = updates.enabled === true && current.enabled === false
      if (resume && !newSchedule && schedule?.kind === 'once' && current.completedAt) {
        throw ApiError.badRequest('Choose a new schedule before enabling a completed one-time task')
      }
      if ((newSchedule || updates.enabled === true) && schedule?.kind === 'once' && Date.parse(schedule.runAt) <= Date.now()) {
        throw ApiError.badRequest('One-time task must be scheduled in the future')
      }
      // A legacy cron edit has no schedule object to advance its one-shot anchor.
      const rearmLegacy = !current.execution && !current.schedule && !(safeUpdates.recurring ?? current.recurring)
        && (current.recurring || (safeUpdates.cron !== undefined && safeUpdates.cron !== current.cron))
      // A pending one-shot already has an anchor, possibly 1 ms ahead of the
      // wall clock after a replan. Moving it on resume can fence out completion.
      const resumeClaimedOnce = resume && !newSchedule && onceAlreadyClaimed(current)
      const rearm = newSchedule || rearmLegacy || resumeClaimedOnce || (resume && schedule?.kind !== 'once')
      data.tasks[index] = {
        ...data.tasks[index],
        ...safeUpdates,
        ...((safeUpdates.execution ?? data.tasks[index].execution) ? {} : { permissionMode: 'bypassPermissions' }),
        ...(safeUpdates.schedule ? { cron: safeUpdates.schedule.kind === 'cron' ? safeUpdates.schedule.expression : '', recurring: safeUpdates.schedule.kind === 'cron' } : {}),
        ...(rearm ? { completedAt: undefined, scheduleAnchorAt: Math.max(Date.now(), current.lastFiredAt ? Date.parse(current.lastFiredAt) + 1 : 0) } : {}),
        revision: (data.tasks[index].revision ?? 1) + 1,
      }
      if (resumeClaimedOnce) {
        // A paused task may also have a previous manual run. Only an in-flight
        // owner should block resume here. The task lease fails fast if busy.
        await withScheduledTaskExecution(scheduledTaskReceiptsDir(), { id }, () => this.writeTasksFile(file, data))
      } else {
        await this.writeTasksFile(file, data)
      }
      return this.snapshot(data.tasks[index])
    })
  }

  /** 删除任务 */
  async deleteTask(id: string, options?: { expectedRevision?: number }): Promise<void> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const data = await this.readTasksFile(file)
      const index = data.tasks.findIndex((t) => t.id === id)
      if (index === -1) {
        throw ApiError.notFound(`Task not found: ${id}`)
      }
      if (options?.expectedRevision !== undefined && options.expectedRevision !== (data.tasks[index].revision ?? 1)) throw ApiError.conflict('Task was changed; reload before deleting')
      data.tasks.splice(index, 1)
      await this.writeTasksFile(file, data)
    })
  }

  /** 更新任务的最后执行时间 */
  async updateLastFired(taskId: string, timestamp: string, options?: { expectedRevision?: number }): Promise<void> {
    await this.recordLastFired(taskId, timestamp, options?.expectedRevision)
  }

  // Unlike recovery, launches need a positive decision from the task-file mutation queue.
  admitManualRun(task: CronTask, timestamp: string): Promise<boolean> {
    return this.recordLastFired(task.id, timestamp, task.revision ?? 1)
  }

  admitScheduledRun(task: CronTask, timestamp: string): Promise<boolean> {
    return this.recordLastFired(task.id, timestamp, task.revision ?? 1, task)
  }

  private recordLastFired(taskId: string, timestamp: string, expectedRevision?: number, scheduled?: CronTask): Promise<boolean> {
    return withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const data = await this.readTasksFile(file)
      const task = data.tasks.find(t => t.id === taskId)
      if (!task || (expectedRevision !== undefined && expectedRevision !== (task.revision ?? 1))) return false
      // Another scheduler can advance the same revision during asynchronous preparation.
      if (scheduled && (task.enabled === false || task.lastFiredAt !== scheduled.lastFiredAt)) return false
      // Recovery may race a later occurrence; an older receipt must not rewind it.
      if (task.lastFiredAt && Date.parse(task.lastFiredAt) >= Date.parse(timestamp)) return true
      task.lastFiredAt = timestamp
      await this.writeTasksFile(file, data)
      return true
    })
  }

  // Only the execution owner can undo its own pre-spawn admission. This is
  // bookkeeping, so it must not invalidate the user's confirmed task revision.
  async releaseUnstartedRun(task: CronTask, startedAt: string): Promise<void> {
    await withScheduledTaskFileLock(this.getTasksFilePath(), async file => {
      const data = await this.readTasksFile(file)
      const current = data.tasks.find(item => item.id === task.id)
      if (!current || current.createdAt !== task.createdAt || current.lastFiredAt !== startedAt ||
          (current.revision ?? 1) !== (task.revision ?? 1)) return
      current.lastFiredAt = task.lastFiredAt
      await this.writeTasksFile(file, data)
    })
  }

  async getTask(id: string): Promise<CronTask | undefined> {
    return (await this.listTasks()).find(task => task.id === id)
  }

  private validateTask(task: CreateCronTaskInput): void {
    if (typeof task.prompt !== 'string' || !task.prompt.trim()) throw ApiError.badRequest('Task prompt is required')
    if (task.schedule) validateTaskSchedule(task.schedule)
    else if (typeof task.cron !== 'string' || !parseCronExpression(task.cron)) throw ApiError.badRequest('Invalid 5-field cron expression')
    if (task.execution && (task.execution.kind !== 'new-session' && (task.execution.kind !== 'session' || typeof task.execution.targetSessionId !== 'string' || !task.execution.targetSessionId.trim()))) throw ApiError.badRequest('Invalid task execution target')
    if (task.notificationPolicy !== undefined && !['important', 'all', 'failed', 'none'].includes(task.notificationPolicy)) throw ApiError.badRequest('Invalid notification policy')
  }

  private snapshot(task: CronTask): CronTask {
    const next = task.enabled !== false && task.schedule && !onceAlreadyClaimed(task)
      ? nextScheduledTime(task.schedule, Math.max(task.scheduleAnchorAt ?? task.createdAt, task.lastFiredAt ? Date.parse(task.lastFiredAt) : 0))
      : null
    return {
      ...task, revision: task.revision ?? 1,
      ...(task.execution ? {} : { permissionMode: 'bypassPermissions' }),
      nextRunAt: next ?? undefined,
      scheduleState: task.enabled === false ? (task.schedule?.kind === 'once' && task.completedAt ? 'completed' : 'paused') : 'active',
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
  private async readTasksFile(file = this.getTasksFilePath()): Promise<TasksFile> {
    try {
      const raw = decodeJsonText(await fs.readFile(file))
      if (isBlankFileContent(raw)) {
        return { tasks: [] }
      }
      // A future version may store tasks in a different shape. Validate before any write.
      return migrateScheduledTasks(JSON.parse(raw)) as TasksFile
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { tasks: [] }
      }
      throw ApiError.internal(
        `Failed to read scheduled tasks: ${(err as Error).message}`,
      )
    }
  }

  /** 原子写入任务 JSON 文件 */
  private async writeTasksFile(file: string, data: TasksFile): Promise<void> {
    const contents = JSON.stringify({ ...data, schemaVersion: 1 }, null, 2) + '\n'
    let lastError: Error | undefined

    for (let attempt = 0; attempt < TASKS_FILE_WRITE_ATTEMPTS; attempt++) {
      try {
        await replaceLockedFile(file, contents)
        return
      } catch (err) {
        lastError = err as Error

        // EPERM: Windows 上与其他进程同时 rename 到同一目标可能瞬时失败，
        // 与 ENOENT 一样属于可重试的瞬时错误。
        const code = (err as NodeJS.ErrnoException).code
        const retryable = code === 'ENOENT' || code === 'EPERM'
        if (!retryable || attempt === TASKS_FILE_WRITE_ATTEMPTS - 1) {
          break
        }
      }
    }

    throw ApiError.internal(
      `Failed to write scheduled tasks: ${lastError?.message ?? 'unknown error'}`,
    )
  }
}
