import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '../api/connectionLifetime'
import { resetDesktopNotificationsForTests, setNativeNotificationSenderForTests } from '../lib/desktopNotifications'
import { DESKTOP_PERSISTENCE_VERSION_KEY } from '../lib/legacyPreferenceMigration'
import type { TaskRun } from '../types/task'
import { useScheduledTaskDesktopNotifications } from './useScheduledTaskDesktopNotifications'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('../api/client', () => ({
  api: { get },
  getDefaultBaseUrl: () => 'http://127.0.0.1:3456',
}))
vi.mock('../lib/desktopRuntime', () => ({
  whenDesktopServerReady: async () => {},
  isDesktopRuntime: () => desktop,
  getServerBaseUrl: () => serverUrl,
  isLoopbackServerUrl: (url: string) => new URL(url).hostname === '127.0.0.1',
}))
vi.mock('../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ desktopNotificationsEnabled: true }) },
}))
vi.mock('../lib/desktopHost', () => ({ getDesktopHost: () => { throw Error('Unexpected native host access') } }))

const start = Date.parse('2026-05-03T00:00:30Z')
const idsKey = 'agentmates.notifiedDesktopTaskRuns.v1'
const scanKey = 'agentmates.scheduledTaskNotificationScan.v1'
const scan = (scope = '') => JSON.parse(localStorage.getItem(scanKey + scope)!)
const ids = (scope = ''): string[] => JSON.parse(localStorage.getItem(idsKey + scope) ?? '[]')
const tasks = ['one', 'two', 'three'].map(id => ({
  id, name: id, notification: { enabled: true, channels: ['desktop'] },
}))
const rows: TaskRun[] = []
const sent: string[] = []
const details: string[] = []
const pages: Array<{ cursor: string | null; reset: boolean; count: number }> = []
let revision: number
let serverUrl: string
let desktop: boolean

function run(index: number, offset = index): TaskRun {
  const id = 'r-' + index
  return {
    id, sessionId: id, taskId: tasks[index % tasks.length]!.id, taskName: 'Task', prompt: 'Check',
    status: 'completed', startedAt: new Date(start + offset).toISOString(),
    completedAt: new Date(start + offset + 1).toISOString(),
  }
}

// Match the REST cursor contract: a changed source restarts at its head, and
// equal start times retain the original source order rather than sorting by ID.
async function response(path: string) {
  if (path === '/api/scheduled-tasks') return { tasks }
  const url = new URL(path, 'http://fixture.invalid')
  if (url.pathname.startsWith('/api/scheduled-tasks/runs/')) {
    details.push(url.pathname.slice(url.pathname.lastIndexOf('/') + 1))
    const row = rows.find(item => url.pathname.endsWith('/' + item.id))
    if (!row) throw Error('Run was deleted')
    return { run: row }
  }
  if (url.pathname !== '/api/scheduled-tasks/runs') throw Error('Unexpected request ' + url.pathname)
  const params = url.searchParams
  expect(params.get('summaryOnly')).toBe('true')
  const cursor = params.get('cursor')
  const reset = !!cursor && !cursor.startsWith(revision + ':')
  const offset = cursor && !reset ? Number(cursor.split(':')[1]) : 0
  const limit = Number(params.get('limit'))
  const running = params.has('nonterminalOnly')
  const ordered = rows.filter(row => {
    if (running) return row.status === 'running'
    if (!params.has('completedAfterMs')) return true
    return row.status !== 'running' && Date.parse(row.completedAt!) >= Number(params.get('completedAfterMs'))
  }).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const runs = ordered.slice(offset, offset + limit).map(({ id, taskId, status, sessionId, startedAt, completedAt }) =>
    ({ id, taskId, status, sessionId, startedAt, completedAt }))
  if (!running) {
    expect(limit).toBe(50)
    pages.push({ cursor, reset, count: runs.length })
  }
  return {
    runs, reset, revisionToken: String(revision),
    nextCursor: offset + limit < ordered.length ? revision + ':' + (offset + limit) : undefined,
  }
}

function installSender() {
  resetDesktopNotificationsForTests()
  setNativeNotificationSenderForTests(({ target }) => {
    if (target?.type !== 'session') throw Error('Missing session')
    sent.push(target.sessionId)
    return true
  })
}

async function mount() {
  const hook = renderHook(useScheduledTaskDesktopNotifications)
  await vi.advanceTimersByTimeAsync(0)
  return hook
}

async function poll(count = 1) {
  for (let n = 0; n < count; n++) {
    const previous = sent.length
    const requests = pages.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent.length - previous).toBeLessThanOrEqual(50)
    expect(pages.length - requests).toBeLessThanOrEqual(1)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(start)
  localStorage.clear()
  revision = 1
  serverUrl = 'http://127.0.0.1:3456'
  desktop = true
  rows.length = sent.length = pages.length = details.length = 0
  get.mockReset().mockImplementation(response)
  installSender()
})

afterEach(() => {
  cleanup()
  resetDesktopNotificationsForTests()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([200, 201, 251])('reaches an older completion behind %i deliveries and stays deduplicated after restart', async count => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(run(999, -200), slow)
  const first = await mount()
  expect(sent).toEqual([])
  rows.push(...Array.from({ length: count }, (_, i) => run(i + 1)))
  revision++
  await poll(Math.ceil((count + 1) / 50))
  expect(sent).toHaveLength(count)
  expect(scan().boundary.runId).toBe(slow.id)

  Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString() })
  revision++
  await poll(7)
  const beforeRestart = sent.length
  first.unmount()
  installSender()
  await mount()
  await poll(6)
  expect({ beforeRestart, replay: sent.length - beforeRestart }).toEqual({ beforeRestart: count + 1, replay: 0 })
  expect(new Set(sent)).toEqual(new Set(rows.slice(1).map(row => row.id)))
  expect(details).toEqual([])
  expect(ids().length).toBeLessThanOrEqual(200)
})

it.each([200, 201, 251])('survives a prepended head, a lost page and a cold remount with %i deliveries', async count => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(slow)
  const first = await mount()
  rows.push(...Array.from({ length: count }, (_, i) => run(i + 1)))
  revision++
  await poll()
  rows.push(run(count + 1))
  revision++
  await poll()
  expect(pages[pages.length - 1]?.reset).toBe(true)
  const checkpoint = scan()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  get.mockImplementationOnce(() => ({ tasks })).mockRejectedValueOnce(new Error('offline'))
  await poll()
  expect(warn).toHaveBeenCalled()
  expect(scan()).toEqual(checkpoint)
  await poll(Math.ceil((count + 2) / 50) - 1)
  expect(sent).toHaveLength(count + 1)
  first.unmount()
  installSender()
  Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString() })
  revision++
  await mount()
  await poll(6)
  expect(sent).toHaveLength(count + 2)
  expect(new Set(sent)).toEqual(new Set(rows.map(row => row.id)))
  expect(scan().boundary.runId).toBe('r-' + (count + 1))
})

it.each([200, 201, 251])('checks a known running boundary while every cursor resets behind %i deliveries', async count => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(slow)
  await mount()
  rows.push(...Array.from({ length: count }, (_, i) => run(i + 1)))
  revision++
  await poll(Math.ceil((count + 1) / 50))
  Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString() })
  for (let i = 1; i <= 7; i++) {
    rows.push(run(count + i))
    revision++
    await poll()
  }
  expect(pages.slice(-6).every(page => page.reset)).toBe(true)
  expect(details).toEqual([slow.id])
  expect(sent.filter(id => id === slow.id)).toHaveLength(1)
  expect(sent).toHaveLength(count + 8)
  await poll(6)
  expect(sent).toHaveLength(count + 8)
  expect(ids().length).toBeLessThanOrEqual(200)
})

it.each([{ taskId: 'two' }, { sessionId: 'unrelated' }])(
  'rejects a mismatched running boundary detail after a cold cursor reset (%o)', async mismatch => {
    const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
    rows.push(slow)
    const first = await mount()
    rows.push(...Array.from({ length: 55 }, (_, i) => run(i + 1)))
    revision++
    await poll()
    first.unmount()
    installSender()

    Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString() })
    rows.push(run(56))
    revision++
    get.mockImplementation(async (path: string) => {
      const result = await response(path)
      return path.endsWith('/runs/' + slow.id) ? { run: { ...slow, ...mismatch } } : result
    })
    await mount()
    expect(details).toEqual([slow.id])
    expect(ids()).not.toContain(slow.id)
    expect(sent).toHaveLength(51)

    get.mockImplementation(response)
    rows.push(run(57))
    revision++
    await poll(2)
    expect(sent.filter(id => id === slow.id)).toHaveLength(1)
    expect(new Set(sent)).toEqual(new Set(rows.map(row => row.id)))
    expect(sent).toHaveLength(rows.length)
  },
)

it.each([{}, { taskId: 'one' }])('resumes a v1 running boundary before its session was known (%o)', async owner => {
  const slow = { ...run(0, -100), completedAt: new Date(start).toISOString() }
  rows.push(slow, ...Array.from({ length: 50 }, (_, i) => run(i + 1)))
  localStorage.setItem(idsKey, JSON.stringify(rows.slice(1).map(row => row.id)))
  localStorage.setItem(scanKey, JSON.stringify({
    initializedAtMs: start, cursor: '0:50', revisionToken: '0', extension: 'keep',
    boundary: { runId: slow.id, startedAtMs: start - 100, terminal: false, ...owner },
  }))

  await mount()
  expect(details).toEqual([slow.id])
  expect(sent).toEqual([slow.id])
  await poll()
  expect(sent).toEqual([slow.id])
  expect(scan().extension).toBe('keep')
})

it('uses summary content and the existing task policy when a reset needs the run detail', async () => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined, output: 'private output' }
  rows.push(slow)
  const send = vi.fn().mockReturnValue(true)
  setNativeNotificationSenderForTests(send)
  await mount()
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i + 1)))
  revision++
  await poll()
  Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString(), notificationDecision: 'silent' })
  const important = { ...tasks[0], notificationPolicy: 'important' }
  get.mockResolvedValueOnce({ tasks: [important, ...tasks.slice(1)] })
  rows.push(run(56))
  revision++
  await poll()
  expect(details).toContain(slow.id)
  expect(ids()).not.toContain(slow.id)
  rows.push(run(57))
  revision++
  await poll()
  expect(ids()).toContain(slow.id)
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    target: expect.objectContaining({ sessionId: slow.id }), body: '状态: 完成',
  }))
})

it('resumes a cold startup cursor and releases IDs after the running boundary ages out', async () => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(slow, ...Array.from({ length: 251 }, (_, i) => run(i + 1)))
  const first = await mount()
  await poll(4)
  expect(scan().cursor).toBe('1:250')
  expect(ids()).toHaveLength(250)
  first.unmount()
  installSender()
  await mount()
  expect(scan().boundary.runId).toBe(slow.id)
  expect(ids()).toHaveLength(251)
  await poll()
  rows.shift()
  rows.push(run(252))
  revision++
  await poll(6)
  expect(details).toEqual([slow.id])
  expect(sent).toHaveLength(252)
  expect(scan().boundary.runId).toBe('r-252')
  expect(ids().length).toBeLessThanOrEqual(200)
})

it('checks the initial running snapshot if a completion resets the startup cursor', async () => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(slow, ...Array.from({ length: 251 }, (_, i) => run(i + 1)))
  await mount()
  expect(scan().scanLowWater.runId).toBe(slow.id)
  Object.assign(slow, { status: 'completed', completedAt: new Date(Date.now()).toISOString() })
  for (let i = 1; i <= 3; i++) {
    rows.push(run(251 + i))
    revision++
    await poll()
  }
  expect(sent.filter(id => id === slow.id)).toHaveLength(1)
  await poll(6)
  expect(sent).toHaveLength(255)
  expect(new Set(sent).size).toBe(255)
})

it('retains a whole timestamp tie across pages and releases it after a newer head is confirmed', async () => {
  rows.push(...Array.from({ length: 251 }, (_, i) => run(i, 5)))
  const first = await mount()
  await poll(5)
  expect(sent).toHaveLength(251)
  first.unmount()
  installSender()
  rows.push(run(251, 5))
  revision++
  await mount()
  await poll(5)
  expect(sent).toHaveLength(252)
  expect(sent[sent.length - 1]).toBe('r-251')
  await poll()
  expect(ids()).toHaveLength(252)
  rows.push(run(252, 6))
  revision++
  await poll(6)
  expect(sent).toHaveLength(253)
  expect(ids().length).toBeLessThanOrEqual(200)
})

it('does not retry the successful copy of a duplicate row or stall at a repeated page', async () => {
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i)), run(54))
  await mount()
  expect(sent).toHaveLength(49)
  const checkpoint = scan()
  expect(checkpoint.cursor).toBe('1:50')
  get.mockImplementationOnce(() => ({ tasks })).mockResolvedValueOnce({
    runs: rows.slice(6).reverse(), nextCursor: '1:50', revisionToken: '1',
  })
  await poll(2)
  expect(new Set(sent).size).toBe(55)
  expect(sent).toHaveLength(55)
  expect(scan().cursor).toBeUndefined()
})

it('discards a late page from an old connection and can poll the replacement immediately', async () => {
  let finish!: (result: unknown) => void
  get.mockImplementationOnce(() => ({ tasks })).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await mount()
  rows.push(run(5))
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  finish({ runs: [run(8)], revisionToken: 'old', nextCursor: 'old-page' })
  await vi.advanceTimersByTimeAsync(0)
  expect(sent).toEqual(['r-5'])
  expect(scan().revisionToken).toBe('1')
  expect(scan().cursor).toBeUndefined()
})

it('does not send the previous cursor or share a delivery key with a different connection', async () => {
  desktop = false
  serverUrl = 'https://a.invalid'
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i)))
  const previous = rows.slice()
  await mount()
  expect(sent).toHaveLength(50)
  vi.setSystemTime(start + 1000)
  rows.splice(0, rows.length, run(54, 1001), run(99, 500))
  serverUrl = 'https://b.invalid'
  revision++
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  expect(pages[pages.length - 1]?.cursor).toBeNull()
  expect(sent.slice(50)).toEqual(['r-54'])
  await poll()
  expect(sent).toHaveLength(51)
  serverUrl = 'https://a.invalid'
  rows.splice(0, rows.length, ...previous)
  revision--
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  expect(sent.slice(51)).toEqual(['r-0', 'r-1', 'r-2', 'r-3', 'r-4'])
})

it('keeps the desktop cursor when a local server restarts on another port', async () => {
  serverUrl = 'http://127.0.0.1:3456'
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i)))
  await mount()
  vi.setSystemTime(start + 1000)
  serverUrl = 'http://127.0.0.1:4567'
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  expect(pages[pages.length - 1]?.cursor).toBe('1:50')
  expect(sent).toHaveLength(55)
})

it('does not resume the old browser server cursor after switching while unmounted', async () => {
  desktop = false
  serverUrl = 'https://a.invalid'
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i)))
  const first = await mount()
  first.unmount()
  serverUrl = 'https://b.invalid'
  endConnection()
  vi.setSystemTime(start + 1000)
  rows.splice(0, rows.length, run(54, 1001), run(99, 500))
  await mount()
  expect(pages[pages.length - 1]?.cursor).toBeNull()
  expect(sent.slice(50)).toEqual(['r-54'])
})

it('keeps an accepted in-flight delivery with its server and abandons the rest of its old page', async () => {
  desktop = false
  serverUrl = 'https://a.invalid'
  rows.push(run(1), run(2))
  let finish!: (result: boolean) => void
  const send = vi.fn().mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve })).mockReturnValue(true)
  setNativeNotificationSenderForTests(send)
  await mount()
  expect(send).toHaveBeenCalledTimes(1)
  serverUrl = 'https://b.invalid'
  rows.splice(0, rows.length, run(3))
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  const firstScope = ':' + encodeURIComponent('https://a.invalid')
  const secondScope = ':' + encodeURIComponent('https://b.invalid')
  const replacement = scan(secondScope)
  expect(replacement.boundary.runId).toBe('r-3')
  finish(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(send).toHaveBeenCalledTimes(2)
  expect(scan(secondScope)).toEqual(replacement)
  expect(ids(secondScope)).toEqual(['r-3'])
  expect(ids(firstScope)).toEqual(['r-1'])
  expect(ids()).toEqual([])
  serverUrl = 'https://a.invalid'
  rows.splice(0, rows.length, run(1), run(2))
  endConnection()
  await vi.advanceTimersByTimeAsync(0)
  expect(send).toHaveBeenCalledTimes(3)
  expect(ids(firstScope)).toEqual(['r-1', 'r-2'])
  expect(ids(secondScope)).toEqual(['r-3'])
})

it('resumes the original server cursor after switching paths and a cold remount', async () => {
  desktop = false
  serverUrl = 'https://a.invalid/first'
  rows.push(...Array.from({ length: 55 }, (_, i) => run(i)))
  const previous = rows.slice()
  const first = await mount()
  expect(sent).toHaveLength(50)
  first.unmount()
  serverUrl = 'https://a.invalid/second'
  rows.splice(0, rows.length, run(54))
  endConnection()
  const second = await mount()
  expect(pages[pages.length - 1]?.cursor).toBeNull()
  expect(sent.slice(50)).toEqual(['r-54'])
  second.unmount()
  installSender()
  serverUrl = 'https://a.invalid/first'
  rows.splice(0, rows.length, ...previous)
  endConnection()
  await mount()
  expect(pages[pages.length - 1]?.cursor).toBe('1:50')
  expect(sent.slice(51)).toEqual(['r-0', 'r-1', 'r-2', 'r-3', 'r-4'])
})

it('keeps progress in memory on a future desktop schema without writing either v1 value', async () => {
  localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '999')
  localStorage.setItem(idsKey, '["legacy"]')
  rows.push(run(90, -100), ...Array.from({ length: 55 }, (_, i) => run(i)))
  await mount()
  await poll(2)
  expect(sent).toHaveLength(55)
  expect(sent).not.toContain('r-90')
  expect(localStorage.getItem(scanKey)).toBeNull()
  expect(ids()).toEqual(['legacy'])
})

it('preserves extra v1 fields and retries a failed checkpoint before recycling old successes', async () => {
  localStorage.setItem(scanKey, JSON.stringify({ initializedAtMs: start, extra: { mode: 7 } }))
  rows.push(...Array.from({ length: 251 }, (_, i) => run(i)))
  const first = await mount()
  await poll(4)
  const previous = scan()
  const write = Storage.prototype.setItem
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
    if (key === scanKey) throw Error('quota')
    write.call(this, key, value)
  })
  await poll()
  expect(scan()).toEqual(previous)
  expect(ids()).toHaveLength(251)
  storage.mockRestore()
  first.unmount()
  installSender()
  await mount()
  await poll()
  expect(sent).toHaveLength(251)
  expect(scan().extra).toEqual({ mode: 7 })
  expect(ids().length).toBeLessThanOrEqual(200)
})

it('retries only the failed delivery without evicting successes from a long pending scan', async () => {
  const slow: TaskRun = { ...run(0, -100), status: 'running', completedAt: undefined }
  rows.push(slow)
  await mount()
  rows.push(...Array.from({ length: 251 }, (_, i) => run(i + 1)))
  revision++
  await poll(4)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const attempts: string[] = []
  setNativeNotificationSenderForTests(({ target }) => {
    if (target?.type !== 'session') throw Error('Missing session')
    attempts.push(target.sessionId)
    return attempts.length !== 1
  })
  await poll(3)
  expect(warn).toHaveBeenCalledTimes(1)
  expect(attempts).toHaveLength(52)
  expect(attempts[50]).toBe(attempts[0])
  expect(ids()).toHaveLength(251)
})

it('stops an old delivery loop on remount and remembers its accepted notification without overwriting progress', async () => {
  rows.push(run(1), run(2))
  let finish!: (accepted: boolean) => void
  const send = vi.fn().mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve })).mockReturnValue(true)
  setNativeNotificationSenderForTests(send)
  const first = await mount()
  expect(send).toHaveBeenCalledTimes(1)
  first.unmount()
  await mount()
  finish(true)
  await vi.advanceTimersByTimeAsync(0)
  await poll(2)
  expect(send).toHaveBeenCalledTimes(2)
  expect(ids().sort()).toEqual(['r-1', 'r-2'])
  expect(scan().initializationPending).toBeUndefined()
})
