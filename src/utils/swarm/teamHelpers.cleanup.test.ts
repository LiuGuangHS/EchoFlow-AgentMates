import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamPlanService } from '../../server/services/teamPlanService.js'
import { beginTaskListLifecycle, createTask, getTasksDir, readTaskListLifecycleState } from '../tasks.js'
import { getTeamDir, readTeamFile, writeTeamFileAsync } from './teamHelpers.js'
import { ensureTeamDraft, mutateTeamPlan, readTeamPlan } from './teamPlanStore.js'

const team = 'cleanup-retry'
const saved = { home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR }
let root: string

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'team-cleanup-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
})

afterEach(async () => {
  if (saved.home === undefined) delete process.env.HOME
  else process.env.HOME = saved.home
  if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved.config
  await fs.rm(root, { recursive: true, force: true })
})

async function interruptedTeam() {
  const worktreePath = join(root, 'worker')
  await fs.mkdir(worktreePath)
  await beginTaskListLifecycle(team, { teamName: team, createdAt: 1, leadSessionId: 'session' })
  const member = {
    agentId: 'worker', name: 'worker', joinedAt: 1, tmuxPaneId: '', cwd: root,
    worktreePath, subscriptions: [], futureField: 'keep',
  }
  await writeTeamFileAsync(team, { name: team, createdAt: 1, leadAgentId: 'lead', leadSessionId: 'session', members: [member] })
  await createTask(team, { subject: 'final task', description: '', status: 'completed', blocks: [], blockedBy: [] })
  const draft = await ensureTeamDraft(team, 'session', { providerId: 'fixture', modelId: 'fixture' }, { workDir: root })
  const plan = await mutateTeamPlan(team, { ...draft, expectedRevision: draft.revision }, current => ({ ...current, state: 'interrupted' }))
  const action = {
    planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId,
    expectedRevision: plan.revision, requestId: 'end',
  }
  return { worktreePath, action, end: () => new TeamPlanService().action(team, 'end', action) }
}

test('retrying failed task removal leaves a reused worktree path alone', async () => {
  const { worktreePath, end } = await interruptedTeam()
  const remove = fs.rm
  const blocked = spyOn(fs, 'rm').mockImplementation(async (path, options) => {
    if (path === getTasksDir(team)) throw new Error('task removal blocked')
    await remove(path, options)
  })
  try {
    await expect(end()).rejects.toThrow('task removal blocked')
  } finally {
    blocked.mockRestore()
  }
  await expect(fs.stat(worktreePath)).rejects.toHaveProperty('code', 'ENOENT')
  expect(readTeamFile(team)?.members[0]).toMatchObject({ futureField: 'keep' })
  await fs.mkdir(worktreePath)
  const marker = join(worktreePath, 'new-owner')
  await fs.writeFile(marker, 'keep')
  expect((await end()).state).toBe('cancelled')
  expect(await fs.readFile(marker, 'utf8')).toBe('keep')
  expect((await readTaskListLifecycleState(team)).terminals).toHaveLength(1)
})

test('a blocked team subtree keeps the original plan and config available for retry', async () => {
  const { end, action } = await interruptedTeam()
  const dir = getTeamDir(team)
  const inbox = join(dir, 'inboxes')
  await fs.mkdir(inbox)
  await fs.writeFile(join(inbox, 'worker.json'), '[]')
  const remove = fs.rm
  const blocked = spyOn(fs, 'rm').mockImplementation(async (path, options) => {
    // A recursive rm can unlink the plan before it reaches the blocked child.
    if (path === dir) await remove(join(dir, 'plan.json'))
    if (path === dir || path === inbox) throw new Error('inbox removal blocked')
    await remove(path, options)
  })
  try {
    await expect(end()).rejects.toThrow('inbox removal blocked')
  } finally {
    blocked.mockRestore()
  }
  expect(await readTeamPlan(team)).toMatchObject({ planId: action.planId, pendingEnd: action })
  expect(readTeamFile(team)?.leadSessionId).toBe('session')
  const before = await readTaskListLifecycleState(team)
  expect(before.terminals).toHaveLength(1)
  expect((await end()).state).toBe('cancelled')
  await expect(fs.stat(dir)).rejects.toHaveProperty('code', 'ENOENT')
  expect(await readTaskListLifecycleState(team)).toEqual(before)
})

test('a late child blocking final directory removal restores the retry records without reclaimed paths', async () => {
  const { end, worktreePath, action } = await interruptedTeam()
  const dir = getTeamDir(team)
  const remove = fs.rm
  const lateChild = spyOn(fs, 'rm').mockImplementation(async (path, options) => {
    await remove(path, options)
    if (path === join(dir, 'config.json')) await fs.writeFile(join(dir, 'late'), 'fixture')
  })
  try {
    await expect(end()).rejects.toThrow('Failed to clean up Team directory')
  } finally {
    lateChild.mockRestore()
  }
  expect(await readTeamPlan(team)).toMatchObject({ planId: action.planId, pendingEnd: action })
  expect(readTeamFile(team)?.members[0]).toMatchObject({ futureField: 'keep' })
  await fs.mkdir(worktreePath)
  expect((await end()).state).toBe('cancelled')
  expect((await fs.stat(worktreePath)).isDirectory()).toBe(true)
  await expect(fs.stat(dir)).rejects.toHaveProperty('code', 'ENOENT')
})
