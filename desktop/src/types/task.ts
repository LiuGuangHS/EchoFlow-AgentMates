// Source: src/server/services/cronService.ts

import type { TaskSchedule, TaskExecution, TaskNotificationPolicy, TaskNotificationConfig, TaskReview, TaskReviewRun, TaskReviewState } from '../../../src/shared/taskSchedule'
export type { TaskSchedule, TaskExecution, TaskNotificationPolicy, TaskNotificationConfig } from '../../../src/shared/taskSchedule'

export type ScheduledTaskTrigger = { taskId: string; runId: string; scheduledFor: string; taskName: string }

type TaskOptions = {
  schedule?: TaskSchedule
  execution?: TaskExecution
  review?: TaskReview | null
  sourceSessionId?: string
  revision?: number
  notificationPolicy?: TaskNotificationPolicy
  scheduleState?: 'active' | 'paused' | 'completed'
}

export type CronTask = TaskOptions & {
  id: string
  /** Host projections on snapshots, never part of an edit. */
  readonly cronRunsOnce?: true
  readonly scheduleAnchorAt?: number
  readonly deferredReason?: 'session_busy'
  reviewState?: TaskReviewState
  name: string
  description?: string
  cron: string
  prompt: string
  /** An omitted flag is enabled by default, including on legacy records. */
  enabled?: boolean
  recurring?: boolean
  permanent?: boolean
  createdAt: number
  lastRunAt?: number
  lastFiredAt?: string
  nextRunAt?: number
  permissionMode?: string
  model?: string
  providerId?: string | null
  folderPath?: string
  useWorktree?: boolean
  notification?: TaskNotificationConfig
}

export type CreateTaskInput = TaskOptions & {
  name: string
  description?: string
  cron: string
  prompt: string
  enabled?: boolean
  recurring?: boolean
  permanent?: boolean
  permissionMode?: string
  model?: string
  providerId?: string | null
  folderPath?: string
  useWorktree?: boolean
  notification?: TaskNotificationConfig
}

export type TaskRun = {
  id: string
  review?: TaskReviewRun
  taskId: string
  taskName: string
  startedAt: string
  completedAt?: string
  status: 'running' | 'completed' | 'failed' | 'timeout'
  prompt: string
  output?: string
  error?: string
  outputPreview?: string
  errorPreview?: string
  hasOutput?: boolean
  hasError?: boolean
  exitCode?: number
  durationMs?: number
  sessionId?: string
  notificationPolicy?: TaskNotificationPolicy
  notificationDecision?: 'notify' | 'silent'
}
