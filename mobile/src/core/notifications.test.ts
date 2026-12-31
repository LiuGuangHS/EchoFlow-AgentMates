import { CURRENT_PUSH_CATEGORIES, LEGACY_PERSISTED_TAGS } from '../../../src/shared/brandCompatibility'
import { phoneTaskBinding, taskRunNotificationAllowed } from '../../../src/shared/taskSchedule'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { migratePreferences } from '../state/preferences'
import type { MobileActivity } from './dashboard'
import {
  NOTIFICATION_COPY,
  decisionLabel,
  isResultNotification,
  notificationEvents,
  notificationRequestTarget,
  notificationTarget,
  routeNotificationResponse,
  type NotificationTarget,
} from './notifications'
const prefs = migratePreferences(null)
const noon = new Date(2026, 11, 30, 12, 0)
const completedAt = Date.UTC(2026, 11, 30, 19, 59, 58)
const result = (runId: string, status: 'completed' | 'failed' | 'timeout', notify = true) =>
  ({ runId, status, completedAt, notify })

test('scheduled runs are independent of the current turn and only replace their own ordinary result', () => {
  const baseline: MobileActivity = { id: 's', activityState: 'running', scheduledRuns: [result('old', 'completed')] }
  const runs = [result('old', 'completed'), result('quiet', 'failed', false), result('a', 'completed'),
    result('b', 'failed'), result('c', 'timeout'), result('a', 'completed')]
  const done: MobileActivity = {
    id: 's', activityState: 'idle', completedAt, terminalOutcome: 'completed',
    scheduledRuns: runs, scheduledResult: true, preview: 'private task',
  }
  const failed: MobileActivity = { ...done, activityState: 'failed', terminalOutcome: 'failed', startedAt: completedAt - 1200 }
  expect(notificationEvents(null, [done], prefs, noon)).toEqual([])
  for (const item of [done, failed]) {
    const events = notificationEvents([baseline], [item], prefs, noon)
    expect(events.map(event => [event.sessionId, event.runId, event.kind])).toEqual([
      ['s', 'a', 'completed'], ['s', 'b', 'error'], ['s', 'c', 'error'],
    ])
    expect(new Set(events.map(event => event.key)).size).toBe(3)
    expect(events[2].preview).toContain('超时')
    expect(events.every(event => event.category === CURRENT_PUSH_CATEGORIES.result && !event.requestId)).toBe(true)
    expect(JSON.stringify(events)).not.toContain('private task')
    expect(notificationEvents([item], [item], prefs, noon)).toEqual([])
  }
  const silent = [result('none', 'completed', false)]
  expect(notificationEvents([baseline], [{ ...done, scheduledRuns: silent }], prefs, noon)).toEqual([])
  expect(notificationEvents([baseline], [{ ...failed, scheduledRuns: silent }], prefs, noon)).toEqual([])
  expect(notificationEvents([baseline], [{ ...failed, scheduledRuns: undefined }], prefs, noon)).toEqual([])
  const ordinary = { ...done, scheduledResult: undefined, scheduledRuns: [result('a', 'completed')] }
  expect(notificationEvents([baseline], [ordinary], prefs, noon).map(event => event.runId)).toEqual([undefined, 'a'])
  for (const item of [
    { ...done, activityState: 'waiting', requestId: 'approval', toolName: 'Bash' },
    { ...done, activityState: 'waiting', decision: 'team_plan' },
    { ...done, activityState: 'running', stalled: true, lastProgressAt: completedAt - 60_000 },
  ] as MobileActivity[]) {
    const events = notificationEvents([baseline], [item], prefs, noon)
    expect(events.filter(event => !!event.runId)).toHaveLength(3)
    expect(events.filter(event => !event.runId).map(event => event.kind)).toEqual([
      item.activityState === 'waiting' ? 'decision' : 'error',
    ])
  }
})

test('scheduled notifications follow the shared policy for each run, including phone tasks and skipped reviews', () => {
  const phone = phoneTaskBinding({ kind: 'session', targetSessionId: 's' }, '')
  expect(phone?.notificationPolicy).toBe('none')
  const decisions = [
    ['local', phone?.notificationPolicy, { status: 'failed' }],
    ['all', 'all', { status: 'completed' }],
    ['skip', 'all', { status: 'completed', review: { outcome: 'skipped' } }],
    ['important', 'important', { status: 'completed', notificationDecision: 'notify' }],
    ['silent', 'important', { status: 'completed', notificationDecision: 'silent' }],
    ['ok', 'failed', { status: 'completed' }],
    ['failed', 'failed', { status: 'failed' }],
    ['late', 'failed', { status: 'timeout' }],
  ] as const
  const scheduledRuns = decisions.map(([runId, policy, run], index) => ({
    runId, completedAt: completedAt + index, status: run.status, notify: taskRunNotificationAllowed(policy, run),
  }))
  const events = notificationEvents([], [{ id: 's', activityState: 'idle', scheduledRuns }], prefs, noon)
  expect(events.map(event => event.runId)).toEqual(['all', 'important', 'failed', 'late'])
})

test('scheduled results honor the host decision, exact run IDs, quiet hours and separate result preferences', () => {
  const success = result('a_1-Z', 'completed')
  const failure = result('b'.repeat(200), 'timeout')
  const row: MobileActivity = { id: 'new', activityState: 'idle', scheduledRuns: [
    result('skipped', 'completed', false), success, failure,
    ...['', 'x/y', 'x y', 'x'.repeat(201)].map(id => result(id, 'failed')),
    { ...success, runId: 'zero', completedAt: 0 }, { ...failure, runId: 'bad', completedAt: NaN },
  ] }
  const options = migratePreferences(null)
  options.notifications.completed = false
  expect(notificationEvents([], [row], options, noon).map(event => event.runId)).toEqual([failure.runId])
  options.notifications.completed = true
  options.notifications.errors = false
  expect(notificationEvents([], [row], options, noon).map(event => event.runId)).toEqual([success.runId])
  options.quietHours = { enabled: true, start: '12:00', end: '12:30' }
  expect(notificationEvents([], [row], options, noon)).toEqual([])
  for (const invalid of [null, {}, [null], [{ ...success, notify: 'true' }], [{ ...success, status: 'running' }]]) {
    const malformed = { ...row, scheduledRuns: invalid } as unknown as MobileActivity
    expect(notificationEvents([], [malformed], prefs, noon)).toEqual([])
  }
})

test('the first poll after quiet hours skips scheduled results completed during the quiet period', () => {
  const options = migratePreferences(null)
  options.quietHours = { enabled: true, start: '23:00', end: '07:00' }
  const morning = new Date(2026, 11, 31, 7, 0)
  const scheduledRuns = [
    { ...result('night', 'timeout'), completedAt: morning.getTime() - 1 },
    { ...result('morning', 'completed'), completedAt: morning.getTime() },
  ]
  const events = notificationEvents([], [{ id: 's', activityState: 'idle', scheduledRuns }], options, morning)
  expect(events.map(event => event.runId)).toEqual(['morning'])
})

test('scheduled result taps identify the run even with a reused OS identifier and can never authorize a request', () => {
  const { opened, options } = recordRoutes(true, 'desk', 'second')
  const data = { hostId: 'desk', sessionId: 's', eventType: 'completed', requestId: '', runId: 'a' }
  const route = (fields: object, identifier = 'same', actionIdentifier = 'open') =>
    routeNotificationResponse({ actionIdentifier, notification: { request: { identifier, content: { data: { ...data, ...fields } } } } }, options)
  expect(route({})).toBe(true)
  expect(route({}, 'repeated', 'default')).toBe(false)
  expect(route({ runId: 'b' })).toBe(true)
  expect(route({ hostId: 'second' })).toBe(true)
  expect(route({ sessionId: 'other' })).toBe(true)
  expect(route({ hostId: 'removed' })).toBe(false)
  expect(opened.map(item => [item.hostId, item.sessionId])).toEqual([
    ['desk', 's'], ['desk', 's'], ['second', 's'], ['desk', 'other'],
  ])
  for (const fields of [
    { runId: 'bad/id' }, { runId: '' }, { runId: null }, { runId: 'a'.repeat(201) },
    { requestInstanceId: 'instance' }, { requestId: 'read' }, { eventType: 'decision', requestId: 'read' },
  ]) {
    expect(isResultNotification({ ...data, ...fields }, null)).toBe(false)
    expect(notificationTarget({ ...data, ...fields }, 'allow', options.hostIds)).toBeNull()
  }
  expect(opened.every(item => !item.action && !item.requestId && !('runId' in item))).toBe(true)
})

test('scheduled APNs and local results share a tap identity and reject conflicting decision categories', () => {
  const { opened, options } = recordRoutes(true, 'desk')
  const data = { hostId: 'desk', sessionId: 's', eventType: 'error', runId: 'a' }
  const trigger = { type: 'push', payload: { ...data, aps: { category: CURRENT_PUSH_CATEGORIES.result } } }
  const remote = { identifier: 'remote', content: { data: null }, trigger }
  const local = { identifier: 'local', content: { data: { ...data, requestId: '' } } }
  expect(routeNotificationResponse({ notification: { request: remote }, actionIdentifier: 'default' }, options)).toBe(true)
  expect(routeNotificationResponse({ notification: { request: local }, actionIdentifier: 'open' }, options)).toBe(false)
  expect(opened).toEqual([{ hostId: 'desk', sessionId: 's' }])
  for (const categoryIdentifier of [CURRENT_PUSH_CATEGORIES.tool, LEGACY_PERSISTED_TAGS.pushCategoryDecision]) {
    const request = { ...local, content: { ...local.content, categoryIdentifier } }
    expect(notificationRequestTarget(request, 'allow', options.hostIds)).toBeNull()
  }
})

// Direct APNs shape observed in the real plan notification. Expo 58 iOS maps
// userInfo.body to content.data and preserves the entire userInfo in trigger.payload.
const planPayload = {
  aps: { alert: { title: '测试任务', body: '需要确认计划' }, category: LEGACY_PERSISTED_TAGS.pushCategoryDecision },
  hostId: 'known-host',
  sessionId: 'plan-session',
  requestId: 'pending-plan',
  eventType: 'decision',
}
test('a host address notice never turns into a chat or a permission response', () => {
  const fields = { ...planPayload, eventType: 'host_address', addressProof: 'fixture' }
  expect(notificationRequestTarget({ identifier: 'move', content: { data: fields } }, 'allow', new Set(['known-host']))).toBeNull()
})

test('direct APNs plan tap resolves the session from Expo iOS push trigger payload', () => {
  for (const data of [null, undefined, {}]) {
    expect(notificationRequestTarget({
      identifier: 'apns-plan',
      content: { data },
      trigger: { type: 'push', payload: planPayload },
    }, 'expo.modules.notifications.actions.DEFAULT', new Set(['known-host']))).toEqual({
      hostId: 'known-host',
      sessionId: 'plan-session',
      requestId: 'pending-plan',
      action: undefined,
    })
  }
})
test('fixture matches the installed Expo iOS remote serializer contract', () => {
  const swift = readFileSync(new URL(
    '../../node_modules/expo-notifications/ios/ExpoNotifications/Notifications/NotificationRecords.swift',
    import.meta.url
  ), 'utf8')
  expect(swift).toContain('self.payload = .value(unwrapped: request.content.userInfo)')
  expect(swift).toMatch(/if isRemote\s*\{\s*return request\.content\.userInfo\["body"\] as\? \[String: Any\]/)
})
test('local and FCM content data retain the same routing and exact action', () => {
  for (const trigger of [null, { type: 'push', remoteMessage: { data: planPayload } }]) {
    expect(notificationRequestTarget({
      identifier: 'known-data',
      content: { data: planPayload },
      trigger,
    }, 'allow', new Set(['known-host']))).toEqual({
      hostId: 'known-host',
      sessionId: 'plan-session',
      requestId: 'pending-plan',
      action: 'allow',
    })
  }
})
test('an SDK instance binds a tap even when the OS reuses its notification identifier', () => {
  const handled = new Set<string>()
  const opened: NotificationTarget[] = []
  for (const requestInstanceId of ['a', 'a', 'b', null, '', 9]) {
    routeNotificationResponse({
      actionIdentifier: 'allow',
      notification: { request: { identifier: 'same', content: { data: { ...planPayload, requestInstanceId } } } },
    }, { ready: true, hostIds: new Set(['known-host']), handled, open: target => { opened.push(target) } })
  }
  expect(opened.filter(target => target.action).map(target => target.requestInstanceId)).toEqual(['a', 'b'])
  expect(opened.every(target => target.sessionId === 'plan-session')).toBe(true)
})

test('raw payload fallback cannot override explicit data or mix routing fields', () => {
  for (const data of [
    { ...planPayload, hostId: 'removed-host' },
    { hostId: 'known-host' },
    { sessionId: 'other-session', requestId: 'other-request' },
    'invalid',
    [],
  ]) {
    expect(notificationRequestTarget({
      identifier: 'conflicting-data',
      content: { data },
      trigger: { type: 'push', payload: planPayload },
    }, 'allow', new Set(['known-host']))).toBeNull()
  }
})
test('only a real push trigger may supply fallback data and known hosts remain required', () => {
  for (const trigger of [
    null,
    { type: 'calendar', payload: planPayload },
    { type: 'push', payload: [] },
    { type: 'push', payload: JSON.stringify(planPayload) },
    { type: 'push', payload: { ...planPayload, hostId: 'unknown-host' } },
    { type: 'push', payload: { ...planPayload, sessionId: '' } },
  ]) {
    expect(notificationRequestTarget({
      identifier: 'invalid-fallback',
      content: { data: null },
      trigger,
    }, 'allow', new Set(['known-host']))).toBeNull()
  }
  expect(notificationRequestTarget({
    identifier: 'missing-request',
    content: { data: null },
    trigger: { type: 'push', payload: { ...planPayload, requestId: undefined } },
  }, 'allow', new Set(['known-host']))?.action).toBeUndefined()
})
function recordRoutes(ready: boolean, ...hosts: string[]) {
  const opened: NotificationTarget[] = []
  const options = {
    ready, hostIds: new Set(hosts), handled: new Set<string>(),
    open: (target: NotificationTarget) => { opened.push(target) },
  }
  return { opened, options }
}

test('cold-start responses wait for readiness and cached/listener replay opens only once', () => {
  const response = {
    actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
    notification: { request: {
      identifier: 'cold-plan',
      content: { data: null },
      trigger: { type: 'push', payload: planPayload },
    } },
  }
  const { opened, options } = recordRoutes(false, 'known-host')
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(options.handled.size).toBe(0)
  expect(opened).toEqual([])
  options.ready = true
  expect(routeNotificationResponse(response, options)).toBe(true)
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(opened).toEqual([{ hostId: 'known-host', sessionId: 'plan-session', requestId: 'pending-plan', action: undefined }])
})
test.each(['allow', 'deny'])('a missing host invalidates %s only after the registry loads', actionIdentifier => {
  const response = {
    actionIdentifier,
    notification: { request: {
      identifier: 'removed-tool',
      content: { data: null },
      trigger: { type: 'push', payload: planPayload },
    } },
  }
  const { opened, options } = recordRoutes(false)
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(options.handled.size).toBe(0)
  options.ready = true
  expect(routeNotificationResponse(response, options)).toBe(false)
  options.hostIds.add('known-host')
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(opened).toEqual([])
  expect(routeNotificationResponse({ ...response, actionIdentifier: 'open' }, options)).toBe(true)
  expect(opened).toEqual([{ hostId: 'known-host', sessionId: 'plan-session', requestId: 'pending-plan', action: undefined }])
})
test('a read-only tap can still locate a host that becomes available later', () => {
  const response = {
    actionIdentifier: 'open',
    notification: { request: { identifier: 'view', content: { data: planPayload } } },
  }
  const { opened, options } = recordRoutes(true)
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(options.handled.size).toBe(0)
  options.hostIds.add('known-host')
  expect(routeNotificationResponse(response, options)).toBe(true)
  expect(opened).toEqual([{ hostId: 'known-host', sessionId: 'plan-session', requestId: 'pending-plan', action: undefined }])
})
test('failed navigation to a known host leaves the exact action available for one retry', () => {
  const response = {
    actionIdentifier: 'deny',
    notification: { request: {
      identifier: 'retry-tool',
      content: { data: planPayload },
      trigger: null,
    } },
  }
  const { opened, options } = recordRoutes(true, 'known-host')
  const unavailable = { ...options, open: () => { throw new Error('navigation unavailable') } }
  expect(() => routeNotificationResponse(response, unavailable)).toThrow('navigation unavailable')
  expect(options.handled.size).toBe(0)
  expect(routeNotificationResponse(response, options)).toBe(true)
  expect(routeNotificationResponse(response, options)).toBe(false)
  expect(opened).toEqual([{ hostId: 'known-host', sessionId: 'plan-session', requestId: 'pending-plan', action: 'deny' }])
})
test('only new real waiting requests alert, questions never get tool allow actions', () => {
  const request = {
    id: 's',
    activityState: 'waiting' as const,
    requestId: 'r',
    toolName: 'AskUserQuestion',
  }
  expect(
    notificationEvents(null, [request], prefs, new Date())[0].category
  ).toBe(CURRENT_PUSH_CATEGORIES.decision)
  expect(notificationEvents([request], [request], prefs, new Date())).toEqual(
    []
  )
  expect(
    notificationEvents(
      [request],
      [{ ...request, requestId: 'r2', toolName: 'Bash' }],
      prefs,
      new Date()
    )[0].category
  ).toBe(CURRENT_PUSH_CATEGORIES.tool)
})
test('hiding the command on the lock screen also hides the Bash command in local fallback banners', () => {
  const bash = {
    id: 's',
    activityState: 'waiting' as const,
    requestId: 'r',
    toolName: 'Bash',
    preview: 'curl http://secret.example',
  }
  const shown = notificationEvents(null, [bash], prefs, new Date())[0]
  expect(shown.preview).toContain('curl http://secret.example')
  const hidden = notificationEvents(
    null,
    [bash],
    { ...prefs, liveActivityShowCommand: false },
    new Date()
  )[0]
  expect(hidden.preview).toBe('想运行命令')
  const question = notificationEvents(
    null,
    [{ ...bash, toolName: 'AskUserQuestion', preview: '要用哪个分支？' }],
    { ...prefs, liveActivityShowCommand: false },
    new Date()
  )[0]
  expect(question.preview).toContain('要用哪个分支？')
})
test('failed turns use the start clock, including a later failure between two dashboard reads', () => {
  const running = { id: 's', activityState: 'running' as const, startedAt: 120 }
  const failed = { ...running, activityState: 'failed' as const, lastProgressAt: 150 }
  const next = { ...failed, startedAt: 360, lastProgressAt: 390 }
  const now = new Date()
  expect(notificationEvents(null, [failed], prefs, now)).toEqual([])
  const first = notificationEvents([running], [failed], prefs, now)
  const second = notificationEvents([failed], [next], prefs, now)
  expect([first[0]?.kind, second[0]?.kind]).toEqual(['error', 'error'])
  expect(first[0].key).not.toBe(second[0].key)
  expect(notificationEvents([next], [failed], prefs, now)).toEqual([])
  expect(notificationEvents([{ ...running, startedAt: 360 }], [failed], prefs, now)).toEqual([])
  for (const startedAt of [360, undefined, NaN, 0, -1, Infinity]) {
    const update = { ...next, startedAt, lastProgressAt: 500 }
    expect(notificationEvents([next], [update], prefs, now)).toEqual([])
    expect(notificationEvents([update], [next], prefs, now)).toEqual([])
  }
})

test('completed alerts require new durable success evidence after the initial baseline', () => {
  const success = { id: 's', activityState: 'idle' as const, terminalOutcome: 'completed' as const, completedAt: 100 }
  expect(
    notificationEvents(
      null,
      [success],
      prefs,
      new Date()
    )
  ).toEqual([])
  expect(
    notificationEvents(
      [{ id: 's', activityState: 'waiting' }],
      [{ id: 's', activityState: 'idle' }],
      prefs,
      new Date()
    )
  ).toEqual([])
  expect(
    notificationEvents(
      [{ id: 's', activityState: 'running' }],
      [success],
      prefs,
      new Date()
    )[0].kind
  ).toBe('completed')
  expect(notificationEvents([success], [success], prefs, new Date())).toEqual([])
  expect(notificationEvents([{ id: 's', activityState: 'idle' }], [success], prefs, new Date())[0]?.kind).toBe('completed')
  for (const terminal of [
    { id: 's', activityState: 'idle' as const },
    { id: 's', activityState: 'idle' as const, terminalOutcome: 'stopped' as const },
    { id: 's', activityState: 'idle' as const, completedAt: 100 },
  ]) expect(notificationEvents([{ id: 's', activityState: 'running' }], [terminal], prefs, new Date())).toEqual([])
  expect(notificationEvents([{ id: 's', activityState: 'running' }], [], prefs, new Date())).toEqual([])
})
test('stalled alerts follow the actual progress clock and do not repeat each poll', () => {
  const running = {
    id: 's',
    activityState: 'running' as const,
    lastProgressAt: 100,
  }
  const stalled = { ...running, stalled: true }
  expect(
    notificationEvents([running], [stalled], prefs, new Date())[0]?.kind
  ).toBe('error')
  expect(notificationEvents([stalled], [stalled], prefs, new Date())).toEqual(
    []
  )
  expect(
    notificationEvents(
      [running],
      [stalled],
      { ...prefs, notifications: { ...prefs.notifications, errors: false } },
      new Date()
    )
  ).toEqual([])
  expect(
    notificationEvents(
      [stalled],
      [{ ...running, lastProgressAt: 200 }],
      prefs,
      new Date()
    )
  ).toEqual([])
})
test('quiet hours and notification toggles suppress notifications', () => {
  const p = migratePreferences(
    '{"quietHours":{"enabled":true,"start":"23:00","end":"08:00"}}'
  )
  expect(
    notificationEvents(
      null,
      [{ id: 's', activityState: 'waiting' }],
      p,
      new Date(2026, 9, 24, 1)
    )
  ).toEqual([])
  p.quietHours.enabled = false
  p.notifications.decisions = false
  expect(
    notificationEvents(
      null,
      [{ id: 's', activityState: 'waiting' }],
      p,
      new Date()
    )
  ).toEqual([])
})
test('notification actions remain scoped to a known host and exact request', () => {
  expect(
    notificationTarget(
      { hostId: 'other', sessionId: 's', requestId: 'r' },
      'allow',
      new Set(['a'])
    )
  ).toBeNull()
  expect(
    notificationTarget({ hostId: 'a', sessionId: 's' }, 'allow', new Set(['a']))
  ).toEqual({
    hostId: 'a',
    sessionId: 's',
    requestId: undefined,
    action: undefined,
  })
  expect(
    notificationTarget(
      { hostId: 'a', sessionId: 's', requestId: 'r' },
      'allow',
      new Set(['a'])
    )?.action
  ).toBe('allow')
})
test('decision notifications share one voice and only quote previews the server really projects', () => {
  const event = (toolName: string | undefined, preview?: string) =>
    notificationEvents(
      null,
      [{ id: 's', activityState: 'waiting', requestId: 'r', toolName, preview }],
      prefs,
      new Date()
    )[0]
  expect(event('Bash', 'bun test src/core')).toMatchObject({
    preview: '想运行 bun test src/core',
    category: CURRENT_PUSH_CATEGORIES.tool,
  })
  expect(event('AskUserQuestion', '旧字段怎么处理？')).toMatchObject({
    preview: '在问你：旧字段怎么处理？',
    category: CURRENT_PUSH_CATEGORIES.decision,
  })
  expect(event('ExitPlanMode', '计划等待确认')).toMatchObject({
    preview: '计划写好了，等你确认',
    category: CURRENT_PUSH_CATEGORIES.decision,
  })
  // Non-Bash previews are generic server placeholders and are not quoted.
  expect(event('Edit', '等待工具权限确认').preview).toBe('想修改文件，等你确认')
  expect(event('PowerShell', '等待工具权限确认').preview).toBe('想运行命令，等你确认')
  expect(event('ComputerUse', '等待电脑操作权限确认')).toMatchObject({
    preview: '想操作电脑，等你允许',
    category: CURRENT_PUSH_CATEGORIES.decision,
  })
  expect(event(undefined).preview).toBe('需要你做决定')
  expect(event('Bash', '  ').preview).toBe('想运行命令')
  expect(decisionLabel('mcp__x__y')).toBe('想使用 mcp__x__y')
})
test('result notifications use the same plain wording', () => {
  expect(
    notificationEvents([{ id: 's', activityState: 'running' }], [{ id: 's', activityState: 'failed' }], prefs, new Date())[0].preview
  ).toBe(NOTIFICATION_COPY.failed)
  expect(
    notificationEvents(
      [{ id: 's', activityState: 'running', lastProgressAt: 1 }],
      [{ id: 's', activityState: 'running', lastProgressAt: 1, stalled: true }],
      prefs,
      new Date()
    )[0].preview
  ).toBe(NOTIFICATION_COPY.stalled)
  expect(
    notificationEvents(
      [{ id: 's', activityState: 'running' }],
      [{ id: 's', activityState: 'idle', terminalOutcome: 'completed', completedAt: 100 }],
      prefs,
      new Date()
    )[0].preview
  ).toBe(NOTIFICATION_COPY.completed)
})
