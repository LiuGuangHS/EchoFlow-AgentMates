import type { ScheduledTaskResult } from '@/lib/scheduledTask'
import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { tasksApi } from '../api/tasks'
import type { CronTask, CreateTaskInput, TaskRun } from '../types/task'

// A confirmed operation can outlive the scheduled tasks page. Keep only its
// progress and receipt here. The confirmation itself belongs to the open row.
type TaskRowState = {
  run?: boolean
  toggle?: boolean
  delete?: boolean
  unconfirmedRun?: Pick<CronTask, 'revision'>
  logsVersion?: number
}

type TaskStore = {
  tasks: CronTask[]
  rowStates: ReadonlyMap<string, TaskRowState>
  setRowState: (id: string, patch: TaskRowState) => void
  recentRuns: TaskRun[]
  loaded: boolean
  mutationVersion: number
  requestVersion: number
  editorTaskId: string | null
  openTaskEditor: (id: string) => void
  closeTaskEditor: () => void
  applyToolResult: (result: ScheduledTaskResult) => void
  isLoading: boolean
  error: string | null

  fetchTasks: () => Promise<void>
  createTask: (input: CreateTaskInput) => Promise<void>
  updateTask: (id: string, updates: Partial<CronTask>) => Promise<void>
  deleteTask: (id: string, expectedRevision?: number) => Promise<void>
  runTask: (taskId: string, expectedRevision?: number) => Promise<void>
  fetchRecentRuns: () => Promise<void>
  fetchTaskRuns: (taskId: string, options?: {
    limit?: number
    summaryOnly?: boolean
    nonterminalOnly?: boolean
  }) => Promise<TaskRun[]>
  fetchTaskRunDetail: (runId: string, options?: { signal?: AbortSignal }) => Promise<TaskRun>
}

export function isOneTimeTask(task: CronTask): boolean {
  return task.schedule ? task.schedule.kind === 'once' : task.recurring === false
}

export const useTaskStore = create<TaskStore>((set, get) => ({
  tasks: [],
  rowStates: new Map(),
  setRowState: (id, patch) => set(state => ({
    rowStates: new Map(state.rowStates).set(id, { ...state.rowStates.get(id), ...patch }),
  })),
  recentRuns: [],
  loaded: false,
  mutationVersion: 0,
  requestVersion: 0,
  editorTaskId: null,
  openTaskEditor: (id) => set({ editorTaskId: id }),
  closeTaskEditor: () => set({ editorTaskId: null }),
  applyToolResult: (result) => set(state => ({
    mutationVersion: state.mutationVersion + 1,
    tasks: result.operation === 'deleted'
      ? state.tasks.filter(task => task.id !== result.taskId)
      : [...state.tasks.filter(task => task.id !== result.taskId), result.task],
  })),
  isLoading: false,
  error: null,

  fetchTasks: async () => {
    const owner = connectionSignal()
    const mutationVersion = get().mutationVersion
    const requestVersion = get().requestVersion + 1
    set({ isLoading: true, error: null, requestVersion })
    try {
      const { tasks } = await tasksApi.list()
      if (!Array.isArray(tasks)) throw new Error('Invalid scheduled task response')
      if (owner.aborted || get().requestVersion !== requestVersion) return
      if (get().mutationVersion !== mutationVersion) {
        set({ isLoading: false })
        return get().fetchTasks()
      }
      const taskIds = new Set(tasks.map(task => task.id))
      const rowStates = new Map([...get().rowStates].filter(([id]) => taskIds.has(id)))
      set({ tasks, rowStates, loaded: true, isLoading: false })
    } catch (err) {
      if (!owner.aborted && get().requestVersion === requestVersion) set({ error: (err as Error).message, isLoading: false })
    }
  },

  createTask: async (input) => {
    const owner = connectionSignal()
    const { task } = await tasksApi.create(input)
    owner.throwIfAborted()
    set((s) => ({ tasks: [...s.tasks.filter(t => t.id !== task.id), task], mutationVersion: s.mutationVersion + 1 }))
  },

  updateTask: async (id, updates) => {
    const owner = connectionSignal()
    const previous = get().tasks.find(item => item.id === id)
    const { task } = await tasksApi.update(id, updates)
    owner.throwIfAborted()
    // A list loaded while the write was pending can already reflect a later change.
    const current = get().tasks.find(item => item.id === id)
    if (previous && !current) return
    if (current !== previous && current?.revision !== undefined && current.revision >= (task.revision ?? 0)) return
    set(state => ({
      tasks: current ? state.tasks.map(item => item.id === id ? task : item) : [...state.tasks, task],
      mutationVersion: state.mutationVersion + 1,
    }))
  },

  deleteTask: async (id, expectedRevision) => {
    const owner = connectionSignal()
    const reply = await tasksApi.delete(id, expectedRevision)
    owner.throwIfAborted()
    if (reply?.ok !== true) throw new Error('Missing scheduled task deletion acknowledgement')
    set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id), mutationVersion: s.mutationVersion + 1 }))
  },

  runTask: async (taskId, expectedRevision) => {
    const owner = connectionSignal()
    const reply = await tasksApi.runTask(taskId, expectedRevision)
    owner.throwIfAborted()
    if (reply?.ok !== true) throw new Error('Missing scheduled task launch acknowledgement')
  },

  fetchRecentRuns: async () => {
    const owner = connectionSignal()
    try {
      const { runs } = await tasksApi.getRecentRuns()
      if (!owner.aborted) set({ recentRuns: runs })
    } catch {
      // ignore
    }
  },

  fetchTaskRuns: async (taskId, options) => {
    const owner = connectionSignal()
    const { runs } = await tasksApi.getTaskRuns(taskId, options)
    owner.throwIfAborted()
    // Admission precedes completion. Reuse the log panel's polling to reconcile
    // a one-shot even when the launch receipt was lost or the first read was early.
    const state = get()
    const task = state.tasks.find(item => item.id === taskId)
    const latest = runs[0]
    if (latest && task?.enabled && isOneTimeTask(task) && !state.isLoading) {
      const newer = !task.lastFiredAt || Date.parse(latest.startedAt) > Date.parse(task.lastFiredAt)
      const finished = latest.startedAt === task.lastFiredAt && latest.status !== 'running' && task.nextRunAt === undefined
      if (newer || finished) void state.fetchTasks()
    }
    return runs
  },

  fetchTaskRunDetail: async (runId, options) => {
    const owner = connectionSignal()
    const { run } = await tasksApi.getRunDetail(runId, options)
    owner.throwIfAborted()
    return run
  },
}))

subscribeConnection(() => {
  useTaskStore.setState(useTaskStore.getInitialState(), true)
})
