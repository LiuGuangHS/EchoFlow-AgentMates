import { expect, test } from 'bun:test'
import type { MobileActivity } from './dashboard'
import { phoneId } from './localRuntime'
import { NotificationFallback } from './notificationFallback'
import type { NotificationEvent } from './notifications'
import { migratePreferences } from '../state/preferences'

const preferences = migratePreferences(null)
const waiting = (requestId = 'request-1', hostId = 'host-a') => ({
  hostId,
  activity: [{ id: 'session', activityState: 'waiting' as const, requestId, toolName: 'Bash' }],
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function delivery() {
  const scheduled: NotificationEvent[] = []
  let permissionReads = 0
  return {
    scheduled,
    get permissionReads() { return permissionReads },
    presented: async () => [],
    dismiss: async (_identifier: string) => {},
    permitted: async () => { permissionReads++; return true },
    schedule: async (event: NotificationEvent) => { scheduled.push(event) },
  }
}

test('the phone withdraws resolved decisions on restart and when a pending request changes', async () => {
  const fallback = new NotificationFallback()
  const dismissed: string[] = []
  const notice = (identifier: string, hostId = phoneId, eventType = 'decision') => ({
    identifier, content: { data: { hostId, sessionId: 'session', requestId: identifier, eventType } },
  })
  const entries = [notice('old'), notice('current'), notice('computer', 'host-a'), notice('done', phoneId, 'completed')]
  const native = {
    ...delivery(),
    presented: async () => entries.filter(entry => !dismissed.includes(entry.identifier)),
    dismiss: async (identifier: string) => { dismissed.push(identifier) },
  }
  await fallback.observe(waiting('current', phoneId), undefined, preferences, native)
  expect(dismissed).toEqual(['old'])
  expect(native.scheduled).toHaveLength(0)
  await fallback.observe(waiting('next', phoneId), undefined, preferences, native)
  expect(dismissed).toEqual(['old', 'current'])
  expect(native.scheduled.map(event => event.requestId)).toEqual(['next'])
  entries.push(notice('next'))
  await fallback.observe({ hostId: phoneId, activity: [] }, undefined, preferences, native)
  expect(dismissed).toEqual(['old', 'current', 'next'])
})

test('a replacement SDK instance supersedes the same tray ID even while continuously waiting', async () => {
  const fallback = new NotificationFallback()
  const dismissed: string[] = []
  const tray: { identifier: string; content: { data: object } }[] = []
  const native = {
    ...delivery(),
    presented: async () => tray,
    dismiss: async (id: string) => { dismissed.push(id) },
  }
  const poll = (requestInstanceId: string, startedAt: number) => fallback.observe({
    hostId: phoneId,
    activity: [{ ...waiting().activity[0]!, requestInstanceId, startedAt }],
  }, undefined, preferences, native)
  await poll('first', 100)
  tray.push({ identifier: 'old', content: { data: {
    hostId: phoneId, sessionId: 'session', requestId: 'request-1', requestInstanceId: 'first', eventType: 'decision',
  } } })
  await poll('first', 200)
  await poll('second', 200)
  await poll('second', 300)
  expect(dismissed).toEqual(['old'])
  expect(native.scheduled.map(item => item.requestInstanceId)).toEqual(['first', 'second'])
  expect(new Set(native.scheduled.map(item => item.key)).size).toBe(2)
})

test.each(['before', 'after'])('a phone alert presented late is withdrawn when scheduling resolves %s the decision', async order => {
  const fallback = new NotificationFallback()
  const started = deferred<void>()
  const receipt = deferred<void>()
  const tray: { identifier: string; content: { data: object } }[] = []
  const dismissed: string[] = []
  const native = {
    ...delivery(),
    presented: async () => [...tray],
    dismiss: async (id: string) => {
      dismissed.push(id)
      tray.splice(tray.findIndex(entry => entry.identifier === id), 1)
    },
  }
  const pending = fallback.observe(waiting('old', phoneId), undefined, preferences, {
    ...native,
    schedule: async event => {
      native.scheduled.push(event)
      started.resolve()
      await receipt.promise
    },
  })
  await started.promise
  if (order === 'before') {
    receipt.resolve()
    await pending
  }
  const next = waiting('next', phoneId)
  await fallback.observe(next, undefined, preferences, native)
  receipt.resolve()
  await pending
  for (const requestId of ['old', 'next']) {
    tray.push({ identifier: requestId, content: { data: { hostId: phoneId, sessionId: 'session', eventType: 'decision', requestId } } })
  }
  await fallback.observe(next, undefined, preferences, native)
  await fallback.observe(next, undefined, preferences, native)
  expect(dismissed).toEqual(['old'])
  expect(native.scheduled.map(event => event.requestId)).toEqual(['old', 'next'])
})

test('stale tray entries retry failed dismissal and can appear again after disappearing', async () => {
  const fallback = new NotificationFallback()
  const notice = { identifier: 'old', content: { data: {
    hostId: phoneId, sessionId: 'session', requestId: 'old', eventType: 'decision',
  } } }
  let attempts = 0
  for (const visible of [true, true, true, false, true]) {
    await fallback.observe({ hostId: phoneId, activity: [] }, undefined, preferences, {
      ...delivery(),
      presented: async () => visible ? [notice] : [],
      dismiss: async () => { if (++attempts === 1) throw new Error('busy') },
    })
  }
  expect(attempts).toBe(3)
})

test('leaving the phone while reading notifications preserves its pending decisions', async () => {
  const fallback = new NotificationFallback()
  const dismissed: string[] = []
  const read = deferred<{ identifier: string; content: { data: object } }[]>()
  const snapshot = fallback.observe({ hostId: phoneId, activity: [] }, undefined, preferences, {
    ...delivery(), presented: () => read.promise,
    dismiss: async identifier => { dismissed.push(identifier) },
  })
  fallback.cancel()
  read.resolve([{ identifier: 'old', content: { data: { hostId: phoneId, sessionId: 'session', requestId: 'old', eventType: 'decision' } } }])
  await snapshot
  expect(dismissed).toEqual([])
})

test('the phone has no push registration and schedules each local transition once', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const pending = waiting('request-1', phoneId)
  const running = { hostId: phoneId, activity: [{ id: 'session', activityState: 'running' as const }] }
  const completed = {
    hostId: phoneId,
    activity: [{ id: 'session', activityState: 'idle' as const, terminalOutcome: 'completed' as const, completedAt: 100 }],
  }
  const failed = { hostId: phoneId, activity: [{ id: 'session', activityState: 'failed' as const }] }
  for (const snapshot of [pending, running, completed, running, failed]) {
    await fallback.observe(snapshot, undefined, preferences, native)
    await fallback.observe(snapshot, undefined, preferences, native)
  }
  expect(native.scheduled.map(event => event.key)).toEqual([
    'session:decision:request-1', 'session:completed:100', 'session:error',
  ])
  expect(native.permissionReads).toBe(3)
})

test('switching to a paired computer cancels a pending phone alert and isolates identical request IDs', async () => {
  const fallback = new NotificationFallback()
  const local = delivery()
  const paired = delivery()
  const permission = deferred<boolean>()
  const phone = waiting('request-1', phoneId)
  const pending = fallback.observe(phone, undefined, preferences, { ...local, permitted: () => permission.promise })
  await fallback.observe(waiting(), 'registered', preferences, paired)
  permission.resolve(true)
  await pending
  expect(local.scheduled).toEqual([])
  await fallback.observe(phone, undefined, preferences, local)
  await fallback.observe(waiting(), 'notConfigured', preferences, paired)
  await fallback.observe(phone, undefined, preferences, local)
  expect(local.scheduled.map(event => event.requestId)).toEqual(['request-1'])
  expect(paired.scheduled).toEqual([])
})

test('relaunch does not schedule local fallback before server configuration is known', async () => {
  for (const status of [undefined, 'loading', 'error', 'permissionRequired', 'unsupported']) {
    const fallback = new NotificationFallback()
    const native = delivery()
    await fallback.observe(waiting(), status, preferences, native)
    expect(native.scheduled).toEqual([])
    expect(native.permissionReads).toBe(0)
  }
})

test('loading to notConfigured keeps the initial pending request and delivers it once', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  await fallback.observe(waiting(), undefined, preferences, native)
  await fallback.observe(waiting(), 'loading', preferences, native)
  expect(native.scheduled).toEqual([])
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1'])
})

test('configuration resolution uses the latest pending request instead of replaying a stale one', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  await fallback.observe(waiting('old'), 'loading', preferences, native)
  await fallback.observe(waiting('current'), 'error', preferences, native)
  await fallback.observe(waiting('current'), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['current'])
})

test('registered push baselines remote-owned requests before a later fallback', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  await fallback.observe(waiting(), 'loading', preferences, native)
  await fallback.observe(waiting(), 'registered', preferences, native)
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  expect(native.scheduled).toEqual([])
  await fallback.observe(waiting('request-2'), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-2'])
})

test('registration completing during the native permission lookup cancels local scheduling', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const permission = deferred<boolean>()
  const pending = fallback.observe(waiting(), 'notConfigured', preferences, { ...native, permitted: () => permission.promise })
  await fallback.observe(waiting(), 'registered', preferences, native)
  permission.resolve(true)
  await pending
  expect(native.scheduled).toEqual([])
})

test('a permission lookup superseded by loading does not consume the pending request', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const permission = deferred<boolean>()
  const pending = fallback.observe(waiting(), 'notConfigured', preferences, { ...native, permitted: () => permission.promise })
  await fallback.observe(waiting(), 'loading', preferences, native)
  permission.resolve(true)
  await pending
  expect(native.scheduled).toEqual([])
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1'])
})

test('host baselines are isolated and returning to a remote-owned request stays quiet', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  await fallback.observe(waiting('same-id', 'host-a'), 'registered', preferences, native)
  await fallback.observe(waiting('same-id', 'host-b'), 'notConfigured', preferences, native)
  await fallback.observe(waiting('same-id', 'host-a'), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['same-id'])
})

test('host switch invalidates a permission lookup from the previous host', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const permission = deferred<boolean>()
  const pending = fallback.observe(waiting('a', 'host-a'), 'notConfigured', preferences, { ...native, permitted: () => permission.promise })
  await fallback.observe(waiting('b', 'host-b'), 'notConfigured', preferences, native)
  permission.resolve(true)
  await pending
  expect(native.scheduled.map(event => event.requestId)).toEqual(['b'])
})

test('unmount or stale dashboard cleanup cancels pending native work without consuming it', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const permission = deferred<boolean>()
  const pending = fallback.observe(waiting(), 'notConfigured', preferences, { ...native, permitted: () => permission.promise })
  fallback.cancel()
  permission.resolve(true)
  await pending
  expect(native.scheduled).toEqual([])
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1'])
})

test('denied or failed permission lookup can be retried once the native state is ready', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  await fallback.observe(waiting(), 'notConfigured', preferences, { ...native, permitted: async () => false })
  await expect(fallback.observe(waiting(), 'notConfigured', preferences, { ...native, permitted: async () => { throw new Error('native unavailable') } })).rejects.toThrow('native unavailable')
  expect(native.scheduled).toEqual([])
  await fallback.observe(waiting(), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1'])
})

const refused = () => Object.assign(new Error('scheduling refused'), { code: 'ERR_NOTIFICATIONS_FAILED_TO_SCHEDULE' })

const midday = new Date(2026, 11, 30, 12, 0)
const hostTime = Date.UTC(2026, 11, 30, 18, 30, 0)
const run = (runId: string, notify = true, completedAt = hostTime) =>
  ({ runId, notify, completedAt, status: 'completed' as const })
const completed = (id: string, ...scheduledRuns: ReturnType<typeof run>[]): MobileActivity => ({
  id, activityState: 'idle', terminalOutcome: 'completed', completedAt: hostTime,
  scheduledResult: true, scheduledRuns,
})

test('scheduled baselines are per host, including new sessions, restart and silent runs that reappear', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const active = [completed('a', run('old'), run('r1'), run('r2')), completed('b', run('r1'))]
  for (const hostId of [phoneId, 'paired']) {
    const status = hostId === phoneId ? undefined : 'notConfigured'
    const read = (activity: MobileActivity[]) => fallback.observe({ hostId, activity }, status, preferences, native, midday)
    await read([completed('a', run('old'))])
    await read([completed('a', run('none', false))])
    await read([])
    await read([...active, completed('ignored', run('off', false))])
    await read(active)
    await read([completed('a', run('none'), run('old'), run('r2', true, hostTime + 1)), completed('ignored', run('off'))])
    const restarted = new NotificationFallback()
    await restarted.observe({ hostId, activity: active }, status, preferences, native, midday)
    await restarted.observe({ hostId, activity: [] }, status, preferences, native, midday)
    await restarted.observe({ hostId, activity: active }, status, preferences, native, midday)
  }
  const expected = [['a', 'r1'], ['a', 'r2'], ['b', 'r1']]
  expect(native.scheduled.map(item => [item.sessionId, item.runId])).toEqual([...expected, ...expected])
})

test('scheduled results baseline immediately while the first tray read is pending and ignore a visible receipt', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const first = deferred<[]>()
  const pending = fallback.observe({ hostId: phoneId, activity: [completed('a', run('history'))] },
    undefined, preferences, { ...native, presented: () => first.promise }, midday)
  const data = { hostId: phoneId, sessionId: 'a', eventType: 'completed', runId: 'shown' }
  const activity = [completed('a', run('history'), run('shown'), run('fresh'))]
  await fallback.observe({ hostId: phoneId, activity }, undefined, preferences, {
    ...native, presented: async () => [{ identifier: 'old', content: { data } }],
  }, midday)
  first.resolve([])
  await pending
  await fallback.observe({ hostId: phoneId, activity }, undefined, preferences, native, midday)
  expect(native.scheduled.map(event => event.runId)).toEqual(['fresh'])
})

test('scheduled events keep remote, quiet, disabled and denied ownership independent of an ordinary decision', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const hostId = 'paired'
  const poll = (activity: MobileActivity[], status = 'notConfigured', options = preferences) =>
    fallback.observe({ hostId, activity }, status, options, native, midday)
  await poll([completed('s', run('history'))], 'loading')
  await poll([completed('s', run('history'), run('fresh'))])
  await poll([completed('s', run('remote'))], 'registered')
  const quiet = migratePreferences(null)
  quiet.quietHours = { enabled: true, start: '12:00', end: '12:01' }
  await poll([completed('s', run('quiet'))], 'notConfigured', quiet)
  const disabled = migratePreferences(null)
  disabled.notifications.completed = false
  await poll([completed('s', run('disabled'))], 'notConfigured', disabled)
  await poll([])
  const mixed: MobileActivity = {
    ...completed('s', run('remote'), run('quiet'), run('disabled'), run('none', false), run('live')),
    activityState: 'waiting', requestId: 'read', toolName: 'Bash',
  }
  await fallback.observe({ hostId, activity: [mixed] }, 'notConfigured', preferences,
    { ...native, permitted: async () => false }, midday)
  expect(native.scheduled.map(event => event.runId)).toEqual(['fresh'])
  await poll([{ ...mixed, scheduledRuns: [run('none'), run('live')] }])
  await poll([mixed])
  expect(native.scheduled.map(event => event.runId ?? event.requestId)).toEqual(['fresh', 'read', 'live'])
})

test('a silent scheduled result cannot return as a legacy completion after an unrelated permission denial', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const hostId = phoneId
  const running: MobileActivity = { id: 's', activityState: 'running', startedAt: hostTime - 100 }
  const result = completed('s', run('none', false))
  await fallback.observe({ hostId, activity: [running] }, undefined, preferences, native, midday)
  await fallback.observe({ hostId, activity: [result, ...waiting().activity] }, undefined, preferences,
    { ...native, permitted: async () => false }, midday)
  const legacy: MobileActivity = {
    id: 's', activityState: 'idle', terminalOutcome: 'completed', completedAt: hostTime,
  }
  await fallback.observe({ hostId, activity: [legacy] }, undefined, preferences, native, midday)
  expect(native.scheduled).toEqual([])
  await fallback.observe({ hostId, activity: [{ ...legacy, completedAt: hostTime + 1 }] },
    undefined, preferences, native, midday)
  expect(native.scheduled.map(event => [event.kind, event.runId])).toEqual([['completed', undefined]])
})

test('a scheduled receipt during the permission check cancels only its own run, including a refused retry', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const hostId = 'desk'
  const status = 'notConfigured'
  const started = deferred<void>()
  const permission = deferred<boolean>()
  await fallback.observe({ hostId, activity: [] }, status, preferences, native, midday)
  await fallback.observe({ hostId, activity: [completed('s', run('retry'))] }, status, preferences,
    { ...native, schedule: async () => false }, midday)
  const snapshot = { hostId, activity: [completed('s', run('retry'), run('first'), run('new'))] }
  const pending = fallback.observe(snapshot, status, preferences, {
    ...native, permitted: () => {
      started.resolve()
      return permission.promise
    },
  }, midday)
  await started.promise
  for (const runId of ['retry', 'first']) {
    fallback.recordScheduledReceipt({ hostId, sessionId: 's', eventType: 'completed', runId })
  }
  permission.resolve(true)
  await pending
  await fallback.observe(snapshot, status, preferences, native, midday)
  expect(native.scheduled.map(event => event.runId)).toEqual(['new'])
})

test('scheduled results retry only the exact refused run, even alongside a pending approval and lost receipts', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const hostId = 'paired'
  const snapshot = { hostId, activity: [{
    ...completed('s', run('accepted'), run('refused'), run('lost'), run('cancelled')),
    activityState: 'waiting' as const, requestId: 'approve', startedAt: 120,
  }] }
  await fallback.observe({ hostId, activity: [] }, 'notConfigured', preferences, native, midday)
  await expect(fallback.observe(snapshot, 'notConfigured', preferences, {
    ...native, schedule: async event => {
      native.scheduled.push(event)
      if (event.runId === 'refused') throw refused()
      if (event.runId === 'lost') throw new Error('unknown outcome')
      return event.runId !== 'cancelled'
    },
  }, midday)).rejects.toThrow()
  const next = { ...snapshot, activity: [completed('s', run('accepted'), run('refused'), run('lost'), run('cancelled', false))] }
  await fallback.observe(next, 'notConfigured', preferences, native, midday)
  await fallback.observe(next, 'notConfigured', preferences, native, midday)
  expect(native.scheduled.map(event => event.runId ?? event.requestId)).toEqual([
    'approve', 'accepted', 'refused', 'lost', 'cancelled', 'refused',
  ])
})

test('scheduled in-flight refusal cannot cross a host switch, missing run, remote registration or superseded receipt', async () => {
  for (const change of ['switch', 'missing', 'registered', 'silenced', 'presented', 'overlap']) {
    const fallback = new NotificationFallback()
    const native = delivery()
    const hostId = 'desk'
    const snapshot = { hostId, activity: [completed('s', run('one'))] }
    const started = deferred<void>()
    const receipt = deferred<boolean>()
    await fallback.observe({ hostId, activity: [] }, 'notConfigured', preferences, native, midday)
    const pending = fallback.observe(snapshot, 'notConfigured', preferences, {
      ...native, schedule: event => {
        native.scheduled.push(event)
        started.resolve()
        return receipt.promise
      },
    }, midday)
    await started.promise
    expect(native.scheduled).toHaveLength(1)
    const next = change === 'missing' ? [] : [completed('s', run('one', change !== 'silenced'))]
    const data = { hostId, sessionId: 's', eventType: 'completed', runId: 'one' }
    await fallback.observe({ hostId: change === 'switch' ? 'other' : hostId, activity: next },
      change === 'registered' ? 'registered' : 'notConfigured', preferences, {
        ...native, presented: async () => change === 'presented' ? [{ identifier: 'shown', content: { data } }] : [],
      }, midday)
    receipt.resolve(false)
    await pending
    await fallback.observe(snapshot, 'notConfigured', preferences, native, midday)
    expect(native.scheduled.map(event => event.runId)).toEqual(change === 'overlap' ? ['one', 'one'] : ['one'])
  }
})

test.each([phoneId, 'paired'])('only a definite local scheduling refusal can retry on a fresh snapshot for %s', async hostId => {
  const fallback = new NotificationFallback()
  const status = hostId === phoneId ? undefined : 'notConfigured'
  const activity = ['accepted', 'refused', 'unknown'].map(id => ({ ...waiting().activity[0]!, id }))
  const calls: string[] = []
  const native = {
    ...delivery(),
    schedule: async (event: NotificationEvent) => {
      calls.push(event.sessionId)
      if (event.sessionId === 'refused' && calls.length === 2) throw refused()
      if (event.sessionId === 'unknown') throw new Error('receipt lost')
    },
  }
  await expect(fallback.observe({ hostId, activity }, status, preferences, native)).rejects.toThrow()
  expect(calls).toEqual(['accepted', 'refused', 'unknown'])
  await fallback.observe({ hostId, activity }, status, preferences, native)
  await fallback.observe({ hostId, activity }, status, preferences, native)
  expect(calls).toEqual(['accepted', 'refused', 'unknown', 'refused'])
})

test('a refused completion can retry after an identical snapshot arrived during scheduling', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const finished = {
    hostId: phoneId,
    activity: [{ id: 'session', activityState: 'idle' as const, terminalOutcome: 'completed' as const, completedAt: 10 }],
  }
  const started = deferred<void>()
  const result = deferred<void>()
  await fallback.observe(waiting('old', phoneId), undefined, preferences, native)
  const pending = fallback.observe(finished, undefined, preferences, {
    ...native, schedule: async () => {
      started.resolve()
      await result.promise
      throw refused()
    },
  })
  await started.promise
  await fallback.observe({ ...finished, activity: [...finished.activity] }, undefined, preferences, native)
  expect(native.scheduled.map(event => event.kind)).toEqual(['decision'])
  result.resolve()
  await expect(pending).rejects.toThrow('scheduling refused')
  await fallback.observe(finished, undefined, preferences, native)
  await fallback.observe(finished, undefined, preferences, native)
  expect(native.scheduled.map(event => event.key)).toEqual(['session:decision:old', 'session:completed:10'])
})

test('a late scheduling refusal cannot roll back a newer request or a remote registration', async () => {
  for (const registered of [true, false]) {
    const fallback = new NotificationFallback()
    const native = delivery()
    const started = deferred<void>()
    const result = deferred<void>()
    const pending = fallback.observe(waiting('old'), 'notConfigured', preferences, {
      ...native, schedule: async () => {
        started.resolve()
        await result.promise
        throw refused()
      },
    })
    await started.promise
    const current = waiting(registered ? 'old' : 'new')
    await fallback.observe(current, registered ? 'registered' : 'notConfigured', preferences, native)
    result.resolve()
    await expect(pending).rejects.toThrow('scheduling refused')
    await fallback.observe(current, 'notConfigured', preferences, native)
    expect(native.scheduled.map(event => event.requestId)).toEqual(registered ? [] : ['new'])
  }
})

test('failed alerts follow a new turn, never a poll, a stale timestamp or a same-turn state bounce', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const observe = (activityState: 'failed' | 'running', startedAt?: number) =>
    fallback.observe({ hostId: phoneId, activity: [{ id: 's', activityState, startedAt }] }, undefined, preferences, native)
  await observe('running', 120)
  await observe('failed', 120)
  await observe('running', 120)
  await observe('failed', 120)
  expect(native.scheduled).toHaveLength(1)
  await observe('failed', 360)
  await observe('failed', 120)
  await observe('failed', 360)
  expect(native.scheduled).toHaveLength(2)
  for (let turn = 0; turn < 2; turn++) {
    await observe('running')
    await observe('failed')
    await observe('failed')
  }
  expect(native.scheduled).toHaveLength(4)
  expect(new Set(native.scheduled.map(event => event.key)).size).toBe(4)
})

test('stable remote, quiet and historical baselines stay suppressed across stale snapshots', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const failed = (startedAt: number) => ({ hostId: 'host-a', activity: [{ id: 's', activityState: 'failed' as const, startedAt }] })
  const quiet = migratePreferences('{"quietHours":{"enabled":true,"start":"01:00","end":"01:00"}}')
  await fallback.observe(failed(360), 'notConfigured', preferences, native)
  await fallback.observe(failed(120), 'notConfigured', preferences, native)
  await fallback.observe(failed(360), 'notConfigured', preferences, native)
  await fallback.observe(waiting('quiet'), 'notConfigured', quiet, native)
  await fallback.observe(waiting('remote'), 'registered', preferences, native)
  await fallback.observe({ hostId: 'host-a', activity: [] }, 'notConfigured', preferences, native)
  await fallback.observe(waiting('quiet'), 'notConfigured', preferences, native)
  await fallback.observe(waiting('remote'), 'notConfigured', preferences, native)
  expect(native.scheduled).toEqual([])
})

test('only stable identities retry on explicit refusal, with separate results per session', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  const attempts: string[] = []
  const observe = (activity: MobileActivity[]) =>
    fallback.observe({ hostId: 'host', activity }, 'notConfigured', preferences, {
      ...native, schedule: async event => {
        const retry = attempts.includes(event.sessionId)
        attempts.push(event.sessionId)
        return retry
      },
    })
  const ids = ['failed', 'done', 'stalled', 'request', 'plan', 'legacy']
  await observe(ids.map(id => ({ id, activityState: 'running' })))
  const activity: MobileActivity[] = [
    { id: 'failed', activityState: 'failed', startedAt: 120 },
    { id: 'done', activityState: 'idle', terminalOutcome: 'completed', completedAt: 300 },
    { id: 'stalled', activityState: 'running', stalled: true, lastProgressAt: 60 },
    { id: 'request', activityState: 'waiting', requestId: 'r' },
    { id: 'plan', activityState: 'waiting', decision: 'team_plan' },
    { id: 'legacy', activityState: 'failed' },
  ]
  await observe(activity)
  await observe(activity)
  await observe(activity)
  expect(attempts).toEqual([...ids, 'failed', 'done', 'stalled', 'request'])
})

test('a refusal cannot survive resolution, a device switch, remote ownership or silencing', async () => {
  for (const transition of ['resolved', 'switch', 'registered', 'loading', 'quiet', 'disabled', 'another turn']) {
    const fallback = new NotificationFallback()
    const native = delivery()
    const snapshot = { hostId: 'host-a', activity: [{ ...waiting().activity[0], startedAt: 120 }] }
    await fallback.observe(snapshot, 'notConfigured', preferences, { ...native, schedule: async () => false })
    if (transition === 'resolved') await fallback.observe({ ...snapshot, activity: [] }, 'notConfigured', preferences, native)
    if (transition === 'switch') await fallback.observe(waiting('request-1', 'host-b'), 'registered', preferences, native)
    if (transition === 'registered' || transition === 'loading') await fallback.observe(snapshot, transition, preferences, native)
    if (transition === 'quiet' || transition === 'disabled') {
      const settings = migratePreferences(null)
      if (transition === 'quiet') settings.quietHours = { enabled: true, start: '00:00', end: '00:00' }
      else settings.notifications.decisions = false
      await fallback.observe(snapshot, 'notConfigured', settings, native)
    }
    if (transition === 'another turn') {
      const activity = snapshot.activity.map(item => ({ ...item, startedAt: 360 }))
      await fallback.observe({ ...snapshot, activity }, 'notConfigured', preferences, native)
    }
    await fallback.observe(snapshot, 'notConfigured', preferences, native)
    expect([transition, native.scheduled.length]).toEqual([transition, 0])
  }
})

async function startOverlappingDelivery() {
  const fallback = new NotificationFallback()
  const native = delivery()
  const result = deferred<boolean>()
  const started = deferred<void>()
  const snapshot = waiting()
  const pending = fallback.observe({ ...snapshot, activity: [...snapshot.activity, ...snapshot.activity] }, 'notConfigured', preferences, {
    ...native, schedule: async event => {
      native.scheduled.push(event)
      started.resolve()
      return result.promise
    },
  })
  await started.promise
  await fallback.observe(snapshot, 'notConfigured', preferences, native)
  return { fallback, snapshot, native, pending, result }
}

test('overlapping polls, duplicate rows and late native outcomes cannot resubmit a consumed request', async () => {
  const { fallback, snapshot, native, pending, result } = await startOverlappingDelivery()
  await expect(fallback.observe(waiting('request-2'), 'notConfigured', preferences, {
    ...native, schedule: async event => {
      native.scheduled.push(event)
      throw new Error('unknown delivery outcome')
    },
  })).rejects.toThrow('unknown delivery outcome')
  result.resolve(false)
  await pending
  await fallback.observe(snapshot, 'notConfigured', preferences, native)
  await fallback.observe(waiting('request-2'), 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1', 'request-2'])
})

test('an in-flight refusal can recover after overlapping reads and a permission check, without a replay loop', async () => {
  const { fallback, snapshot, native, pending, result } = await startOverlappingDelivery()
  result.resolve(false)
  await pending
  await fallback.observe(snapshot, 'notConfigured', preferences, { ...native, permitted: async () => false })
  expect(native.scheduled).toHaveLength(1)
  await fallback.observe(snapshot, 'notConfigured', preferences, native)
  await fallback.observe(snapshot, 'notConfigured', preferences, native)
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1', 'request-1'])
})

test('a phone decision already in the tray supersedes a refused schedule before retry', async () => {
  const fallback = new NotificationFallback()
  const snapshot = waiting('r', phoneId)
  const native = delivery()
  await fallback.observe(snapshot, undefined, preferences, { ...native, schedule: async () => false })
  const data = { hostId: phoneId, sessionId: 'session', requestId: 'r', eventType: 'decision' }
  await fallback.observe(snapshot, undefined, preferences, { ...native, presented: async () => [{ identifier: 'id', content: { data } }] })
  await fallback.observe(snapshot, undefined, preferences, native)
  expect(native.scheduled).toEqual([])
})

test('a later active turn can reuse a request ID without reviving the previous decision', async () => {
  const fallback = new NotificationFallback()
  const native = delivery()
  for (const startedAt of [120, 360]) {
    const running = { id: 'session', activityState: 'running' as const, startedAt }
    const request = { ...waiting().activity[0], startedAt }
    for (const row of [running, request, request]) {
      await fallback.observe({ hostId: 'host', activity: [row] }, 'notConfigured', preferences, native)
    }
  }
  expect(native.scheduled.map(event => event.requestId)).toEqual(['request-1', 'request-1'])
  expect(native.scheduled[0].key).not.toBe(native.scheduled[1].key)
})
