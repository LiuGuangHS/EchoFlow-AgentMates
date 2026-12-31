import { describe, expect, test } from 'bun:test'
import { bindMobileTerminalWrites, loadMobileSessionActivity, projectMobileSessionActivity } from './mobileSessionActivity.js'
import type { TaskRun } from './cronScheduler.js'

const now = Date.parse('2026-10-24T12:00:00Z')
const completedAt = '2026-10-24T10:00:00Z'
const since = now - 48 * 60 * 60 * 1000
const run = (sessionId: string, overrides: Partial<TaskRun> = {}): TaskRun => ({
  id: `run-${sessionId}`, taskId: 'task', taskName: 'Fixture', prompt: 'No model', sessionId,
  startedAt: '2026-10-24T09:00:00Z', completedAt, status: 'completed', ...overrides,
})

describe('team plans waiting for review', () => {
  test('a finished lead turn whose team plan waits is a decision, not a completed session', () => {
    const rows = projectMobileSessionActivity([
      { id: 'lead', activityState: 'idle', startedAt: 1, lastProgressAt: 2 },
      { id: 'adding', activityState: 'running', startedAt: 3, lastProgressAt: 4 },
      { id: 'approval', activityState: 'waiting', requestId: 'r1', toolName: 'Bash', preview: 'ls' },
    ], [{ id: 'lead', state: 'completed', completedAt }], [], since, [
      { sessionId: 'lead', addition: false },
      { sessionId: 'adding', addition: true },
      { sessionId: 'approval', addition: false },
      { sessionId: 'not-open', addition: false },
    ])
    const byId = new Map(rows.map(row => [row.id, row]))
    expect(byId.get('lead')).toEqual({ id: 'lead', activityState: 'waiting', decision: 'team_plan', preview: '团队组好了，等你确认', startedAt: 1, lastProgressAt: 2 })
    // Members already running keep working; the addition still needs the user.
    expect(byId.get('adding')).toMatchObject({ activityState: 'waiting', decision: 'team_plan', preview: '要追加的成员等你确认' })
    // A tool permission answerable from the list wins.
    expect(byId.get('approval')).toEqual({ id: 'approval', activityState: 'waiting', requestId: 'r1', toolName: 'Bash', preview: 'ls' })
    // The lead process may have exited; the plan still waits.
    expect(byId.get('not-open')).toMatchObject({ activityState: 'waiting', decision: 'team_plan' })
  })

  test('the loader reads plan reviews after live state', async () => {
    const rows = await loadMobileSessionActivity({
      live: () => [{ id: 'lead', activityState: 'idle' }],
      completions: async () => [],
      runs: async () => ({ runs: [], revisionToken: 'r' }) as never,
      teamReviews: async () => [{ sessionId: 'lead', addition: false }],
      now: () => now,
    })
    expect(rows).toEqual([{ id: 'lead', activityState: 'waiting', decision: 'team_plan', preview: '团队组好了，等你确认' }])
  })
})

describe('persistent mobile completion projection', () => {
  test('keeps each scheduled result behind a single session row and preserves the current approval', () => {
    const first = run('same', { id: 'a', notificationPolicy: 'all', output: 'private-output' })
    const second = run('same', {
      id: 'b', status: 'timeout', notificationPolicy: 'failed', error: 'private-error',
      startedAt: '2026-10-24T10:10:00Z', completedAt: '2026-10-24T11:00:00Z',
    })
    const waiting = { id: 'same', activityState: 'waiting' as const, requestId: 'permission' }
    const rows = projectMobileSessionActivity([waiting], [], [second, first, first], since)
    expect(rows).toEqual([{
      ...waiting,
      scheduledRuns: [
        { runId: 'a', status: 'completed', completedAt: Date.parse(completedAt), notify: true },
        { runId: 'b', status: 'timeout', completedAt: Date.parse(second.completedAt!), notify: true },
      ],
    }])
  })

  test('a scheduled error can notify without becoming a successful or open foreground session', () => {
    const task = run('same', { status: 'failed', notificationPolicy: 'failed' })
    const failed = { id: 'same', activityState: 'failed' as const, startedAt: Date.parse(task.startedAt) }
    const [row] = projectMobileSessionActivity([], [], [task], since)
    expect(row).toEqual({
      id: 'same', activityState: 'idle',
      scheduledRuns: [{ runId: task.id, status: 'failed', completedAt: Date.parse(completedAt), notify: true }],
    })
    const [same] = projectMobileSessionActivity([{ ...failed, scheduledResult: true }], [], [task], since)
    expect(same?.scheduledResult).toBe(true)
    const [other] = projectMobileSessionActivity([{ ...failed, startedAt: now }], [], [task], since)
    expect(other?.scheduledResult).toBeUndefined()
  })

  test('a muted scheduled completion cannot mask a later manual turn or enable an invalid run', () => {
    const task = run('same', { notificationPolicy: 'important', notificationDecision: 'silent' })
    const rows = projectMobileSessionActivity([], [], [
      task,
      run('bad', { id: 'private run text', notificationPolicy: 'all' }),
      run('old', { completedAt: new Date(since - 1).toISOString(), notificationPolicy: 'all' }),
      run('running', { status: 'running', notificationPolicy: 'all' }),
      run('legacy'),
    ], since)
    expect(rows.filter(row => row.scheduledRuns)).toEqual([{
      id: 'same', activityState: 'idle', terminalOutcome: 'completed', completedAt: Date.parse(completedAt),
      scheduledResult: true,
      scheduledRuns: [{ runId: task.id, status: 'completed', completedAt: Date.parse(completedAt), notify: false }],
    }])
    const [manual] = projectMobileSessionActivity([], [
      { id: 'same', state: 'completed', completedAt: new Date(now).toISOString() },
    ], [task], since)
    expect(manual?.completedAt).toBe(now)
    expect(manual?.scheduledResult).toBeUndefined()
    expect(manual?.scheduledRuns?.[0]?.notify).toBe(false)
  })

  test('a busy completion writer hides stale dashboard success but retains individual scheduled notices', async () => {
    const stop = Promise.withResolvers<void>()
    const unbind = bindMobileTerminalWrites(new Map([['busy', stop.promise]]))
    try {
      const task = run('busy', { notificationPolicy: 'all' })
      const rows = await loadMobileSessionActivity({
        runs: async () => ({ runs: [task], revisionToken: 'r' }),
        completions: async () => [{ id: 'busy', state: 'completed', completedAt }],
        teamReviews: async () => [{ sessionId: 'lead', addition: false }],
        live: () => [{ id: 'busy', activityState: 'idle' }],
        now: () => now,
      })
      expect(rows.find(row => row.id === 'busy')).toEqual({
        id: 'busy', activityState: 'idle',
        scheduledRuns: [{ runId: task.id, status: 'completed', completedAt: Date.parse(completedAt), notify: true }],
      })
    } finally {
      stop.resolve()
      unbind()
    }
  })

  test('an outstanding stop cannot expose the previous success while approvals bypass the read barrier', async () => {
    const stop = Promise.withResolvers<void>()
    const unbind = bindMobileTerminalWrites(new Map([['stopping', stop.promise]]))
    try {
      const rows = await loadMobileSessionActivity({
        runs: async () => ({ runs: [run('stopping')], revisionToken: 'r' }),
        completions: async () => [{ id: 'stopping', state: 'completed', completedAt }],
        teamReviews: async () => [{ sessionId: 'review', addition: false }],
        live: () => [{ id: 'stopping', activityState: 'idle' }],
        now: () => now,
      })
      expect(rows.find(row => row.id === 'review')).toMatchObject({ activityState: 'waiting' })
      expect(rows.find(row => row.id === 'stopping')).toEqual({ id: 'stopping', activityState: 'idle' })
    } finally {
      stop.resolve()
      unbind()
    }
  })

  test('a stalled host event has a bounded wait and a disposed host cannot block its replacement', async () => {
    const pending = Promise.withResolvers<void>()
    const stale = bindMobileTerminalWrites(new Map([['old', pending.promise]]))
    const fresh = bindMobileTerminalWrites(new Map([['current', pending.promise]]))
    stale()
    try {
      const rows = await loadMobileSessionActivity({
        runs: async () => ({ runs: [run('old'), run('current')], revisionToken: 'r' }),
        completions: async () => [],
        live: () => [{ id: 'current', activityState: 'idle' }],
        now: () => now,
      })
      expect(rows.find(row => row.id === 'old')?.terminalOutcome).toBe('completed')
      expect(rows.find(row => row.id === 'current')?.terminalOutcome).toBeUndefined()
    } finally {
      pending.resolve()
      fresh()
    }
  })

  test('an older success cannot finish a newer idle turn, including across a scheduled fallback', () => {
    const previous = Date.parse(completedAt)
    const rows = projectMobileSessionActivity([
      { id: 'manual', activityState: 'idle', startedAt: previous + 1, completedAt: now },
      { id: 'scheduled', activityState: 'idle', startedAt: previous + 1 },
      { id: 'current', activityState: 'idle', startedAt: previous },
      { id: 'legacy', activityState: 'idle' },
    ], ['manual', 'current', 'legacy'].map(id => ({ id, state: 'completed' as const, completedAt })),
    [run('scheduled')], since)
    for (const id of ['manual', 'scheduled']) {
      const row = rows.find(item => item.id === id)
      expect(row?.activityState).toBe('idle')
      expect(row?.completedAt).toBeUndefined()
      expect(row?.terminalOutcome).toBeUndefined()
    }
    expect(rows.filter(item => item.terminalOutcome === 'completed').map(item => item.id).sort()).toEqual(['current', 'legacy'])
  })

  test('runtime idle/finished clocks and old completed records never invent successful completion', () => {
    const rows = projectMobileSessionActivity([
      { id: 'stopped', activityState: 'idle', completedAt: now },
      { id: 'failed', activityState: 'failed', completedAt: now },
      { id: 'unknown', activityState: 'idle' },
    ], [{ id: 'old', state: 'completed' }], [], since)
    expect(rows.every(row => row.completedAt === undefined)).toBe(true)
    expect(rows.some(row => row.id === 'old')).toBe(false)
  })

  test('durable and scheduled evidence survives absent runtimes, deduplicates by session and honors live work', () => {
    const rows = projectMobileSessionActivity([
      { id: 'manual', activityState: 'idle', completedAt: 1 },
      { id: 'waiting', activityState: 'waiting', requestId: 'approval', preview: 'Real pending request' },
    ], [
      { id: 'manual', state: 'completed', completedAt },
      { id: 'closed', state: 'completed', completedAt },
      { id: 'waiting', state: 'completed', completedAt },
      { id: 'stopped', state: 'stopped', completedAt },
    ], [run('manual'), run('scheduled'), run('stopped'), run('failed', { status: 'failed' }), run('unknown-time', { completedAt: undefined }), run('timeout', { status: 'timeout' })], since)
    expect(rows.filter(row => row.completedAt).map(row => row.id).sort()).toEqual(['closed', 'manual', 'scheduled'])
    expect(rows.find(row => row.id === 'manual')?.completedAt).toBe(Date.parse(completedAt))
    expect(rows.filter(row => row.id === 'manual')).toHaveLength(1)
    expect(rows.find(row => row.id === 'waiting')).toEqual({ id: 'waiting', activityState: 'waiting', requestId: 'approval', preview: 'Real pending request' })
  })

  test('new failed scheduled result cannot inherit an earlier successful run on the same session', () => {
    expect(projectMobileSessionActivity([], [], [run('same'), run('same', { id: 'new-run', startedAt: '2026-10-24T11:00:00Z', status: 'failed' })], since)).toEqual([])
  })

  test('all scheduled pages are consumed before the final live snapshot, without cloning collaboration messages', async () => {
    const calls: string[] = []
    const rows = await loadMobileSessionActivity({
      now: () => now,
      runs: async options => {
        expect(options).toMatchObject({ summaryOnly: true, completedAfterMs: since, limit: 500 })
        calls.push(options?.cursor ?? 'first')
        return options?.cursor
          ? { runs: [run('second')], revisionToken: 'stable' }
          : { runs: [run('first')], nextCursor: 'next', revisionToken: 'stable' }
      },
      completions: async () => { calls.push('completion'); return [{ id: 'manual', state: 'completed', completedAt }] },
      live: () => { calls.push('live'); return [] },
    })
    expect(calls).toEqual(['first', 'next', 'completion', 'live'])
    expect(rows.map(row => row.id)).toEqual(['first', 'second', 'manual'])
  })

  test('a moving or stuck scheduled cursor fails explicitly instead of returning partial totals', async () => {
    for (const reset of [false, true]) {
      let reads = 0
      await expect(loadMobileSessionActivity({
        now: () => now, completions: async () => [], live: () => [],
        runs: async () => ({ runs: [], nextCursor: 'same', revisionToken: 'v1', ...(reset && ++reads > 1 ? { reset: true } : {}) }),
      })).rejects.toThrow(reset ? 'Scheduled history changed' : 'Scheduled history cursor did not advance')
    }
  })
})
