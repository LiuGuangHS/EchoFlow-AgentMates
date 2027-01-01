import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import * as app from '../state/AppState.js'
import * as lockfile from '../utils/lockfile.js'
import {
  beginTaskListLifecycle,
  clearLeaderTeamName,
  createTask,
  getTasksDir,
  notifyTasksUpdated,
  setLeaderTeamName,
  updateTask,
  type Task,
} from '../utils/tasks.js'
import { useTasksV2 } from './useTasksV2.js'

const originalDir = process.env.CLAUDE_CONFIG_DIR
const originalEnabled = process.env.CLAUDE_CODE_ENABLE_TASKS
const done: Omit<Task, 'id'> = {
  subject: 'Fixture', description: '', status: 'completed', blocks: [], blockedBy: [],
}
const file = (name: string, list = 'alpha') => join(getTasksDir(list), name)
const read = (name: string, list?: string) => readFile(file(name, list), 'utf8')
let dir: string
let unsubscribe: (() => void) | undefined
let snapshot: () => Task[] | undefined
let changed: ReturnType<typeof Promise.withResolvers<void>>
let hideTimer: () => () => void | Promise<void>

async function published(action: () => void) {
  changed = Promise.withResolvers<void>()
  action()
  await changed.promise
}

const refresh = () => published(() => vi.advanceTimersByTime(50))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-task-hide-'))
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CLAUDE_CODE_ENABLE_TASKS = '1'
  setLeaderTeamName('alpha')
  await createTask('alpha', { ...done, status: 'pending' })
  await createTask('beta', { ...done, subject: 'Beta' })

  // Drive the hook's real subscription, including callbacks already queued
  // when clearTimeout or unsubscribe runs.
  spyOn(app, 'useAppState').mockReturnValue(undefined)
  spyOn(React, 'useSyncExternalStore').mockImplementation((subscribe, getSnapshot) => {
    unsubscribe = subscribe(() => changed.resolve())
    snapshot = getSnapshot as () => Task[] | undefined
    return getSnapshot()
  })
  vi.useFakeTimers()
  await published(useTasksV2)
  await updateTask('alpha', '1', { status: 'completed' })
  const clock = spyOn(globalThis, 'setTimeout')
  hideTimer = () => {
    const callback = clock.mock.calls.findLast(([, delay]) => delay === 5000)?.[0]
    if (typeof callback !== 'function') throw new Error('Missing task hide timer')
    return callback as () => void | Promise<void>
  }
  await refresh()
})

afterEach(async () => {
  unsubscribe?.()
  unsubscribe = undefined
  clearLeaderTeamName()
  mock.restore()
  vi.clearAllTimers()
  vi.useRealTimers()
  if (originalDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalDir
  if (originalEnabled === undefined) delete process.env.CLAUDE_CODE_ENABLE_TASKS
  else process.env.CLAUDE_CODE_ENABLE_TASKS = originalEnabled
  await rm(dir, { recursive: true, force: true })
})

test('a late timer cannot clear a newly completed task or cancel the replacement timer', async () => {
  const stale = hideTimer()
  await createTask('alpha', done)
  await published(stale)
  expect(snapshot()?.map(task => task.id).sort()).toEqual(['1', '2'])
  const replacement = hideTimer()
  expect(replacement).not.toBe(stale)
  await stale()
  await published(replacement)
  expect(snapshot()).toBeUndefined()
  expect(await read('.revision')).toBe('4')
})

test('an unchanged refresh keeps the original five-second deadline', async () => {
  const original = hideTimer()
  notifyTasksUpdated()
  await refresh()
  expect(hideTimer()).toBe(original)
  vi.advanceTimersByTime(4949)
  expect(JSON.parse(await read('1.json')).status).toBe('completed')
  await published(() => vi.advanceTimersByTime(1))
  expect(snapshot()).toBeUndefined()
  expect(await createTask('alpha', done)).toBe('2')
})

test('reopening and completing the same ID starts a new delay', async () => {
  const stale = hideTimer()
  await updateTask('alpha', '1', { status: 'pending' })
  await updateTask('alpha', '1', { status: 'completed' })
  await published(stale)
  expect(await read('.revision')).toBe('4')
  expect(snapshot()).toMatchObject([{ id: '1', status: 'completed' }])
  expect(hideTimer()).not.toBe(stale)
})

test('each team gets its own delay, including a switch back before the old callback runs', async () => {
  const alpha = hideTimer()
  setLeaderTeamName('beta')
  await refresh()
  expect(snapshot()?.[0]?.subject).toBe('Beta')
  const beta = hideTimer()
  expect(beta).not.toBe(alpha)
  setLeaderTeamName('alpha')
  await refresh()
  const current = hideTimer()
  expect(current).not.toBe(beta)
  await alpha()
  await beta()
  expect(JSON.parse(await read('1.json')).subject).toBe('Fixture')
  await published(current)
  expect(snapshot()).toBeUndefined()
  expect(JSON.parse(await read('1.json', 'beta')).subject).toBe('Beta')
})

test('a new team generation with the same name and IDs invalidates the timer', async () => {
  const stale = hideTimer()
  await beginTaskListLifecycle('alpha', { teamName: 'alpha', createdAt: 123 })
  await published(stale)
  expect(snapshot()).toMatchObject([{ id: '1' }])
  expect(await read('.revision')).toBe('2')
})

test('the team can change while the timer is waiting for the task list lock', async () => {
  const lock = lockfile.lock
  const released = Promise.withResolvers<void>()
  spyOn(lockfile, 'lock').mockImplementation(async (path, options) => {
    const release = await lock(path, options)
    if (path !== file('.lock')) return release
    setLeaderTeamName('beta')
    return async () => {
      await release()
      released.resolve()
    }
  })
  const fire = hideTimer()
  const clearing = fire()
  await released.promise
  await clearing
  await refresh()
  expect(snapshot()?.[0]?.subject).toBe('Beta')
  expect(JSON.parse(await read('1.json')).status).toBe('completed')
})

test.each([
  ['reopened', '1.json', JSON.stringify({ ...done, id: '1', status: 'in_progress' })],
  ['new pending', '2.json', JSON.stringify({ ...done, id: '2', status: 'pending' })],
  ['newly hidden', '1.json', JSON.stringify({ ...done, id: '1', metadata: { _internal: true } })],
  ['damaged', '1.json', '{broken'],
])('rechecks a %s task under lock even without a revision bump', async (_, name, raw) => {
  const lock = lockfile.lock
  spyOn(lockfile, 'lock').mockImplementation(async (path, options) => {
    if (path === file('.lock')) await writeFile(file(name), raw)
    return lock(path, options)
  })
  await published(hideTimer())
  expect(await read(name)).toBe(raw)
  expect(await read('.revision')).toBe('2')
  if (name === '2.json') {
    expect(snapshot()?.toSorted((a, b) => a.id.localeCompare(b.id))).toMatchObject([
      { id: '1' }, { id: '2', status: 'pending' },
    ])
  }
})

test.each(['completed', 'pending'])('only clears the visible completion beside a hidden %s task and damaged JSON', async status => {
  const hidden = JSON.stringify({ ...done, id: '2', status, metadata: { _internal: true } })
  await writeFile(file('2.json'), hidden)
  await writeFile(file('bad.json'), '{broken')
  await published(hideTimer())
  expect(snapshot()).toBeUndefined()
  await expect(read('1.json')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await read('2.json')).toBe(hidden)
  expect(await read('bad.json')).toBe('{broken')
})
