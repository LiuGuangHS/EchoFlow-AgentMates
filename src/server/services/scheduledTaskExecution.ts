import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lock, lockDirectoryGuard, withLease, type LockLease } from '../../utils/lockfile.js'
import { ApiError } from '../middleware/errorHandler.js'
import type { CronTask } from './cronService.js'
import type { TaskReviewRange } from '../../shared/taskSchedule.js'

export class ScheduledTaskBusyError extends ApiError {
  constructor(kind: 'task' | 'session') {
    super(409,
      kind === 'task' ? 'Scheduled task is already running' : 'Scheduled task target is busy',
      kind === 'task' ? 'SCHEDULED_TASK_RUNNING' : 'SCHEDULED_SESSION_BUSY')
  }
}

// A manual acknowledgement can precede completion by minutes. Hold execution
// ownership until the result is recorded, separately from the short file writes.
export async function withScheduledTaskExecution<T>(
  directory: string,
  task: Pick<CronTask, 'id' | 'execution'>,
  run: (lease: LockLease) => Promise<T>,
  onLost?: (error: Error) => void,
): Promise<T> {
  await mkdir(directory, { recursive: true })
  function hold(kind: 'task' | 'session', id: string, operation: (lease: LockLease) => Promise<T>) {
    const path = join(directory, kind + '-' + createHash('sha256').update(id).digest('hex'))
    const lockfilePath = path + '.lock'
    const guard = lockDirectoryGuard(lockfilePath)
    return withLease(async compromised => {
      try {
        // Contenders share the directory, but each renewal and release must
        // belong to the directory instance acquired by that specific attempt.
        return await lock(path + '.' + randomUUID(), {
          lockfilePath, fs: guard.fs,
          realpath: false, retries: 0, stale: 60_000, update: 10_000,
          onCompromised(error) {
            compromised(error)
            onLost?.(error)
          },
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOCKED') throw new ScheduledTaskBusyError(kind)
        throw error
      }
    }, operation, guard.inspect)
  }

  return hold('task', task.id, lease => {
    if (task.execution?.kind === 'session') {
      return hold('session', task.execution.targetSessionId, run)
    }
    return run(lease)
  })
}

export type ScheduledSessionTaskInput = {
  task: CronTask
  review?: { workDir: string; range: TaskReviewRange }
  runId: string
  occurrenceId: string
  scheduledFor: string
  signal: AbortSignal
  canSend(): Promise<boolean>
  onSessionResolved?(sessionId: string): Promise<void>
}
export type ScheduledSessionTaskResult = {
  status: 'completed' | 'failed' | 'timeout'
  delivery?: 'not-sent' | 'uncertain'
  sessionId?: string
  output?: string
  error?: string
  notificationDecision?: 'notify' | 'silent'
}
export type ScheduledSessionTaskExecutor = {
  // A full worker pool does not establish that the target conversation is busy.
  canStart(task: CronTask): Promise<boolean | 'capacity'>
  execute(input: ScheduledSessionTaskInput): Promise<ScheduledSessionTaskResult>
}
let executor: ScheduledSessionTaskExecutor | undefined
export function setScheduledSessionTaskExecutor(value: ScheduledSessionTaskExecutor): () => void {
  executor = value
  return () => { if (executor === value) executor = undefined }
}
export function getScheduledSessionTaskExecutor(): ScheduledSessionTaskExecutor | undefined { return executor }
