import { api, ApiError } from './client'
import type { CronTask, CreateTaskInput, TaskNotificationConfig, TaskRun } from '../types/task'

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

// A LAN page over HTTP may only expose getRandomValues.
export function newTaskRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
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

  update(id: string, updates: Partial<CronTask>) {
    const { revision, ...fields } = updates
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
