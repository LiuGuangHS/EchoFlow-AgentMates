import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { createOfflineTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createQualityGateSandbox, type QualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { teamPlanRecordSchema } from '../../shared/teamPlan.js'
import { getTeamDir, readTeamFile, writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { readTeamPlan } from '../../utils/swarm/teamPlanStore.js'
import { beginTaskListLifecycle, createTask, deleteTask, getTask, getTaskPath, getTasksDir, listTasks, updateTask } from '../../utils/tasks.js'
import * as mailbox from '../../utils/teammateMailbox.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { conversationService } from './conversationService.js'
import { forgetTeamPlanRuntimesForTests, launchTeamPlanRuntime, rehydrateTeamPlanRuntime, setTeamRuntimeTimingForTests } from './teamPlanRuntime.js'
import { memberControl } from './teamRuntimeControl.js'

const teamName = 'task-dependencies'
const parentId = 'lead'
const taskFile = (id: string) => getTaskPath(teamName, id)
const member = () => memberControl(readTeamFile(teamName)!.members[0]!)
let sandbox: QualityGateSandbox
let originalEnv: NodeJS.ProcessEnv
let sent: string[]
let output: (message: unknown) => void

beforeEach(() => {
  originalEnv = { ...process.env }
  sandbox = createQualityGateSandbox({
    label: teamName, source: createOfflineTestEnvironment({}),
    envOverrides: { NODE_ENV: 'test' },
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, sandbox.env)
  sent = []
  // Drive real supervisor ticks and receipts with only the SDK boundary stubbed.
  vi.useFakeTimers()
  setTeamRuntimeTimingForTests({ unblockedTaskWakeDelayMs: 0 })
  spyOn(conversationService, 'hasSession').mockReturnValue(true)
  spyOn(conversationService, 'startSession').mockResolvedValue(undefined)
  spyOn(conversationService, 'stopSessionAndWait').mockResolvedValue(undefined)
  spyOn(conversationService, 'requestControl').mockResolvedValue({})
  spyOn(conversationService, 'onOutput').mockImplementation((_, callback) => { output = callback })
  spyOn(conversationService, 'sendMessage').mockImplementation(async (id, text, _, options) => {
    if (options?.canSend && !options.canSend()) return false
    options?.onCommitted?.()
    if (id !== parentId) sent.push(text)
    return true
  })
})

afterEach(async () => {
  try {
    forgetTeamPlanRuntimesForTests()
    await migrationMaintenance.drain()
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    setTeamRuntimeTimingForTests(null)
    mock.restore()
    vi.clearAllTimers()
    vi.useRealTimers()
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    sandbox.cleanup()
  }
})

async function launch() {
  const createdAt = Date.now()
  await writeTeamFileAsync(teamName, {
    name: teamName, leadAgentId: `team-lead@${teamName}`, leadSessionId: parentId, createdAt, members: [],
  })
  await beginTaskListLifecycle(teamName, { teamName, leadSessionId: parentId, createdAt })
  const leaderRuntime = { providerId: 'fixture', modelId: 'fixture' }
  const members = [{
    id: 'analyst', name: 'analyst', agentType: 'research', runtime: leaderRuntime,
    prompt: 'Review the inventory', agentSnapshot: { systemPrompt: 'Read only' },
  }]
  const tasks = [
    { id: 'inventory', subject: 'Inventory', dependencies: [] },
    { id: 'review', subject: 'Review', ownerId: 'analyst', dependencies: ['inventory'] },
  ]
  const plan = teamPlanRecordSchema.parse({
    schemaVersion: 1, planId: 'plan', sessionId: parentId, teamName, revision: 2, state: 'launching',
    incarnationId: createHash('sha256').update(JSON.stringify([teamName, parentId, createdAt])).digest('hex'),
    workDir: sandbox.home, members, tasks, leaderRuntime, createdAt, updatedAt: createdAt,
    approvedSnapshot: { revision: 1, members, tasks, leaderRuntime, approvedAt: createdAt, requestId: 'approve' },
  })
  const path = join(getTeamDir(teamName), 'plan.json')
  await fs.writeFile(path, JSON.stringify(plan))
  const { memberIds } = await launchTeamPlanRuntime(plan)
  const running = teamPlanRecordSchema.parse({ ...plan, revision: 3, state: 'running', launch: { status: 'running', memberIds } })
  await fs.writeFile(path, JSON.stringify(running))
  return running
}

async function tick() {
  vi.advanceTimersByTime(250)
  await migrationMaintenance.drain()
}

async function idle() {
  output({ type: 'result', is_error: false, result: 'Done' })
  await migrationMaintenance.drain()
  expect(member().isActive).toBe(false)
}

async function mail(from: string, text: string) {
  expect(await mailbox.writeToMailbox('analyst', { from, text, timestamp: new Date().toISOString() }, teamName)).toBe(true)
}

function failRead(id: string, duringSetup = false) {
  let faults = 0
  const readFile = fs.readFile
  const read = spyOn(fs, 'readFile').mockImplementation(new Proxy(readFile, {
    async apply(fn, receiver, args) {
      const data = await Reflect.apply(fn, receiver, args)
      if (args[0] === taskFile(id)) {
        // Let the launch write both ends of the edge before faulting its first readiness read.
        const task = JSON.parse(String(data))
        if (duringSetup || task.blocks.length || task.blockedBy.length) {
          faults++
          throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
        }
      }
      return data
    },
  }))
  return () => {
    read.mockRestore()
    expect(faults).toBeGreaterThan(0)
  }
}

test('launch cannot replace an unreadable existing dependency with a new task', async () => {
  await createTask(teamName, {
    subject: 'Inventory', description: '', status: 'pending', blockedBy: [], blocks: [],
    metadata: { teamPlanId: 'plan', teamPlanTaskId: 'inventory' },
  })
  const restore = failRead('1', true)
  await expect(launch()).rejects.toThrow('Cannot read all existing tasks')
  restore()
  expect(sent).toEqual([])
  expect((await listTasks(teamName)).map(task => task.id)).toEqual(['1'])
})

test('an unreadable task during setup cannot drop its approved dependency', async () => {
  const restore = failRead('2', true)
  await expect(launch()).rejects.toThrow('Cannot record dependencies')
  restore()
  expect(sent).toEqual([])
  await launchTeamPlanRuntime((await readTeamPlan(teamName))!)
  const tasks = await listTasks(teamName)
  const upstream = tasks.find(task => task.subject === 'Inventory')!
  expect(tasks).toHaveLength(2)
  expect(tasks.find(task => task.subject === 'Review')?.blockedBy).toEqual([upstream.id])
  await tick()
  expect(sent).toEqual([])
  await updateTask(teamName, upstream.id, { status: 'completed' })
  await tick()
  expect(sent).toHaveLength(1)
})

test('a directory EIO after setup cannot turn an assignment into a taskless launch', async () => {
  const readdir = fs.readdir
  let failed = false
  const read = spyOn(fs, 'readdir').mockImplementation(new Proxy(readdir, {
    async apply(fn, receiver, args) {
      const files = await Reflect.apply(fn, receiver, args)
      if (args[0] === getTasksDir(teamName) && files.some(file => String(file) === '2.json')) {
        failed = true
        throw Object.assign(new Error('fixture directory failure'), { code: 'EIO' })
      }
      return files
    },
  }))
  await launch()
  read.mockRestore()
  expect(failed).toBe(true)
  expect(sent).toEqual([])
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  expect(sent).toHaveLength(1)
})

test.each(['1', '2'])('launch defers the brief when task #%s cannot be read', async id => {
  const restore = failRead(id)
  await launch()
  restore()
  expect(sent).toEqual([])
  expect(member().awaitingDependencies).toBe(true)
  await tick()
  expect(sent).toEqual([])
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('#2 Review')
})

test.each(['upstream EIO', 'assignment EIO', 'missing assignment'])('recovery rechecks task ids after %s', async fault => {
  const plan = await launch()
  forgetTeamPlanRuntimesForTests()
  const original = await fs.readFile(taskFile('2'))
  if (fault === 'missing assignment') await fs.unlink(taskFile('2'))
  const restore = fault === 'missing assignment' ? undefined : failRead(fault === 'upstream EIO' ? '1' : '2')
  expect(await rehydrateTeamPlanRuntime(plan)).toBe(true)
  restore?.()
  if (fault === 'missing assignment') await fs.writeFile(taskFile('2'), original)
  await tick()
  expect(sent).toEqual([])
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('"id":"2"')
  expect(sent[0]).toContain('"dependencies":["1"]')
})

test('a refused user wake cannot cache an incomplete task mapping across recovery', async () => {
  const plan = await launch()
  forgetTeamPlanRuntimesForTests()
  const restore = failRead('1')
  expect(await rehydrateTeamPlanRuntime(plan)).toBe(true)
  await mail('user', 'Check in now')
  const send = spyOn(conversationService, 'sendMessage').mockResolvedValueOnce(false)
  await tick()
  expect(send.mock.calls.at(-1)?.[1]).toContain('Check in now')
  expect(send.mock.calls.at(-1)?.[1]).toContain('"dependencies":["1"]')
  expect(sent).toEqual([])
  restore()
  await tick()
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Check in now')
  expect(sent[0]).toContain('"dependencies":["1"]')
})

test('a user wake keeps the verified brief when a later read fails after restart', async () => {
  const plan = await launch()
  forgetTeamPlanRuntimesForTests()
  expect(await rehydrateTeamPlanRuntime(plan)).toBe(true)
  const original = await fs.readFile(taskFile('1'))
  await fs.writeFile(taskFile('1'), '{')
  await mail('user', 'Check in now')
  await tick()
  await fs.writeFile(taskFile('1'), original)
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('"dependencies":["1"]')
  expect(sent[0]).not.toContain('Ready now')
})

test.each(['EIO', 'invalid JSON', 'invalid schema', 'missing file', 'wrong id'])('a held handoff waits through %s and recovery', async fault => {
  await launch()
  await mail('team-lead', 'Inventory handoff')
  const original = await fs.readFile(taskFile('1'))
  if (fault === 'missing file') await fs.unlink(taskFile('1'))
  if (fault === 'invalid JSON') await fs.writeFile(taskFile('1'), '{')
  if (fault === 'invalid schema') await fs.writeFile(taskFile('1'), '{"status":"completed"}')
  if (fault === 'wrong id') await fs.writeFile(taskFile('1'), JSON.stringify({ ...JSON.parse(original.toString()), id: '9', status: 'completed' }))
  const restore = fault === 'EIO' ? failRead('1') : undefined
  await tick()
  restore?.()
  expect(sent).toEqual([])
  expect(await mailbox.readUnreadMessages('analyst', teamName)).toHaveLength(1)
  await fs.writeFile(taskFile('1'), original)
  await tick()
  expect(sent).toEqual([])
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  await idle()
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Ready now')
  expect(sent[0]).toContain('Inventory handoff')
  expect(await mailbox.readUnreadMessages('analyst', teamName)).toEqual([])
})

test('deleting the blocker removes the edge and releases the waiting brief once', async () => {
  await launch()
  expect(await deleteTask(teamName, '1')).toBe(true)
  expect((await getTask(teamName, '2'))?.blockedBy).toEqual([])
  await tick()
  await idle()
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('#2 Review')
})

test('a user can wake the member during EIO, but the idle task wake waits for completion', async () => {
  await launch()
  const restore = failRead('1')
  await mail('user', 'Check in now')
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Check in now')
  expect(sent[0]).toContain('Review the inventory')
  await idle()
  await tick()
  restore()
  expect(sent).toHaveLength(1)
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  await idle()
  await tick()
  expect(sent).toHaveLength(2)
  expect(sent[1]).toContain('Task #2 assigned to you is now ready')
  expect(sent[1]).not.toContain('Review the inventory')
})

test('a refused delivery retries only after another verified readiness check', async () => {
  await launch()
  await mail('team-lead', 'Inventory handoff')
  await updateTask(teamName, '1', { status: 'completed' })
  spyOn(conversationService, 'sendMessage').mockResolvedValueOnce(false)
  await tick()
  expect(member().mailDelivery).toBeUndefined()
  expect(member().awaitingDependencies).toBe(true)
  const restore = failRead('1')
  await tick()
  restore()
  expect(sent).toEqual([])
  expect(await mailbox.readUnreadMessages('analyst', teamName)).toHaveLength(1)
  await tick()
  await idle()
  await tick()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Inventory handoff')
})

test.each(['live', 'restart'])('%s receipt repair during a bad read never replays the accepted brief', async mode => {
  const plan = await launch()
  await mail('team-lead', 'Inventory handoff')
  await updateTask(teamName, '1', { status: 'completed' })
  spyOn(mailbox, 'markMessagesAsReadByPredicate').mockResolvedValueOnce(false)
  await tick()
  expect(member().mailDelivery?.state).toBe('accepted')
  const original = await fs.readFile(taskFile('1'))
  await fs.writeFile(taskFile('1'), '{')
  if (mode === 'restart') {
    forgetTeamPlanRuntimesForTests()
    expect(await rehydrateTeamPlanRuntime(plan)).toBe(true)
  }
  await tick()
  expect(member().mailDelivery).toBeUndefined()
  expect(await mailbox.readUnreadMessages('analyst', teamName)).toEqual([])
  await fs.writeFile(taskFile('1'), original)
  if (mode === 'live') await idle()
  await tick()
  expect(sent).toHaveLength(1)
})

test('an uncertain delivery stays frozen across restart and dependency recovery', async () => {
  const plan = await launch()
  await mail('user', 'Check in now')
  const send = spyOn(conversationService, 'sendMessage').mockRejectedValueOnce(new Error('unknown delivery'))
  const error = spyOn(console, 'error').mockImplementation(() => {})
  await tick()
  expect(error).toHaveBeenCalled()
  expect(member().mailDelivery?.state).toBe('sending')
  forgetTeamPlanRuntimesForTests()
  const restore = failRead('1')
  expect(await rehydrateTeamPlanRuntime(plan)).toBe(true)
  await tick()
  restore()
  await updateTask(teamName, '1', { status: 'completed' })
  await tick()
  expect(send.mock.calls.filter(([id]) => id !== parentId)).toHaveLength(1)
  expect(member().mailDelivery?.state).toBe('sending')
})
