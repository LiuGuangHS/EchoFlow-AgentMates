/**
 * Unit tests for TaskService and Tasks API
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import { beginTaskListLifecycle, createTask, resetTaskList, updateTask, type Task } from '../../utils/tasks.js'
import { TaskService } from '../services/taskService.js'

const taskFixture = (overrides: Partial<Task>): Task => ({
  id: '1',
  subject: 'Test task',
  description: '',
  status: 'pending',
  blocks: [],
  blockedBy: [],
  ...overrides,
})

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

function restoreConfigDir() {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
}

async function rmWithRetry(targetPath: string): Promise<void> {
  await fs.rm(targetPath, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 100,
  })
}

// ============================================================================
// TaskService unit tests
// ============================================================================

describe('TaskService', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-tasks-'))
    process.env.CLAUDE_CONFIG_DIR = tmpDir
  })

  afterEach(async () => {
    restoreConfigDir()
    await rmWithRetry(tmpDir)
  })

  it('should return empty list when no tasks dir', async () => {
    const svc = new TaskService()
    const tasks = await svc.listTasks()
    expect(tasks).toEqual([])
  })

  it('should list tasks from JSON files', async () => {
    const tasksDir = path.join(tmpDir, 'tasks', 'default-list')
    await fs.mkdir(tasksDir, { recursive: true })

    await fs.writeFile(path.join(tasksDir, '1.json'), JSON.stringify(taskFixture({
      id: 'task-001',
      subject: 'code-review',
      status: 'completed',
      description: 'Review PR #42',
    })))

    await fs.writeFile(path.join(tasksDir, '2.json'), JSON.stringify(taskFixture({
      id: 'task-002',
      subject: 'frontend-dev',
      status: 'in_progress',
      owner: 'ui-team',
    })))

    const svc = new TaskService()
    const tasks = await svc.listTasks()
    expect(tasks.length).toBe(2)
    expect(tasks[0].id).toBe('task-001')
    expect(tasks[1].id).toBe('task-002')
  })

  it('should scan nested team task directories', async () => {
    const teamDir = path.join(tmpDir, 'tasks', 'my-team')
    await fs.mkdir(teamDir, { recursive: true })

    await fs.writeFile(path.join(teamDir, 'member-1.json'), JSON.stringify(taskFixture({
      id: 'member-1',
      subject: 'Implement feature',
      status: 'completed',
    })))

    const svc = new TaskService()
    const tasks = await svc.listTasks()
    expect(tasks.length).toBe(1)
    expect(tasks[0].taskListId).toBe('my-team')
  })

  it('should get single task by ID', async () => {
    const tasksDir = path.join(tmpDir, 'tasks', 'default-list')
    await fs.mkdir(tasksDir, { recursive: true })

    await fs.writeFile(path.join(tasksDir, 'abc.json'), JSON.stringify(taskFixture({
      id: 'abc',
      subject: 'build',
      status: 'completed',
    })))

    const svc = new TaskService()
    const task = await svc.getTask('default-list', 'abc')
    expect(task).toBeDefined()
    expect(task!.status).toBe('completed')
  })

  it('should return null for unknown task until it appears in the requested list', async () => {
    const svc = new TaskService()
    const lookup = () => svc.getTask('default-list', 'task-1')
    expect(await lookup()).toBeNull()

    const tasksDir = path.join(tmpDir, 'tasks', 'default-list')
    await fs.mkdir(tasksDir, { recursive: true })
    await fs.writeFile(path.join(tasksDir, 'task-1.json'), JSON.stringify(taskFixture({ id: 'task-1' })))
    expect(await lookup()).toMatchObject({ id: 'task-1', taskListId: 'default-list' })
    expect(await svc.getTask('default-list', 'nonexistent')).toBeNull()
    expect(await svc.getTask('another-list', 'task-1')).toBeNull()
  })

  it('should skip invalid JSON files gracefully', async () => {
    const tasksDir = path.join(tmpDir, 'tasks', 'default-list')
    await fs.mkdir(tasksDir, { recursive: true })
    await fs.writeFile(path.join(tasksDir, 'bad.json'), 'not json {{{')

    const svc = new TaskService()
    const tasks = await svc.listTasks()
    expect(tasks).toEqual([])
  })
})

// ============================================================================
// Tasks API integration tests
// ============================================================================

describe('Tasks API', () => {
  let server: ReturnType<typeof import('../serverRuntime.js').startServer>
  let baseUrl: string
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-tasks-api-'))
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true })

    const { startServer } = await import('../../server/serverRuntime.js')
    server = startServer(0, '127.0.0.1')
    baseUrl = `http://127.0.0.1:${server.port}`
  })

  afterEach(async () => {
    try {
      server?.stop(true)
      const { stopServerRuntimeForShutdown } = await import('../../server/serverRuntime.js')
      await stopServerRuntimeForShutdown()
    } finally {
      restoreConfigDir()
      await rmWithRetry(tmpDir)
    }
  })

  it('should return empty tasks list', async () => {
    const res = await fetch(`${baseUrl}/api/tasks`)
    const data = await res.json()
    expect(res.status).toBe(200)
    expect(data.tasks).toEqual([])
  })

  it('should return tasks when files exist', async () => {
    const tasksDir = path.join(tmpDir, 'tasks', 'default-list')
    await fs.mkdir(tasksDir, { recursive: true })
    await fs.writeFile(path.join(tasksDir, 'test.json'), JSON.stringify(taskFixture({
      id: 'test',
      status: 'completed',
      subject: 'test-task',
    })))

    const res = await fetch(`${baseUrl}/api/tasks`)
    const data = await res.json()
    expect(data.tasks.length).toBe(1)
    expect(data.tasks[0].subject).toBe('test-task')
  })

  it('should return 404 for unknown task', async () => {
    const res = await fetch(`${baseUrl}/api/tasks/lists/default-list/nonexistent`)
    expect(res.status).toBe(404)
  })

  it('should reset a persisted task list', async () => {
    const taskListDir = path.join(tmpDir, 'tasks', 'desktop-session-1')
    await fs.mkdir(taskListDir, { recursive: true })
    await fs.writeFile(path.join(taskListDir, '1.json'), JSON.stringify(taskFixture({
      id: '1',
      subject: 'First task',
      status: 'completed',
    })))
    await fs.writeFile(path.join(taskListDir, '2.json'), JSON.stringify(taskFixture({
      id: '2',
      subject: 'Second task',
      status: 'completed',
    })))

    const before = await fetch(`${baseUrl}/api/tasks/lists/desktop-session-1`)
    expect(before.status).toBe(200)
    expect((await before.json()).tasks).toHaveLength(2)

    const reset = await fetch(`${baseUrl}/api/tasks/lists/desktop-session-1/reset`, {
      method: 'POST',
    })
    expect(reset.status).toBe(200)
    expect(await reset.json()).toEqual({ ok: true })

    const after = await fetch(`${baseUrl}/api/tasks/lists/desktop-session-1`)
    expect(after.status).toBe(200)
    expect((await after.json()).tasks).toEqual([])
  })

  it('should reject non-GET methods', async () => {
    const res = await fetch(`${baseUrl}/api/tasks`, { method: 'POST' })
    expect(res.status).toBe(405)
  })

  describe('automatic cleanup', () => {
    const listId = 'desktop-session-1'
    const completed = taskFixture({ status: 'completed' })
    const pending: Omit<Task, 'id'> = {
      subject: 'New task', description: '', status: 'pending', blocks: [], blockedBy: [],
    }
    const dir = () => path.join(tmpDir, 'tasks', listId)
    const file = (name: string) => path.join(dir(), name)
    const listUrl = () => `${baseUrl}/api/tasks/lists/${listId}`
    const snapshot = async () => (await fetch(listUrl())).json()
    const cleanup = (body: unknown) => fetch(`${listUrl()}/clear-completed`, {
      method: 'POST',
      body: JSON.stringify(body),
    })

    beforeEach(async () => {
      await fs.mkdir(dir(), { recursive: true })
      await fs.writeFile(file('1.json'), JSON.stringify(completed))
    })

    it('keeps legacy desktop cleanup safe while a new team can still explicitly reset everything', async () => {
      const hidden = JSON.stringify({ ...pending, id: '2', metadata: { _internal: true } })
      await fs.writeFile(file('2.json'), hidden)
      await fs.writeFile(file('bad.json'), '{broken')
      expect((await snapshot()).tasks).toMatchObject([{ id: '1' }])
      await fs.writeFile(file('3.json'), JSON.stringify(taskFixture({ id: '3' })))
      const legacy = () => fetch(`${listUrl()}/reset`, { method: 'POST' })
      expect(await (await legacy()).json()).toEqual({ ok: true })
      expect((await snapshot()).tasks).toMatchObject([{ id: '1' }, { id: '3', status: 'pending' }])
      await fs.writeFile(file('3.json'), JSON.stringify({ ...completed, id: '3' }))
      expect(await (await legacy()).json()).toEqual({ ok: true })
      expect((await snapshot()).tasks).toEqual([])
      expect(await fs.readFile(file('2.json'), 'utf8')).toBe(hidden)
      expect(await fs.readFile(file('bad.json'), 'utf8')).toBe('{broken')

      await fs.writeFile(file('4.json'), JSON.stringify(taskFixture({ id: '4' })))
      await resetTaskList(listId)
      const files = await fs.readdir(dir())
      expect(files.filter(name => name.endsWith('.json'))).toEqual([])
      expect(await fs.readFile(file('.highwatermark'), 'utf8')).toBe('4')
    })

    it('checks the complete visible set for a new task even without a revision bump', async () => {
      const before = await snapshot()
      await fs.writeFile(file('2.json'), JSON.stringify(taskFixture({ id: '2' })))
      expect((await cleanup(before.cleanup)).status).toBe(409)
      expect((await snapshot()).tasks).toMatchObject([{ id: '1' }, { id: '2', status: 'pending' }])
    })

    it('clears only observed completions, even on a list predating revisions', async () => {
      const hidden = JSON.stringify({ ...completed, id: '2', metadata: { _internal: true } })
      await fs.writeFile(file('2.json'), hidden)
      await fs.writeFile(file('3.json'), JSON.stringify({ ...completed, id: '3' }))
      await fs.writeFile(file('bad.json'), '{broken')
      const before = await snapshot()
      expect(before.tasks.map((task: Task) => task.id)).toEqual(['1', '3'])
      expect(before.cleanup).toEqual({ revision: 0, generation: 0, taskIds: ['1', '3'] })
      expect((await cleanup(before.cleanup)).status).toBe(200)
      expect((await snapshot()).tasks).toEqual([])
      expect(await fs.readFile(file('2.json'), 'utf8')).toBe(hidden)
      expect(await fs.readFile(file('bad.json'), 'utf8')).toBe('{broken')
      expect(await fs.readFile(file('.revision'), 'utf8')).toBe('1')
      expect((await cleanup(before.cleanup)).status).toBe(409)
      expect(await createTask(listId, pending)).toBe('4')
    })

    it('rejects a concurrent creation and a reopened then re-completed task', async () => {
      const first = await snapshot()
      await updateTask(listId, '1', { status: 'in_progress' })
      await updateTask(listId, '1', { status: 'completed' })
      expect((await cleanup(first.cleanup)).status).toBe(409)
      const second = await snapshot()
      await createTask(listId, pending)
      expect((await cleanup(second.cleanup)).status).toBe(409)
      expect((await snapshot()).tasks).toMatchObject([
        { id: '1', status: 'completed' }, { id: '2', status: 'pending' },
      ])
      expect(await fs.readFile(file('.revision'), 'utf8')).toBe('3')
    })

    it.each([
      ['reopened', JSON.stringify({ ...completed, id: '2', status: 'pending' })],
      ['hidden', JSON.stringify({ ...completed, id: '2', metadata: { _internal: true } })],
      ['damaged', '{broken'],
      ['mismatched', JSON.stringify({ ...completed, id: 'other' })],
    ])('checks every target before unlinking when an unversioned file is %s', async (_, replacement) => {
      await fs.writeFile(file('2.json'), JSON.stringify({ ...completed, id: '2' }))
      const before = await snapshot()
      await fs.writeFile(file('2.json'), replacement)
      expect((await cleanup(before.cleanup)).status).toBe(409)
      expect(await fs.readFile(file('1.json'), 'utf8')).toBe(JSON.stringify(completed))
      expect(await fs.readFile(file('2.json'), 'utf8')).toBe(replacement)
      expect(await fs.readdir(dir())).not.toContain('.revision')
    })

    it('declines missing or ambiguous targets and a previous lifecycle', async () => {
      const { cleanup: original } = await snapshot()
      for (const taskIds of [[], ['1', '1'], ['foo/1'], [1]]) {
        expect((await cleanup({ ...original, taskIds })).status).toBe(400)
      }
      expect((await cleanup({ ...original, taskIds: ['2'] })).status).toBe(409)
      await beginTaskListLifecycle(listId, { teamName: listId, createdAt: 100 })
      expect((await cleanup(original)).status).toBe(409)
      expect((await snapshot()).tasks).toMatchObject([{ id: '1' }])
    })
  })
})
