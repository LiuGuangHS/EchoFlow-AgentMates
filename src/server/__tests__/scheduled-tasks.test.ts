/**
 * Unit tests for CronService, SearchService, and Scheduled Tasks API
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import { CronService } from '../services/cronService.js'
import { SearchService } from '../services/searchService.js'

// ─── Test helpers ───────────────────────────────────────────────────────────

let tmpDir: string
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

async function createTmpDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `claude-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fs.mkdir(dir, { recursive: true })
  return dir
}

async function cleanupTmpDir(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

// ─── CronService tests ─────────────────────────────────────────────────────

describe('CronService', () => {
  let service: CronService

  beforeEach(async () => {
    tmpDir = await createTmpDir()
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    service = new CronService()
  })

  afterEach(async () => {
    if (originalConfigDir) {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    } else {
      delete process.env.CLAUDE_CONFIG_DIR
    }
    await cleanupTmpDir(tmpDir)
  })

  it('should return empty list when no tasks file exists', async () => {
    const tasks = await service.listTasks()
    expect(tasks).toEqual([])
  })

  it('should create a task with generated id and createdAt', async () => {
    const task = await service.createTask({
      cron: '0 9 * * *',
      prompt: 'Review commits',
      recurring: true,
    })

    expect(task.id).toBeDefined()
    expect(task.id).toHaveLength(8) // 4 bytes hex
    expect(task.cron).toBe('0 9 * * *')
    expect(task.prompt).toBe('Review commits')
    expect(task.recurring).toBe(true)
    expect(task.createdAt).toBeGreaterThan(0)
  })

  it('should persist tasks to file', async () => {
    await service.createTask({ cron: '0 9 * * *', prompt: 'Task 1' })
    await service.createTask({ cron: '30 18 * * 5', prompt: 'Task 2' })

    const tasks = await service.listTasks()
    expect(tasks).toHaveLength(2)
    expect(tasks[0].prompt).toBe('Task 1')
    expect(tasks[1].prompt).toBe('Task 2')
  })

  it('should update an existing task', async () => {
    const created = await service.createTask({
      cron: '0 9 * * *',
      prompt: 'Original prompt',
    })

    const updated = await service.updateTask(created.id, {
      prompt: 'Updated prompt',
      recurring: true,
    })

    expect(updated.id).toBe(created.id)
    expect(updated.prompt).toBe('Updated prompt')
    expect(updated.recurring).toBe(true)
    expect(updated.createdAt).toBe(created.createdAt)
  })

  it('should throw when updating a non-existent task', async () => {
    await expect(
      service.updateTask('nonexistent', { prompt: 'x' }),
    ).rejects.toThrow('Task not found')
  })

  it('accepts an old form echo without rewriting the structured schedule or its mirrors', async () => {
    const schedule = { kind: 'cron' as const, expression: '00 09 * * 5,1', timeZone: 'UTC' }
    const task = await service.createTask({ prompt: 'Review', schedule, sourceSessionId: 'fixture' })
    const renamed = await service.updateTask(task.id, { name: 'Renamed', cron: '0 9 * * 1,5', recurring: true })
    expect(renamed).toEqual({ ...task, name: 'Renamed', revision: 2 })

    const once = await service.createTask({
      prompt: 'Once', cron: '0 9 * * *', recurring: false, sourceSessionId: 'fixture',
      schedule: { kind: 'once', runAt: '2099-01-01T11:00:00Z', timeZone: 'UTC' },
    })
    const echoed = await service.updateTask(once.id, { cron: '0 9 * * *', recurring: false })
    expect(echoed).toEqual({ ...once, revision: 2 })
  })

  it('preserves pre-existing mirror discrepancies on rename until an explicit schedule edit', async () => {
    const file = path.join(tmpDir, 'scheduled_tasks.json')
    const old = {
      id: 'old', createdAt: 1, cron: '0 18 * * *', recurring: false, prompt: 'Check',
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC', extra: 'keep' },
      execution: { kind: 'session', targetSessionId: 'fixture' }, scheduleAnchorAt: 123, extra: true,
    }
    await fs.writeFile(file, JSON.stringify({ tasks: [old] }))
    await service.updateTask(old.id, { name: 'Renamed' })
    expect(JSON.parse(await fs.readFile(file, 'utf8')).tasks).toEqual([{ ...old, name: 'Renamed', revision: 2 }])
    await expect(service.updateTask(old.id, { recurring: true })).rejects.toMatchObject({ statusCode: 400 })

    const schedule = { kind: 'cron' as const, expression: '30 10 * * *', timeZone: 'Asia/Tokyo' }
    const moved = await service.updateTask(old.id, { schedule, cron: old.cron, recurring: false }, { expectedRevision: 2 })
    expect(moved).toMatchObject({ schedule, cron: schedule.expression, recurring: true, revision: 3 })
    expect(moved.scheduleAnchorAt).toBeGreaterThan(old.scheduleAnchorAt)
  })

  it('keeps standalone cron and recurring edits for tasks without a structured schedule', async () => {
    const task = await service.createTask({ prompt: 'Local', cron: '0 9 * * *' })
    const moved = await service.updateTask(task.id, { cron: '0 18 * * *' })
    expect(moved.cron).toBe('0 18 * * *')
    expect(moved.recurring).toBeUndefined()
    expect(moved.scheduleAnchorAt).toBeGreaterThanOrEqual(task.createdAt)
    const repeating = await service.updateTask(task.id, { recurring: true })
    expect(repeating).toMatchObject({ cron: moved.cron, recurring: true })
    expect(repeating.schedule).toBeUndefined()
    await expect(service.updateTask(task.id, { cron: 'invalid' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('keeps completed one-shot metadata on rename and same-instant edits, including past times', async () => {
    const schedule = { kind: 'once' as const, runAt: '2001-01-01T01:00:00Z', timeZone: 'UTC' }
    const completedAt = '2001-01-01T00:30:00Z'
    const old = { id: 'done', prompt: 'Old', cron: '', createdAt: 1, schedule, enabled: false, completedAt }
    await fs.writeFile(path.join(tmpDir, 'scheduled_tasks.json'), JSON.stringify({ tasks: [old] }))
    const renamed = await service.updateTask(old.id, { name: 'Renamed' }, { expectedRevision: 1 })
    expect(renamed).toMatchObject({ scheduleState: 'completed', completedAt, revision: 2 })
    const edited = await service.updateTask(old.id, { schedule, prompt: 'Edited' })
    expect(edited).toMatchObject({ name: 'Renamed', prompt: 'Edited', scheduleState: 'completed', completedAt })
    expect(edited.scheduleAnchorAt).toBeUndefined()
    await expect(service.updateTask(old.id, { enabled: true })).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.updateTask(old.id, { schedule: { ...schedule, runAt: '2002-01-01T01:00:00Z' } }))
      .rejects.toMatchObject({ statusCode: 400 })
    expect(await service.getTask(old.id)).toEqual(edited)
  })

  it('keeps legacy one-shots and ordinary pauses resumable without inferring completion from history', async () => {
    const lastFiredAt = '2020-01-01T00:00:00Z'
    const legacy = { id: 'legacy', cron: '0 9 * * *', createdAt: 1, prompt: 'Old', enabled: false, lastFiredAt }
    const paused = {
      ...legacy, id: 'paused', scheduleAnchorAt: Date.parse(lastFiredAt) + 1,
      schedule: { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'UTC' },
    }
    await fs.writeFile(path.join(tmpDir, 'scheduled_tasks.json'), JSON.stringify({ tasks: [legacy, paused] }))
    const resumed = await service.updateTask(legacy.id, { enabled: true })
    expect(resumed).toMatchObject({ scheduleState: 'active', cron: legacy.cron, lastFiredAt })
    expect(resumed.schedule).toBeUndefined()
    const active = await service.updateTask(paused.id, { enabled: true })
    expect(active.nextRunAt).toBe(Date.parse(paused.schedule.runAt))
    await service.updateTask(paused.id, { enabled: false })
    expect((await service.updateTask(paused.id, { enabled: true })).nextRunAt).toBe(active.nextRunAt)
  })

  it('should delete a task', async () => {
    const created = await service.createTask({
      cron: '0 9 * * *',
      prompt: 'To delete',
    })

    await service.deleteTask(created.id)
    const tasks = await service.listTasks()
    expect(tasks).toHaveLength(0)
  })

  it('should throw when deleting a non-existent task', async () => {
    await expect(service.deleteTask('nonexistent')).rejects.toThrow(
      'Task not found',
    )
  })

  it('should generate unique IDs', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const task = await service.createTask({
        cron: '* * * * *',
        prompt: `Task ${i}`,
      })
      ids.add(task.id)
    }
    expect(ids.size).toBe(20)
  })

  it('should reject create when cron or prompt is missing', async () => {
    await expect(
      service.createTask({ cron: '', prompt: 'something' }),
    ).rejects.toThrow()

    await expect(
      service.createTask({ cron: '* * * * *', prompt: '' }),
    ).rejects.toThrow()
  })

  it('should retry the atomic write when rename returns ENOENT', async () => {
    const originalRename = fs.rename
    let renameCalls = 0

    const renameSpy = spyOn(fs, 'rename')
    renameSpy.mockImplementation(async (...args) => {
      renameCalls += 1

      if (renameCalls === 1) {
        const error = new Error(
          'ENOENT: no such file or directory, rename tmp -> scheduled_tasks.json',
        ) as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      }

      return originalRename(...args)
    })

    try {
      const task = await service.createTask({
        cron: '0 9 * * *',
        prompt: 'Retry rename once',
      })

      const tasks = await service.listTasks()
      expect(task.id).toBeDefined()
      expect(tasks).toHaveLength(1)
      expect(tasks[0]?.prompt).toBe('Retry rename once')
      expect(renameCalls).toBe(2)
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('should retry the atomic write when rename returns EPERM', async () => {
    const originalRename = fs.rename
    let renameCalls = 0

    const renameSpy = spyOn(fs, 'rename')
    renameSpy.mockImplementation(async (...args) => {
      renameCalls += 1

      if (renameCalls === 1) {
        const error = new Error(
          'EPERM: operation not permitted, rename tmp -> scheduled_tasks.json',
        ) as NodeJS.ErrnoException
        error.code = 'EPERM'
        throw error
      }

      return originalRename(...args)
    })

    try {
      const task = await service.createTask({
        cron: '0 9 * * *',
        prompt: 'Retry rename on EPERM',
      })

      const tasks = await service.listTasks()
      expect(task.id).toBeDefined()
      expect(tasks).toHaveLength(1)
      expect(tasks[0]?.prompt).toBe('Retry rename on EPERM')
      expect(renameCalls).toBe(2)
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('should keep both updates when updateLastFired races across tasks', async () => {
    // 复现调度器同一分钟并发触发多个任务：每个任务各自调用 updateLastFired
    const first = await service.createTask({
      cron: '* * * * *',
      prompt: 'first',
    })
    const second = await service.createTask({
      cron: '* * * * *',
      prompt: 'second',
    })

    await Promise.all([
      service.updateLastFired(first.id, '2026-01-01T00:00:00.000Z'),
      service.updateLastFired(second.id, '2026-01-01T00:00:00.000Z'),
    ])

    const tasks = await service.listTasks()
    const firstTask = tasks.find((t) => t.id === first.id)
    const secondTask = tasks.find((t) => t.id === second.id)
    expect(firstTask?.lastFiredAt).toBe('2026-01-01T00:00:00.000Z')
    expect(secondTask?.lastFiredAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('should persist a task created while updateLastFired is in flight', async () => {
    const existing = await service.createTask({
      cron: '* * * * *',
      prompt: 'existing',
    })

    const [, created] = await Promise.all([
      service.updateLastFired(existing.id, '2026-01-01T00:00:00.000Z'),
      service.createTask({ cron: '* * * * *', prompt: 'racing create' }),
    ])

    const tasks = await service.listTasks()
    expect(tasks.some((t) => t.id === created.id)).toBe(true)
  })

  it('should serialize mutations across separate service instances', async () => {
    // API 层与调度器持有不同的 CronService 实例，但写同一个文件
    const apiInstance = new CronService()
    const schedulerInstance = new CronService()

    const existing = await apiInstance.createTask({
      cron: '* * * * *',
      prompt: 'existing',
    })

    const [, created] = await Promise.all([
      schedulerInstance.updateLastFired(
        existing.id,
        '2026-01-01T00:00:00.000Z',
      ),
      apiInstance.createTask({ cron: '* * * * *', prompt: 'racing create' }),
    ])

    const tasks = await apiInstance.listTasks()
    expect(tasks.some((t) => t.id === created.id)).toBe(true)
    expect(
      tasks.find((t) => t.id === existing.id)?.lastFiredAt,
    ).toBe('2026-01-01T00:00:00.000Z')
  })

  it('should not resurrect a deleted task when updateLastFired races the delete', async () => {
    const doomed = await service.createTask({
      cron: '* * * * *',
      prompt: 'doomed',
    })

    await Promise.all([
      service.deleteTask(doomed.id),
      service.updateLastFired(doomed.id, '2026-01-01T00:00:00.000Z'),
    ])

    const tasks = await service.listTasks()
    expect(tasks).toHaveLength(0)
  })

  // Issue #1400. PowerShell 5.x `Set-Content -Encoding UTF8` prepends a BOM, and a
  // crash mid-write on NTFS leaves a file at full size but zero-filled. Neither is
  // damage to the user's tasks, yet each used to fail every read — and because every
  // mutation reads first, the whole scheduled-task feature went down with it.
  describe('task file written by another tool', () => {
    const BOM = Buffer.from([0xef, 0xbb, 0xbf])
    const validFile = JSON.stringify({
      tasks: [{ id: 'abc12345', cron: '0 9 * * *', prompt: 'kept', createdAt: 1 }],
    })
    const tasksPath = () => path.join(tmpDir, 'scheduled_tasks.json')

    it('reads a task file that starts with a UTF-8 BOM', async () => {
      await fs.writeFile(tasksPath(), Buffer.concat([BOM, Buffer.from(validFile)]))

      const tasks = await service.listTasks()

      expect(tasks.map((task) => task.id)).toEqual(['abc12345'])
    })

    it('keeps the tasks of a BOM file when a new one is added', async () => {
      await fs.writeFile(tasksPath(), Buffer.concat([BOM, Buffer.from(validFile)]))

      const added = await service.createTask({ cron: '* * * * *', prompt: 'new' })

      const tasks = await service.listTasks()
      expect(tasks.map((task) => task.id).sort()).toEqual(['abc12345', added.id].sort())
      // Written back as plain JSON: no reader has to know about the BOM again.
      expect(JSON.parse(await fs.readFile(tasksPath(), 'utf-8')).tasks).toHaveLength(2)
    })

    for (const schemaVersion of [undefined, 0, 1]) {
      it(`preserves legacy tasks and extensions on create with schemaVersion=${schemaVersion}`, async () => {
        const task = { id: 'abc12345', cron: '00 09 * * 7', prompt: 'kept', createdAt: 1, recurring: false, extra: { keep: true } }
        const creations = { ':old': { input: '{}', taskId: task.id } }
        const original = { schemaVersion, tasks: [task], creations, extra: ['keep'] }
        await fs.writeFile(tasksPath(), JSON.stringify(original))

        const added = await service.createTask({ cron: '* * * * *', prompt: 'new' })

        const saved = JSON.parse(await fs.readFile(tasksPath(), 'utf8'))
        expect(saved).toMatchObject({ schemaVersion: 1, creations, extra: original.extra })
        expect(saved.tasks).toEqual([{ ...task, revision: 1 }, expect.objectContaining({ id: added.id })])
      })
    }

    const blankFiles: Array<[string, Buffer]> = [
      ['a zero-filled file', Buffer.alloc(713, 0)],
      ['an empty file', Buffer.alloc(0)],
      ['a whitespace-only file', Buffer.from('  \r\n\t\n')],
      ['a BOM-only file', BOM],
    ]
    for (const [name, bytes] of blankFiles) {
      it(`treats ${name} as having no tasks`, async () => {
        await fs.writeFile(tasksPath(), bytes)

        expect(await service.listTasks()).toEqual([])
      })
    }

    it('lets a task be created over a zero-filled file and heals it', async () => {
      await fs.writeFile(tasksPath(), Buffer.alloc(713, 0))

      const created = await service.createTask({ cron: '* * * * *', prompt: 'fresh' })

      expect((await service.listTasks()).map((task) => task.id)).toEqual([created.id])
      expect(JSON.parse(await fs.readFile(tasksPath(), 'utf-8')).tasks).toHaveLength(1)
    })

    // The other half of the contract: blank content holds nothing to lose, real
    // content that will not parse might be recoverable. It must keep failing loudly
    // and must not be overwritten by the next create.
    it('still refuses content it cannot parse and leaves the file untouched', async () => {
      const truncated = Buffer.from(validFile.slice(0, 30))
      await fs.writeFile(tasksPath(), truncated)

      await expect(service.listTasks()).rejects.toThrow('Failed to read scheduled tasks')
      await expect(
        service.createTask({ cron: '* * * * *', prompt: 'must not overwrite' }),
      ).rejects.toThrow('Failed to read scheduled tasks')

      expect((await fs.readFile(tasksPath())).equals(truncated)).toBe(true)
    })

    it('does not mistake NUL bytes around real content for a blank file', async () => {
      const padded = Buffer.concat([Buffer.alloc(8, 0), Buffer.from('{"tasks": [')])
      await fs.writeFile(tasksPath(), padded)

      await expect(service.listTasks()).rejects.toThrow('Failed to read scheduled tasks')
      expect((await fs.readFile(tasksPath())).equals(padded)).toBe(true)
    })
  })
})

// ─── SearchService tests ────────────────────────────────────────────────────

describe('SearchService', () => {
  let service: SearchService
  let searchDir: string

  beforeEach(async () => {
    tmpDir = await createTmpDir()
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    service = new SearchService()

    // 创建搜索用的临时文件
    searchDir = path.join(tmpDir, 'workspace')
    await fs.mkdir(searchDir, { recursive: true })
    await fs.writeFile(
      path.join(searchDir, 'hello.txt'),
      'Hello World\nThis is a test\nAnother line\n',
    )
    await fs.writeFile(
      path.join(searchDir, 'code.ts'),
      'function greet() {\n  return "hello"\n}\n',
    )
  })

  afterEach(async () => {
    if (originalConfigDir) {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    } else {
      delete process.env.CLAUDE_CONFIG_DIR
    }
    await cleanupTmpDir(tmpDir)
  })

  it('should find matches in workspace files', async () => {
    const results = await service.searchWorkspace('Hello', { cwd: searchDir })
    expect(results.length).toBeGreaterThan(0)
    expect(results[0].text).toContain('Hello')
  })

  it('should return empty results when nothing matches', async () => {
    const results = await service.searchWorkspace('ZZZZNONEXISTENT', {
      cwd: searchDir,
    })
    expect(results).toHaveLength(0)
  })

  it('should respect maxResults limit', async () => {
    // 写入多行匹配
    const lines = Array.from({ length: 50 }, (_, i) => `match line ${i}`).join(
      '\n',
    )
    await fs.writeFile(path.join(searchDir, 'many.txt'), lines)

    const results = await service.searchWorkspace('match', {
      cwd: searchDir,
      maxResults: 5,
    })
    expect(results.length).toBeLessThanOrEqual(5)
  })

  it('should reject empty query', async () => {
    await expect(service.searchWorkspace('')).rejects.toThrow()
  })

  it('should return empty session results when no projects dir exists', async () => {
    const { results } = await service.searchSessions('test')
    expect(results).toEqual([])
  })
})

// ─── Scheduled Tasks API integration ────────────────────────────────────────

describe('Scheduled Tasks API', () => {
  // 直接测试 handler 函数，不需要启动完整服务器
  let handleScheduledTasksApi: (
    req: Request,
    url: URL,
    segments: string[],
  ) => Promise<Response>

  beforeEach(async () => {
    tmpDir = await createTmpDir()
    process.env.CLAUDE_CONFIG_DIR = tmpDir

    // 动态导入以获取最新的环境变量
    const mod = await import('../api/scheduled-tasks.js')
    handleScheduledTasksApi = mod.handleScheduledTasksApi
  })

  afterEach(async () => {
    if (originalConfigDir) {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    } else {
      delete process.env.CLAUDE_CONFIG_DIR
    }
    await cleanupTmpDir(tmpDir)
  })

  it('should list empty tasks via GET', async () => {
    const req = new Request('http://localhost/api/scheduled-tasks', {
      method: 'GET',
    })
    const url = new URL(req.url)
    const resp = await handleScheduledTasksApi(req, url, [
      'api',
      'scheduled-tasks',
    ])
    const body = (await resp.json()) as { tasks: unknown[] }
    expect(resp.status).toBe(200)
    expect(body.tasks).toEqual([])
  })

  for (const [kind, change] of [
    ['cron', { cron: '0 18 * * *' }],
    ['cron', { cron: 'invalid' }],
    ['cron', { recurring: false }],
    ['cron', { cron: '0 18 * * *', recurring: false }],
    ['once', { cron: '0 18 * * *' }],
    ['once', { recurring: true }],
  ] as const) {
    it(`rejects an independent mirror change on ${kind}: ${JSON.stringify(change)}`, async () => {
      const service = new CronService()
      const schedule = kind === 'cron'
        ? { kind, expression: '0 9 * * *', timeZone: 'UTC' }
        : { kind, runAt: '2099-01-01T11:00:00Z', timeZone: 'UTC' }
      const task = await service.createTask({ prompt: 'Check', cron: '0 9 * * *', schedule, sourceSessionId: 'fixture' })
      const file = path.join(tmpDir, 'scheduled_tasks.json')
      const original = await fs.readFile(file)
      const url = new URL('http://localhost/api/scheduled-tasks/' + task.id)
      const put = (expectedRevision: number) => handleScheduledTasksApi(new Request(url, {
        method: 'PUT', body: JSON.stringify({ ...change, name: 'Rejected', expectedRevision }),
      }), url, ['api', 'scheduled-tasks', task.id])

      expect((await put(2)).status).toBe(409)
      const response = await put(1)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST', message: expect.stringContaining('schedule') })
      expect((await fs.readFile(file)).equals(original)).toBe(true)
      expect(await service.getTask(task.id)).toEqual(task)
    })
  }

  it('rejects restoring the completed one-shot via REST and tool updates until its instant changes', async () => {
    const { handleScheduledTaskToolsApi } = await import('../api/scheduledTaskTools.js')
    const schedule = { kind: 'once', runAt: '2099-11-01T01:30:00-04:00', timeZone: 'America/New_York' }
    const same = { kind: 'once', runAt: '2099-11-01T05:30:00.000Z', timeZone: 'UTC' }
    const completedAt = '2020-01-01T00:00:00Z'
    const task = {
      id: 'done', prompt: 'Old', cron: '', createdAt: 1, schedule, enabled: false, completedAt,
      execution: { kind: 'session', targetSessionId: 'fixture' }, permissionMode: 'ask',
    }
    const file = path.join(tmpDir, 'scheduled_tasks.json')
    const original = Buffer.from(JSON.stringify({ tasks: [task] }) + '\r\n')
    await fs.writeFile(file, original)
    const url = new URL('http://localhost/api/scheduled-tasks/done')
    const put = (body: object) => handleScheduledTasksApi(new Request(url, {
      method: 'PUT', body: JSON.stringify(body),
    }), url, ['api', 'scheduled-tasks', task.id])
    const tool = (changes: object, expectedRevision: number) => handleScheduledTaskToolsApi(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ action: 'update', id: task.id, changes, expectedRevision }),
    }), 'fixture')

    expect((await put({ enabled: true, expectedRevision: 2 })).status).toBe(409)
    for (const response of [
      await put({ enabled: true }),
      await put({ enabled: true, schedule, expectedRevision: 1 }),
      await put({ enabled: true, recurring: true, cron: '0 9 * * *' }),
      await tool({ enabled: true, schedule: same }, 1),
    ]) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
    }
    expect((await fs.readFile(file)).equals(original)).toBe(true)
    const edited = await put({ schedule: same, expectedRevision: 1 })
    expect(await edited.json()).toMatchObject({ task: { schedule: same, completedAt, scheduleState: 'completed', revision: 2 } })
    expect((await tool({ enabled: true }, 2)).status).toBe(400)

    // The other occurrence of 01:30 in a DST overlap is a different instant.
    const later = { ...schedule, runAt: '2099-11-01T01:30:00-05:00' }
    const moved = await put({ schedule: later, recurring: false, expectedRevision: 2 })
    expect(await moved.json()).toMatchObject({ task: { schedule: later, scheduleState: 'paused', revision: 3 } })
    expect((await put({ enabled: true, expectedRevision: 2 })).status).toBe(409)
    const resumed = await put({ enabled: true, expectedRevision: 3 })
    expect(await resumed.json()).toMatchObject({ task: {
      scheduleState: 'active', nextRunAt: Date.parse(later.runAt), revision: 4,
      execution: task.execution, permissionMode: 'ask',
    } })
  })

  for (const [name, document] of [
    ['future array', { schemaVersion: 2, tasks: [] }],
    ['future map', { schemaVersion: 2, tasks: { future: { name: 'keep' } } }],
    ['future null list', { schemaVersion: 2, tasks: null }],
    ['future missing list', { schemaVersion: 2, byId: { future: 'keep' } }],
    ['invalid root', []],
    ['missing legacy list', { extra: 'keep' }],
    ['invalid v1 list', { schemaVersion: 1, tasks: {} }],
    ['invalid v1 record', { schemaVersion: 1, tasks: [null] }],
  ] as const) {
    it(`rejects ${name} task storage on GET and POST without changing the file`, async () => {
      const file = path.join(tmpDir, 'scheduled_tasks.json')
      const original = Buffer.from('\uFEFF' + JSON.stringify(document, null, 2) + '\r\n')
      await fs.writeFile(file, original)
      const url = new URL('http://localhost/api/scheduled-tasks')
      const segments = ['api', 'scheduled-tasks']
      const read = await handleScheduledTasksApi(new Request(url), url, segments)
      const create = await handleScheduledTasksApi(new Request(url, {
        method: 'POST', body: JSON.stringify({ cron: '0 9 * * *', prompt: 'Review' }),
      }), url, segments)

      expect((await fs.readFile(file)).equals(original)).toBe(true)
      expect([read.status, create.status]).toEqual([500, 500])
    })
  }

  it('exposes notification readiness without exposing or mutating adapter configuration', async () => {
    const config = { telegram: { botToken: 'fake-secret', allowedUsers: [7] }, feishu: { appId: 'private-app', appSecret: 'private-secret', pairedUsers: [{ userId: 'private-user' }] }, futureField: { keep: true } }
    const file = path.join(tmpDir, 'adapters.json')
    const original = JSON.stringify(config)
    await fs.writeFile(file, original)
    const url = new URL('http://localhost/api/scheduled-tasks/notification-capabilities')
    const segments = ['api', 'scheduled-tasks', 'notification-capabilities']
    const response = await handleScheduledTasksApi(new Request(url), url, segments)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ channels: { desktop: true, feishu: true, telegram: true } })
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const denied = await handleScheduledTasksApi(new Request(url, { method }), url, segments)
      expect(denied.status).toBe(405)
    }
    expect(await fs.readFile(file, 'utf8')).toBe(original)
  })

  const submitCreation = (query: string, body: object = { prompt: 'Review', cron: '0 9 * * *' }) => {
    const url = new URL('http://localhost/api/scheduled-tasks' + query)
    return handleScheduledTasksApi(new Request(url, {
      method: 'POST', body: JSON.stringify(body),
    }), url, ['api', 'scheduled-tasks'])
  }

  it('serializes creation retries, returns the current revision and never restores a deleted task', async () => {
    const query = '?requestId=' + crypto.randomUUID()
    const results = await Promise.all([submitCreation(query), submitCreation(query)])
    expect(results.map(result => result.status)).toEqual([201, 201])
    const [first, retry] = await Promise.all(results.map(async result => (await result.json()).task))
    expect(retry).toEqual(first)
    expect(first).not.toHaveProperty('requestId')
    const service = new CronService()
    expect(await service.listTasks()).toHaveLength(1)
    const edited = await service.updateTask(first.id, { name: 'Kept edit', enabled: false })
    const file = path.join(tmpDir, 'scheduled_tasks.json')
    const saved = await fs.readFile(file)
    const replay = await submitCreation(query, { cron: '0 9 * * *', prompt: ' Review ' })
    expect((await replay.json()).task).toEqual(edited)
    expect((await submitCreation(query, { prompt: 'Other', cron: '0 9 * * *' })).status).toBe(409)
    expect(await fs.readFile(file)).toEqual(saved)
    await service.deleteTask(first.id)
    const removed = await fs.readFile(file)
    expect((await submitCreation(query)).status).toBe(409)
    expect(await fs.readFile(file)).toEqual(removed)
    expect(await service.listTasks()).toEqual([])
  })

  it('keeps independent creation requests and unkeyed legacy clients separate on a legacy file', async () => {
    const file = path.join(tmpDir, 'scheduled_tasks.json')
    const old = { id: '12345678', prompt: 'Old', cron: '00 09 * * 7', recurring: false, createdAt: 1 }
    const creations = { 'session:old': { input: '{}', taskId: old.id } }
    await fs.writeFile(file, JSON.stringify({ tasks: [old], creations, extension: { keep: true } }))
    for (const query of ['', '', '?requestId=' + crypto.randomUUID(), '?requestId=' + crypto.randomUUID()]) {
      expect((await submitCreation(query)).status).toBe(201)
    }
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(saved).toMatchObject({ schemaVersion: 1, extension: { keep: true }, creations })
    expect(saved.tasks[0]).toEqual({ ...old, revision: 1 })
    expect(new Set(saved.tasks.map((task: { id: string }) => task.id)).size).toBe(5)
    expect(Object.keys(saved.creations)).toHaveLength(3)
  })

  it('rejects invalid or duplicate creation IDs without silently creating an unkeyed task', async () => {
    const id = crypto.randomUUID()
    for (const query of ['?requestId=', '?requestId=bad', '?requestId=' + id + '&requestId=' + id]) {
      expect((await submitCreation(query)).status).toBe(400)
    }
    expect((await submitCreation('', { prompt: 'Review', cron: '0 9 * * *', requestId: id })).status).toBe(400)
    expect(await new CronService().listTasks()).toEqual([])
  })

  it('refuses a keyed creation if its receipt storage cannot be trusted', async () => {
    const id = crypto.randomUUID()
    const file = path.join(tmpDir, 'scheduled_tasks.json')
    for (const creations of [[], null, { [':' + id]: null }]) {
      const bytes = Buffer.from(JSON.stringify({ tasks: [], creations }))
      await fs.writeFile(file, bytes)
      expect((await submitCreation('?requestId=' + id)).status).toBe(500)
      expect(await fs.readFile(file)).toEqual(bytes)
    }
  })

  it('should create a task via POST', async () => {
    const req = new Request('http://localhost/api/scheduled-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cron: '0 9 * * *',
        prompt: 'Daily review',
        recurring: true,
        model: 'provider-fast',
        providerId: 'provider-a',
      }),
    })
    const url = new URL(req.url)
    const resp = await handleScheduledTasksApi(req, url, [
      'api',
      'scheduled-tasks',
    ])
    const body = (await resp.json()) as {
      task: { id: string; prompt: string; model?: string; providerId?: string }
    }
    expect(resp.status).toBe(201)
    expect(body.task.id).toBeDefined()
    expect(body.task.prompt).toBe('Daily review')
    expect(body.task.model).toBe('provider-fast')
    expect(body.task.providerId).toBe('provider-a')
  })

  it('should CRUD a full lifecycle', async () => {
    // Create
    const createReq = new Request('http://localhost/api/scheduled-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 9 * * *', prompt: 'Test task' }),
    })
    const createResp = await handleScheduledTasksApi(
      createReq,
      new URL(createReq.url),
      ['api', 'scheduled-tasks'],
    )
    const { task } = (await createResp.json()) as {
      task: { id: string; prompt: string }
    }

    // Update
    const updateReq = new Request(
      `http://localhost/api/scheduled-tasks/${task.id}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Updated task' }),
      },
    )
    const updateResp = await handleScheduledTasksApi(
      updateReq,
      new URL(updateReq.url),
      ['api', 'scheduled-tasks', task.id],
    )
    const updated = (await updateResp.json()) as {
      task: { id: string; prompt: string }
    }
    expect(updated.task.prompt).toBe('Updated task')

    // Delete
    const deleteReq = new Request(
      `http://localhost/api/scheduled-tasks/${task.id}`,
      { method: 'DELETE' },
    )
    const deleteResp = await handleScheduledTasksApi(
      deleteReq,
      new URL(deleteReq.url),
      ['api', 'scheduled-tasks', task.id],
    )
    expect(deleteResp.status).toBe(200)

    // Verify empty
    const listReq = new Request('http://localhost/api/scheduled-tasks', {
      method: 'GET',
    })
    const listResp = await handleScheduledTasksApi(
      listReq,
      new URL(listReq.url),
      ['api', 'scheduled-tasks'],
    )
    const list = (await listResp.json()) as { tasks: unknown[] }
    expect(list.tasks).toHaveLength(0)
  })
})
