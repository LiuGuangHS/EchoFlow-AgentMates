import { isRawJsonValue } from '../../utils/jsonRead.js'
import {
  isReviewBranch,
  isReviewCommit,
  type TaskExecution,
  type TaskReview,
  type TaskReviewState,
} from '../../shared/taskSchedule.js'

// Review is additive in v1. Keep legacy records and unknown properties intact,
// but never reinterpret malformed progress as a fresh review of the latest tip.
function validateReviewRecord({ review, reviewState: state, execution }: {
  review?: TaskReview | null
  reviewState?: TaskReviewState
  execution?: TaskExecution
}) {
  if (review == null && state === undefined) return
  if (!review || !isReviewBranch(review.branch) ||
      (review.startAfter !== undefined && !isReviewCommit(review.startAfter)) ||
      (execution?.kind !== 'new-session' && (execution?.kind !== 'session' || !execution.targetSessionId))) {
    throw new Error('Invalid scheduled review')
  }
  if (state === undefined) return
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      (state.cursor !== undefined && !isReviewCommit(state.cursor)) ||
      (state.firstCommit !== undefined && !isReviewCommit(state.firstCommit)) ||
      (state.blocked !== undefined && (!state.blocked?.runId || !['uncertain', 'diverged'].includes(state.blocked.reason))) ||
      (state.pending !== undefined && (!state.pending?.occurrenceId || !state.pending.runId ||
        !isReviewCommit(state.pending.range?.head) || state.pending.range.branch !== review.branch))) {
    throw new Error('Invalid scheduled review progress')
  }
}

// Structured schedules own their clock. A legacy record has only the cron field.
export function hasInvalidLegacyCron(task: { schedule?: unknown; cron?: unknown }): boolean {
  return !task.schedule && typeof task.cron !== 'string'
}

/** v0 tasks keep their independent process and host-local cron semantics. */
export function migrateScheduledTasks(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scheduled task storage')
  const document = value as Record<string, unknown>
  const schemaVersion = document.schemaVersion
  if (
    schemaVersion !== undefined &&
    (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > 1)
  ) {
    throw new Error('Unsupported scheduled task storage version')
  }
  if (!Array.isArray(document.tasks)) throw new Error('Invalid scheduled task list')
  return {
    ...document,
    schemaVersion: 1,
    tasks: document.tasks.map(task => {
      if (!task || typeof task !== 'object' || Array.isArray(task) || isRawJsonValue(task)) {
        throw new Error('Invalid scheduled task record')
      }
      validateReviewRecord(task)
      // Early records may have no clock yet. Migrate their revision, but leave
      // a malformed explicit rule intact when updating neighboring tasks.
      if (task.cron !== undefined && hasInvalidLegacyCron(task)) return task
      return { ...task, revision: task.revision ?? 1 }
    }),
  }
}

// Only the task's own revision participates in expectedRevision checks.
export function isScheduledTaskRevision(path: readonly (string | number)[]): boolean {
  return path.length === 3 && path[0] === 'tasks' && typeof path[1] === 'number' && path[2] === 'revision'
}
