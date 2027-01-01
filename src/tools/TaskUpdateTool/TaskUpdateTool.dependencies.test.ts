import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import * as fs from 'fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { runToolUse } from '../../services/tools/toolExecution.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getTools } from '../../tools.js'
import * as hooks from '../../utils/hooks.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { ensureTeamDraft } from '../../utils/swarm/teamPlanStore.js'
import {
  blockTask, createTask, deleteTask, getTaskPath, getTasksDir, onTasksUpdated,
  readTaskListSnapshot, updateTask,
} from '../../utils/tasks.js'
import { clearDynamicTeamContext, getDynamicTeamContext, setDynamicTeamContext } from '../../utils/teammate.js'
import { TaskUpdateTool } from './TaskUpdateTool.js'

const teamName = 'task-commit'
const previousTeam = getDynamicTeamContext()
const savedEnv = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_TASK_LIST_ID: process.env.CLAUDE_CODE_TASK_LIST_ID,
  CLAUDE_CODE_ENABLE_TASKS: process.env.CLAUDE_CODE_ENABLE_TASKS,
  CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS,
}
let root: string
let notifications: number
let unsubscribe: () => void

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'task-commit-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.CLAUDE_CODE_TASK_LIST_ID = teamName
  process.env.CLAUDE_CODE_ENABLE_TASKS = '1'
  setDynamicTeamContext({
    agentId: 'analyst@task-commit', agentName: 'analyst', teamName, planModeRequired: false,
  })
  const task = { description: '', status: 'pending' as const, blocks: [], blockedBy: [] }
  await createTask(teamName, { ...task, subject: 'Inventory' })
  await createTask(teamName, { ...task, subject: 'Review' })
  notifications = 0
  unsubscribe = onTasksUpdated(() => { notifications++ })
})

afterEach(async () => {
  unsubscribe()
  setDynamicTeamContext(previousTeam)
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(root, { recursive: true, force: true })
})

async function runUpdate(input: Parameters<typeof TaskUpdateTool.call>[0]) {
  const state = getDefaultAppState()
  const context = createToolUseContext(state, { tools: getTools(state.toolPermissionContext) })
  const block: ToolUseBlock = {
    type: 'tool_use', id: crypto.randomUUID(), name: 'TaskUpdate', input, caller: { type: 'direct' },
  }
  const assistant = createAssistantMessage({ content: [block] })
  const updates = await Array.fromAsync(runToolUse(block, assistant, hasPermissionsToUseTool, context))
  const result = updates.find(update => update.message?.type === 'user')?.message
  if (result?.type !== 'user') throw new Error('Expected a TaskUpdate result')
  if (typeof result.toolUseResult === 'string') throw new Error(result.toolUseResult)
  return TaskUpdateTool.outputSchema.parse(result.toolUseResult)
}

async function snapshot() {
  const { tasks, revision } = await readTaskListSnapshot(teamName)
  return { tasks: tasks.sort((a, b) => a.id.localeCompare(b.id)), revision }
}

function blockedBy(id: string) {
  return {
    success: false, taskId: '2', updatedFields: [],
    error: expect.stringContaining(`Task #2 waits on #${id}`),
  }
}

test.each(['completed', 'in_progress'] as const)('rejects an unfinished dependency added together with %s', async status => {
  const before = await snapshot()
  using completion = spyOn(hooks, 'executeTaskCompletedHooks')
  const result = await runUpdate({ taskId: '2', status, addBlockedBy: ['1'] })
  expect({ result, after: await snapshot() }).toEqual({ result: blockedBy('1'), after: before })
  expect(notifications).toBe(0)
  expect(completion).not.toHaveBeenCalled()
})

test.each(['addBlockedBy', 'addBlocks'] as const)('rejects a self-dependency via %s before hooks', async field => {
  const before = await snapshot()
  using completion = spyOn(hooks, 'executeTaskCompletedHooks')
  expect(await runUpdate({ taskId: '2', status: 'completed', [field]: ['2'] })).toEqual(blockedBy('2'))
  expect(completion).not.toHaveBeenCalled()
  expect(await snapshot()).toEqual(before)
})

test('rechecks dependencies reopened by the completion hook before committing any fields', async () => {
  await blockTask(teamName, '1', '2')
  await updateTask(teamName, '1', { status: 'completed' })
  const before = await snapshot()
  expect(before.revision).toBe(4)
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await updateTask(teamName, '1', { status: 'pending' })
    yield {}
  })
  const result = await runUpdate({ taskId: '2', status: 'completed', owner: 'analyst', metadata: { done: true } })
  expect(completion).toHaveBeenCalledTimes(1)
  expect({ result, after: await snapshot() }).toEqual({
    result: blockedBy('1'),
    after: { revision: 5, tasks: [{ ...before.tasks[0], status: 'pending' }, before.tasks[1]] },
  })
})

test('a blocker attached in the hook cancels reciprocal writes from the request', async () => {
  const next = await createTask(teamName, {
    subject: 'Publish', description: '', status: 'pending', blocks: [], blockedBy: [],
  })
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await blockTask(teamName, '1', '2')
    yield {}
  })
  expect(await runUpdate({ taskId: '2', status: 'completed', addBlocks: [next] })).toEqual(blockedBy('1'))
  expect(completion).toHaveBeenCalledTimes(1)
  expect(await snapshot()).toMatchObject({
    revision: 4,
    tasks: [{ blocks: ['2'] }, { status: 'pending', blockedBy: ['1'], blocks: [] }, { blockedBy: [] }],
  })
})

test('a completion committed during the hook is not repeated or attributed to the caller', async () => {
  process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await updateTask(teamName, '2', { status: 'completed' })
    yield {}
  })
  expect(await runUpdate({ taskId: '2', status: 'completed' })).toMatchObject({
    success: true, updatedFields: [], taskListMutationRevision: 3,
  })
  expect(completion).toHaveBeenCalledTimes(1)
  expect(notifications).toBe(1)
  expect((await snapshot()).tasks[1]?.owner).toBeUndefined()
})

test.each(['missing', 'invalid JSON', 'invalid schema', 'wrong id', 'EIO'])(
  'rejects an added blocker that becomes unreadable after preflight (%s) and retries cleanly',
  async fault => {
    const blocker = await updateTask(teamName, '1', { status: 'completed' })
    const path = getTaskPath(teamName, '1')
    const before = await snapshot()
    let failRead = false
    let readUnderLock = false
    const readFile = fs.readFile
    using read = spyOn(fs, 'readFile').mockImplementation(new Proxy(readFile, {
      apply(fn, receiver, args) {
        if (failRead && args[0] === path) {
          failRead = false
          readUnderLock = existsSync(join(getTasksDir(teamName), '.lock.lock')) &&
            existsSync(getTaskPath(teamName, '2') + '.lock')
          throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
        }
        return Reflect.apply(fn, receiver, args)
      },
    }))
    using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
      if (fault === 'missing') await fs.unlink(path)
      if (fault === 'invalid JSON') await fs.writeFile(path, '{')
      if (fault === 'invalid schema') await fs.writeFile(path, '{"status":"completed"}')
      if (fault === 'wrong id') await fs.writeFile(path, JSON.stringify({ ...blocker, id: '9' }))
      if (fault === 'EIO') failRead = true
      yield {}
    })
    const input = { taskId: '2', status: 'completed' as const, addBlockedBy: ['1', '1'] }
    notifications = 0
    expect(await runUpdate(input)).toEqual(blockedBy('1'))
    expect(completion).toHaveBeenCalledTimes(1)
    expect(failRead).toBe(false)
    if (fault === 'EIO') expect(readUnderLock).toBe(true)
    expect(notifications).toBe(0)
    await fs.writeFile(path, JSON.stringify(blocker))
    expect(await snapshot()).toEqual(before)
    expect(await runUpdate(input)).toMatchObject({ success: true, taskListMutationRevision: 4 })
    expect(await snapshot()).toMatchObject({
      revision: 4, tasks: [{ blocks: ['2'] }, { status: 'completed', blockedBy: ['1'] }],
    })
  },
)

test('a blocker id that only matches through filename sanitization cannot certify completion', async () => {
  const id = 'other/id'
  const blocker = { ...(await snapshot()).tasks[0], id, status: 'completed' }
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await fs.writeFile(getTaskPath(teamName, id), JSON.stringify(blocker))
    await updateTask(teamName, '2', { blockedBy: [id] })
    yield {}
  })
  expect(await runUpdate({ taskId: '2', status: 'completed' })).toEqual(blockedBy(id))
  expect(completion).toHaveBeenCalledTimes(1)
  expect((await snapshot()).revision).toBe(3)
})

test('a target replaced with a different id in the hook cannot be completed', async () => {
  const before = await snapshot()
  const path = getTaskPath(teamName, '2')
  const replacement = JSON.stringify({ ...before.tasks[1], id: '9' })
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await fs.writeFile(path, replacement)
    yield {}
  })
  expect(await runUpdate({ taskId: '2', status: 'completed' })).toEqual({
    success: false, taskId: '2', updatedFields: [], error: 'Task not found',
  })
  expect(completion).toHaveBeenCalledTimes(1)
  expect(await fs.readFile(path, 'utf8')).toBe(replacement)
  expect((await snapshot()).revision).toBe(2)
})

test('a legal deletion in the hook removes the dependency before commit', async () => {
  await blockTask(teamName, '1', '2')
  await updateTask(teamName, '1', { status: 'completed' })
  using completion = spyOn(hooks, 'executeTaskCompletedHooks').mockImplementationOnce(async function* () {
    await deleteTask(teamName, '1')
    yield {}
  })
  expect(await runUpdate({ taskId: '2', status: 'completed' })).toMatchObject({
    success: true, taskListMutationRevision: 6, updatedFields: ['status'],
  })
  expect(completion).toHaveBeenCalledTimes(1)
  expect(await snapshot()).toMatchObject({
    revision: 6, tasks: [{ id: '2', status: 'completed', blockedBy: [] }],
  })
})

test('keeps lead overrides, description edits and repeated completions independent of readiness', async () => {
  const teammate = getDynamicTeamContext()
  clearDynamicTeamContext()
  expect(await runUpdate({ taskId: '2', status: 'completed', addBlockedBy: ['1'] })).toMatchObject({
    success: true, taskListMutationRevision: 3,
  })
  setDynamicTeamContext(teammate)
  process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
  using completion = spyOn(hooks, 'executeTaskCompletedHooks')
  expect(await runUpdate({ taskId: '2', description: 'Updated' })).toMatchObject({
    success: true, updatedFields: ['description'], taskListMutationRevision: 4,
  })
  const before = await snapshot()
  expect(await runUpdate({ taskId: '2', status: 'completed' })).toMatchObject({
    success: true, updatedFields: [], taskListMutationRevision: 4,
  })
  expect(completion).not.toHaveBeenCalled()
  expect(await snapshot()).toEqual(before)
})

test('an unapproved team plan still refuses execution before dependencies and hooks', async () => {
  await writeTeamFileAsync(teamName, {
    name: teamName, createdAt: 1, leadSessionId: 'lead', leadAgentId: 'leader', members: [],
  })
  await ensureTeamDraft(teamName, 'lead', { providerId: 'fixture', modelId: 'fixture' })
  using completion = spyOn(hooks, 'executeTaskCompletedHooks')
  expect(await runUpdate({ taskId: '2', status: 'completed', addBlockedBy: ['1'] })).toMatchObject({
    success: false, updatedFields: [], error: expect.stringContaining('awaiting human review'),
  })
  expect(completion).not.toHaveBeenCalled()
  expect((await snapshot()).revision).toBe(2)
})
