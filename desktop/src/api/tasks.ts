import { api, ApiError } from './client'
import type { CronTask, CreateTaskInput, TaskNotificationConfig, TaskRun } from '../types/task'

export { randomRequestId as newTaskRequestId } from '../lib/requestId'

type TasksResponse = { tasks: CronTask[] }
type TaskResponse = { task: CronTask }
type CreateTaskRequest = CreateTaskInput & { requestId?: string }
type RunsResponse = {
  runs: TaskRun[]
  nextCursor?: string
  revision?: number
  revisionToken?: string
  reset?: boolean
}
export type RunsPageInfo = Omit<RunsResponse, 'runs'>
type RunsOptions = {
  limit?: number
  cursor?: string
  summaryOnly?: boolean
  nonterminalOnly?: boolean
  completedAfterMs?: number
}

function runsQuery(options: RunsOptions): string {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.cursor) params.set('cursor', options.cursor)
  if (options.summaryOnly) params.set('summaryOnly', 'true')
  if (options.nonterminalOnly) params.set('nonterminalOnly', 'true')
  if (options.completedAfterMs !== undefined) {
    params.set('completedAfterMs', String(options.completedAfterMs))
  }
  const query = params.toString()
  return query ? `?${query}` : ''
}

export const tasksApi = {
  notificationCapabilities(signal: AbortSignal) {
    return api.get<{ channels: Record<TaskNotificationConfig['channels'][number], boolean> }>(
      '/api/scheduled-tasks/notification-capabilities', { signal },
    )
  },

  list() {
    return api.get<TasksResponse>('/api/scheduled-tasks', { timeout: 15_000 })
  },

  async create({ requestId, ...input }: CreateTaskRequest) {
    const query = requestId === undefined ? '' : `?requestId=${encodeURIComponent(requestId)}`
    const reply = await api.post<TaskResponse>(`/api/scheduled-tasks${query}`, input)
    if (typeof reply?.task?.id !== 'string' || !reply.task.id.trim()) throw new ApiError(502, null)
    return reply
  },

  update(id: string, updates: Partial<CreateTaskInput>) {
    // A spread snapshot can still carry host-only fields at runtime.
    const {
      revision, cronRunsOnce: _once, scheduleAnchorAt: _anchor,
      nextRunAt: _next, deferredReason: _reason, ...fields
    }: Partial<CronTask> = updates
    return api.put<TaskResponse>(`/api/scheduled-tasks/${id}`, {
      ...fields,
      ...(revision === undefined ? {} : { expectedRevision: revision }),
    })
  },

  delete(id: string, expectedRevision?: number) {
    const body = expectedRevision === undefined ? undefined : { expectedRevision }
    return api.delete<{ ok: true }>(`/api/scheduled-tasks/${id}`, body)
  },

  runTask(id: string, expectedRevision?: number) {
    const body = expectedRevision === undefined ? {} : { expectedRevision }
    return api.post<{ ok: true }>(`/api/scheduled-tasks/${id}/run`, body)
  },

  getRecentRuns(limit = 50, options: Omit<RunsOptions, 'limit'> = {}) {
    return api.get<RunsResponse>(`/api/scheduled-tasks/runs${runsQuery({ ...options, limit })}`)
  },

  getTaskRuns(taskId: string, options: RunsOptions & { signal?: AbortSignal } = {}) {
    return api.get<RunsResponse>(`/api/scheduled-tasks/${taskId}/runs${runsQuery(options)}`, { signal: options.signal })
  },

  getRunDetail(runId: string, options?: { signal?: AbortSignal }) {
    return api.get<{ run: TaskRun }>(`/api/scheduled-tasks/runs/${runId}`, options)
  },
}
