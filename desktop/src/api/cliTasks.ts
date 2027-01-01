import { api } from './client'
import type { CLITask, TaskListSummary } from '../types/cliTask'

type TaskListsResponse = { lists: TaskListSummary[] }
export type TaskListCleanup = { revision: number, generation: number, taskIds: string[] }
type TasksResponse = { tasks: CLITask[], cleanup?: TaskListCleanup }
type TaskResponse = { task: CLITask }

export const cliTasksApi = {
  /** List all task lists with summaries */
  listTaskLists() {
    return api.get<TaskListsResponse>('/api/tasks/lists')
  },

  /** Get all tasks for a specific task list */
  getTasksForList(taskListId: string) {
    return api.get<TasksResponse>(`/api/tasks/lists/${encodeURIComponent(taskListId)}`)
  },

  /** Get a single task */
  getTask(taskListId: string, taskId: string) {
    return api.get<TaskResponse>(`/api/tasks/lists/${encodeURIComponent(taskListId)}/${taskId}`)
  },

  /** Older hosts have only an unconditional reset. Dismiss those lists locally. */
  async resetTaskList(target: string | { taskListId: string, cleanup: TaskListCleanup }) {
    if (typeof target === 'string') return
    return api.post<{ ok: true }>(
      `/api/tasks/lists/${encodeURIComponent(target.taskListId)}/clear-completed`,
      target.cleanup,
    )
  },

  /** List all tasks across all task lists */
  listAll() {
    return api.get<TasksResponse>('/api/tasks')
  },
}
